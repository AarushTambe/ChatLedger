import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { parseRepositoryObservation } from "../services/api/src/repository-observation-format";

const root = { id: "repository", kind: "repository", label: "fixture" };
const file = { id: "file:index.ts", kind: "file", label: "index.ts", source: { path: "index.ts", contentHash: "a".repeat(64) } };
const contains = { from: root.id, to: file.id, relation: "contains", provenance: "observed", source: file.source };
const graph = {
  schemaVersion: 1, revision: "0".repeat(64), capturedAt: "2026-01-01T00:00:00.000Z",
  root: root.id, inspectedFiles: 1, partial: false, nodes: [root, file], edges: [contains],
};
const shallow = { ...graph, nodes: [root], edges: [], partial: true };

test("schema validates relative references and distinguishes observations within one revision", () => {
  const { selectionId } = parseRepositoryObservation(graph);
  assert.notEqual(parseRepositoryObservation(shallow).selectionId, selectionId);
  assert.equal(parseRepositoryObservation({ ...graph, capturedAt: "2026-01-02T00:00:00.000Z" }).selectionId, selectionId);
  for (const invalid of [
    { ...graph, rawSource: "forbidden" }, { ...graph, schemaVersion: 2 }, { ...graph, nodes: Array(201).fill(root) },
    { ...graph, edges: Array(401).fill(contains) }, { ...graph, root: "missing" },
    { ...graph, edges: [{ ...contains, provenance: "inferred" }] }, { ...graph, edges: [{ ...contains, relation: "calls" }] },
    { ...graph, edges: [{ ...contains, to: "file:missing.ts" }] }, { ...graph, edges: [{ ...contains, from: file.id }] },
    { ...graph, edges: [{ ...contains, source: { ...file.source, contentHash: "b".repeat(64) } }] },
    { ...graph, matches: [{ ...file, lines: ["raw source"] }] },
    ...["../else.ts", "/absolute.ts", "C:/file.ts", "a\\b.ts", ".git/../escape.ts", "a.ts:alternate"].map(p => ({
      ...graph, nodes: [root, { ...file, id: "file:" + p, label: p.split("/").at(-1), source: { ...file.source, path: p } }], edges: [],
    })),
  ]) assert.throws(() => parseRepositoryObservation(invalid));
});

