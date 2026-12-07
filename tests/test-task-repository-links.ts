import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { linkStatus, parseLinkBody, parseLinkQuery } from "../services/api/src/task-repository-link-format";

const contents = "export const linked = 19;\n";
const source = { path: "index.ts", contentHash: createHash("sha256").update(contents).digest("hex") };
const nodeId = "file:index.ts";
const selectionId = "a".repeat(64);
const taskId = "112233aa-0000-0000-0000-000000000000";
const input = { taskId, selectionId, nodeId, relation: "affects", evidence: { kind: "explicit", note: "Reviewed task scope" } };

test("explicit link validation and observation fingerprints", () => {
  assert.equal(parseLinkBody(input)?.taskId, taskId);
  assert.equal(parseLinkQuery(new URLSearchParams({ taskId: taskId.toUpperCase(), selectionId }))?.taskId, taskId);
  assert.equal(parseLinkQuery(new URLSearchParams(`taskId=${taskId}&selectionId=${selectionId}&selectionId=${selectionId}`)), undefined);
  assert.equal(parseLinkBody({ ...input, relation: "implied" }), undefined);
  assert.equal(parseLinkBody({ ...input, evidence: { kind: "inferred", note: "Guess" } }), undefined);
  assert.equal(parseLinkBody({ ...input, evidence: { kind: "explicit", note: " " } }), undefined);
  assert.equal(parseLinkBody({ ...input, nodeId: "file:" + "é".repeat(800) }), undefined);
  assert.equal(linkStatus(source, source), "current");
  assert.equal(linkStatus({ ...source, line: 2 }, { ...source, line: 3 }), "changed");
  assert.equal(linkStatus(source, { ...source, contentHash: "b".repeat(64) }), "changed");
  assert.equal(linkStatus(source), "unobserved");
});