test("authorized repository observations persist bounded selections and transactional receipts", async t => {
  const data = process.env.CHATLEDGER_TEST_DATA_DIR;
  assert.ok(data && process.env.DATABASE_URL, "Provide a disposable PostgreSQL fixture.");
  const tempRoot = realpathSync(process.env.CHATLEDGER_TEST_TEMP_ROOT ?? tmpdir());
  assert.match(path.relative(tempRoot, realpathSync(data)), /^chatledger-postgres-fixture-[0-9a-f]{32}[\\/]data$/);
  process.env.DOTENV_CONFIG_PATH = devNull;
  const { pool } = await import("../services/api/src/db");
  t.after(() => pool.end());
  assert.equal(realpathSync((await pool.query("SHOW data_directory")).rows[0].data_directory), realpathSync(data));
  const token = randomBytes(32).toString("base64url");
  process.env.CHATLEDGER_LOCAL_TOKEN = token;
  process.env.CHATLEDGER_OWNER_EMAIL = "owner-observations@test.invalid";
  process.env.CHATLEDGER_OWNER_NAME = "Fixture";
  const users = await pool.query("INSERT INTO users(email, display_name) VALUES ($1, 'Fixture'), ('other-observations@test.invalid', 'Other') RETURNING id",
    [process.env.CHATLEDGER_OWNER_EMAIL]);
  const projects = await pool.query("INSERT INTO projects(user_id,name) VALUES ($1,'Fixture'),($2,'Other') RETURNING id", users.rows.map(r => r.id));
  const [project, foreign] = projects.rows.map(r => r.id);
  const repo = randomUUID();
  const { default: app } = await import("../services/api/src/server");
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const origin = "http://127.0.0.1:" + addr.port;
  const base = (p: string, r: string = repo) => origin + "/framer/v1/projects/" + p + "/repositories/" + r + "/observations";
  const headers = { "Content-Type": "application/json", Authorization: "Bearer " + token };
  const post = (url: string, data: unknown) => fetch(url, { method: "POST", headers, body: JSON.stringify(data) });
  assert.equal((await fetch(base(project))).status, 401);
  assert.equal((await post(base(foreign), graph)).status, 404);
  assert.equal((await post(base(project), { ...graph, notes: "private" })).status, 400);
  assert.equal((await post(base(project), "x".repeat(102401))).status, 413);
  const malformed = await fetch(base(project), { method: "POST", headers, body: "{private-marker" });
  assert.equal(malformed.status, 400);
  assert.doesNotMatch(await malformed.text(), /private-marker/);
  const results = await Promise.all([post(base(project), graph), post(base(project), graph)]);
  assert.ok(results.every(r => r.ok));
  const [first, replay] = await Promise.all(results.map(r => r.json()));
  assert.deepEqual(first, replay);
  const changed = await (await post(base(project), shallow)).json();
  assert.notEqual(first.selectionId, changed.selectionId);
  const read = (url: string) => fetch(url, { headers });
  assert.deepEqual(await (await read(base(project) + "/" + first.selectionId)).json(), { receipt: first, graph });
  assert.equal((await read(base(foreign) + "/" + first.selectionId)).status, 404);
  assert.equal((await read(base(project, randomUUID()) + "/" + first.selectionId)).status, 404);
  assert.deepEqual(await (await read(base(project))).json(), { observations: [changed, first] });

  if (process.env.FRAMER_TEST_CLI) {
    const fixture = mkdtempSync(path.join(tempRoot, "framer-observation-"));
    t.after(() => { if (path.dirname(realpathSync(fixture)) === tempRoot) rmSync(fixture, { recursive: true }); });
    writeFileSync(path.join(fixture, "sample.ts"),
      "export const fixtureValue = 123; class Sample { ['private-marker' + 2]() {} }\n");
    const command = ["graph", "--depth", "4", "--publish-to-project", project, "--repository-id", repo];
    const { stdout } = await promisify(execFile)(process.execPath, [process.env.FRAMER_TEST_CLI, ...command], {
      cwd: fixture, env: { ...process.env, CHATLEDGER_ORIGIN: origin }, timeout: 30000,
    });
    const published = JSON.parse(stdout);
    const actual = await (await read(base(project) + "/" + published.selectionId)).json();
    assert.equal(actual.receipt.repositoryId, repo);
    assert.ok(actual.graph.nodes.some((n: {id: string}) => n.id === "symbol:sample.ts#fixtureValue"));
    assert.equal(actual.graph.partial, true);
    assert.doesNotMatch(JSON.stringify(actual.graph), /private-marker/);
    t.diagnostic("Built Framer CLI published the isolated repository observation and its symbol.");
    if (process.env.CHATLEDGER_TEST_PLAYWRIGHT) {
      const { chromium } = require(process.env.CHATLEDGER_TEST_PLAYWRIGHT);
      const browser = await chromium.launch({ executablePath: process.env.CHATLEDGER_TEST_BROWSER, chromiumSandbox: true });
      try {
        const page = await browser.newPage();
        await page.goto(origin + "/framer/graph");
        await page.locator("#project").fill(project);
        await page.locator("#repository").fill(repo);
        await page.locator("#token").fill(token);
        await page.getByRole("button", { name: "Load project" }).click();
        await page.locator("details").filter({ has: page.locator("#rows") }).locator("summary").click();
        await page.locator("#rows").getByRole("button", {name: "sample.ts", exact: true}).click();
        await page.locator("#inspector").filter({hasText: "Source path: sample.ts"}).waitFor();
        t.diagnostic("Browser loaded the latest published observation and inspected sample.ts.");
      } finally { await browser.close(); }
    }
  }
  const count = await pool.query("SELECT count(*)::int AS n FROM activity_events WHERE entity_id=$1 AND event_type='repository.observation_recorded'", [repo]);
  assert.equal(count.rows[0].n, process.env.FRAMER_TEST_CLI ? 3 : 2);
  await pool.query("CREATE FUNCTION fixture_fail_observation_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture rejection'; END $$");
  await pool.query("CREATE TRIGGER fixture_fail_observation_audit BEFORE INSERT ON activity_events FOR EACH ROW WHEN (NEW.event_type = 'repository.observation_recorded') EXECUTE FUNCTION fixture_fail_observation_audit()");
  const failedRepo = randomUUID();
  try {
    assert.equal((await post(base(project, failedRepo), graph)).status, 503);
    assert.deepEqual(await (await read(base(project, failedRepo))).json(), { observations: [] });
  } finally {
    await pool.query("DROP TRIGGER fixture_fail_observation_audit ON activity_events");
    await pool.query("DROP FUNCTION fixture_fail_observation_audit()");
  }
});