test("task repository links enforce scoped immutable evidence and compare bounded observations", async (t) => {
  const data = process.env.CHATLEDGER_TEST_DATA_DIR;
  assert.ok(data && process.env.DATABASE_URL, "Provide an explicit disposable PostgreSQL fixture.");
  const tempRoot = realpathSync(process.env.CHATLEDGER_TEST_TEMP_ROOT ?? tmpdir());
  assert.match(path.relative(tempRoot, realpathSync(data)), /^chatledger-postgres-fixture-[0-9a-f]{32}[\\/]data$/);
  process.env.DOTENV_CONFIG_PATH = devNull;
  const { pool } = await import("../services/api/src/db");
  t.after(() => pool.end());
  assert.equal(realpathSync((await pool.query("SHOW data_directory")).rows[0].data_directory), realpathSync(data));
  const token = randomBytes(32).toString("base64url");
  process.env.CHATLEDGER_LOCAL_TOKEN = token;
  process.env.CHATLEDGER_OWNER_EMAIL = "task-links@fixture.invalid";
  process.env.CHATLEDGER_OWNER_NAME = "Fixture";
  const { rows: owners } = await pool.query("INSERT INTO users(email, display_name) VALUES ($1,'Owner'), ('task-links-foreign@fixture.invalid','Other') RETURNING id",
    [process.env.CHATLEDGER_OWNER_EMAIL]);
  const { rows: projects } = await pool.query("INSERT INTO projects(user_id,name) VALUES ($1,'Fixture'),($1,'Sibling'),($2,'Other') RETURNING id", owners.map(row => row.id));
  const { rows: tasks } = await pool.query("INSERT INTO tasks(user_id,project_id,title) VALUES ($1,$3,'Link'),($1,$3,'Empty'),($1,$4,'Sibling'),($2,$5,'Other') RETURNING id",
    [...owners.map(row => row.id), ...projects.map(row => row.id)]);
  const [project, sibling, foreign] = projects.map(row => row.id);
  const [task, emptyTask, siblingTask, foreignTask] = tasks.map(row => row.id);
  const repo = randomUUID();
  const { default: app } = await import("../services/api/src/server");
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  const route = (p = project, r = repo) => `${origin}/framer/v1/projects/${p}/repositories/${r}`;
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const post = (url: string, body: unknown) => fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
  const read = (id: string, selected: string, base = route()) => fetch(`${base}/task-links?${new URLSearchParams({ taskId: id, selectionId: selected })}`, { headers });
  const root = { id: "repository", kind: "repository", label: "fixture" };
  const file = { id: nodeId, kind: "file", label: "index.ts", source };
  const publish = async (revision: string, nodes: unknown[], base = route()) => {
    const response = await post(base + "/observations", { schemaVersion: 1, revision, capturedAt: new Date().toISOString(),
      root: root.id, partial: nodes.length === 1, inspectedFiles: 1, nodes, edges: [] });
    assert.equal(response.status, 200);
    return (await response.json()).selectionId;
  };
  const selected = await publish("b".repeat(64), [root, file]);
  const changed = await publish("c".repeat(64), [root, { ...file, source: { ...source, contentHash: "1".repeat(64) } }]);
  const omitted = await publish("d".repeat(64), [root]);
  const siblingSelection = await publish("b".repeat(64), [root, file], route(sibling));
  const links = route() + "/task-links";
  const body = { ...input, taskId: task, selectionId: selected };
  assert.equal((await fetch(links)).status, 401);
  assert.equal((await read(task, selected)).status, 200);
  assert.deepEqual((await (await read(emptyTask, selected)).json()).links, []);
  for (const id of [siblingTask, foreignTask]) {
    assert.equal((await read(id, selected)).status, 404);
    assert.equal((await post(links, { ...body, taskId: id })).status, 404);
  }
  assert.equal((await read(foreignTask, selected, route(foreign))).status, 404);
  assert.equal((await read(task, siblingSelection, route(sibling))).status, 404);
  assert.equal((await read(task, selected, route(project, randomUUID()))).status, 404);
  assert.equal((await post(links, { ...body, selectionId: omitted })).status, 404);
  assert.equal((await post(links, { ...body, nodeId: root.id })).status, 400);
  const responses = await Promise.all([post(links, body), post(links, body)]);
  assert.ok(responses.every(response => response.ok));
  const [first, replay] = await Promise.all(responses.map(response => response.json()));
  assert.deepEqual(first, replay);
  assert.equal((await post(links, { ...body, evidence: { kind: "explicit", note: "Changed note" } })).status, 409);
  const initial = await (await read(task, selected)).json();
  assert.deepEqual(initial.links, [{ id: first.id, nodeId, relation: "affects", evidence: input.evidence, status: "current",
    pinned: { selectionId: selected, sourceRevision: "b".repeat(64), source }, comparison: { source } }]);
  assert.equal((await (await read(task, changed)).json()).links[0].status, "changed");
  const unknown = (await (await read(task, omitted)).json()).links[0];
  assert.equal(unknown.status, "unobserved");
  assert.equal("comparison" in unknown, false);
  const projection = (id: string, selection: string, selectedProject = project) =>
    `${origin}/framer/v1/control/projects/${selectedProject}/tasks/${id}/repositories/${repo}/projection?selectionId=${selection}`;
  assert.equal((await fetch(projection(task, selected))).status, 401);
  assert.equal((await fetch(projection(task, selected) + "&selectionId=" + changed, { headers })).status, 400);
  assert.equal((await fetch(projection(foreignTask, selected), { headers })).status, 404);
  assert.equal((await fetch(projection(task, siblingSelection, sibling), { headers })).status, 404);
  const combined = await (await fetch(projection(task, selected), { headers })).json();
  assert.equal(combined.canonical.source, "chatledger");
  assert.equal(combined.repository.revision, "b".repeat(64));
  assert.deepEqual(combined.edges.map(({ from, to, relation, provenance }: { from: string; to: string; relation: string; provenance: string }) =>
    [from, to, relation, provenance]), [[`task:${task}`, nodeId, "affects", "declared"]]);
  const changedProjection = await (await fetch(projection(task, changed), { headers })).json();
  assert.deepEqual(changedProjection.edges, []);
  assert.equal(changedProjection.omissions.changedLinks, 1);
  const omittedProjection = await (await fetch(projection(task, omitted), { headers })).json();
  assert.deepEqual(omittedProjection.edges, []);
  assert.equal(omittedProjection.omissions.unobservedLinks, 1);

  if (process.env.CHATLEDGER_TEST_PLAYWRIGHT) {
    const { chromium } = require(process.env.CHATLEDGER_TEST_PLAYWRIGHT);
    const browser = await chromium.launch({ executablePath: process.env.CHATLEDGER_TEST_BROWSER, chromiumSandbox: true });
    try {
      const page = await browser.newPage();
      await page.goto(origin + "/framer/graph");
      await page.locator("#project").fill(project);
      await page.locator("#repository").fill(repo);
      await page.locator("#revision").fill(selected);
      await page.locator("#evidence-task").fill(task);
      await page.locator("#linked").check();
      await page.locator("#token").fill(token);
      await page.getByRole("button", { name: "Load project" }).click();
      await page.locator("#status").filter({ hasText: "1 explicit links" }).waitFor();
      await page.locator("details").filter({ has: page.locator("#rows") }).locator("summary").click();
      await page.locator("#rows").getByRole("button", { name: "index.ts", exact: true }).click();
      await page.locator("#inspector").filter({ hasText: "affects" }).waitFor();
      await page.locator("#inspector").filter({ hasText: "Link source: " + first.id }).waitFor();
      t.diagnostic("Sandboxed Chrome rendered the canonical task and observed file joined by an explicit revision-aware link.");
    } finally { await browser.close(); }
  }

  if (process.env.FRAMER_TEST_CLI) {
    const cwd = mkdtempSync(path.join(tempRoot, "framer-task-link-"));
    t.after(() => { if (path.dirname(realpathSync(cwd)) === tempRoot) rmSync(cwd, { recursive: true }); });
    writeFileSync(path.join(cwd, "index.ts"), contents);
    const run = promisify(execFile);
    const cli = process.env.FRAMER_TEST_CLI;
    const env = { ...process.env, CHATLEDGER_ORIGIN: origin };
    await run(process.execPath, [cli, "init"], { cwd, env, timeout: 30000 });
    await run(process.execPath, [cli, "index"], { cwd, env, timeout: 30000 });
    const { stdout } = await run(process.execPath, [cli, "graph-context", "triage", "--project-id", project,
      "--repository-id", repo, "--task-id", task, "--selection-id", selected, "--expected", "index.ts"], { cwd, env, timeout: 30000 });
    const result = JSON.parse(stdout);
    assert.equal(result.expanded.candidates[0].path, "index.ts");
    assert.equal(result.expanded.candidates[0].provenance, "explicit-task-link");
    assert.equal(result.evaluation.lexical.recall, 0);
    assert.equal(result.evaluation.expanded.recall, 1);
    t.diagnostic("Single-file contrived lexical miss: recall 0→1. Measured ranking stages (ms): " + JSON.stringify(result.timingsMs));
  }

  const audit = "task.repository_link_created";
  await pool.query(`CREATE FUNCTION fixture_fail_task_link_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture rejection'; END $$`);
  await pool.query(`CREATE TRIGGER fixture_fail_task_link_audit BEFORE INSERT ON activity_events FOR EACH ROW WHEN (NEW.event_type = '${audit}') EXECUTE FUNCTION fixture_fail_task_link_audit()`);
  try {
    assert.equal((await post(links, { ...body, taskId: emptyTask })).status, 503);
    assert.deepEqual((await (await read(emptyTask, selected)).json()).links, []);
  } finally {
    await pool.query("DROP TRIGGER fixture_fail_task_link_audit ON activity_events");
    await pool.query("DROP FUNCTION fixture_fail_task_link_audit()");
  }
  const { rows } = await pool.query("SELECT count(*)::int AS count FROM activity_events WHERE event_type=$1 AND project_id=$2", [audit, project]);
  assert.equal(rows[0].count, 1);
  for (let i = 0; i < 20; i++) {
    const revision = createHash("sha256").update("bounded" + i).digest("hex");
    const next = await publish(revision, [root, file]);
    assert.equal((await post(links, { ...body, selectionId: next })).status, 200);
  }
  const bounded = await (await read(task, selected)).json();
  assert.equal(bounded.links.length, 20);
  assert.equal(bounded.partial, true);
});
