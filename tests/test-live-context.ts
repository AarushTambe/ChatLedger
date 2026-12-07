import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

test("authenticated live context, graph and scoped task changes through the local API", async (t) => {
  const expectedDir = process.env.CHATLEDGER_TEST_DATA_DIR;
  assert.ok(expectedDir && process.env.DATABASE_URL, "Provide an explicit disposable PostgreSQL fixture.");
  const relative = path.relative(realpathSync(process.env.CHATLEDGER_TEST_TEMP_ROOT ?? tmpdir()), realpathSync(expectedDir));
  assert.match(relative, /^chatledger-postgres-fixture-[0-9a-f]{32}[\\/]data$/);
  const { pool } = await import("../services/api/src/db");
  t.after(() => pool.end());
  const identity = await pool.query("SHOW data_directory");
  assert.equal(realpathSync(identity.rows[0].data_directory), realpathSync(expectedDir));
  const token = randomBytes(32).toString("base64url");
  process.env.CHATLEDGER_LOCAL_TOKEN = token;
  process.env.CHATLEDGER_OWNER_EMAIL = "owner@context.test";
  process.env.CHATLEDGER_OWNER_NAME = "Fixture";
  const users = await pool.query("INSERT INTO users (email, display_name) VALUES ($1, 'Fixture'), ('foreign@context.test', 'Foreign') RETURNING id, email", [process.env.CHATLEDGER_OWNER_EMAIL]);
  const owner = users.rows[0].id;
  const foreign = users.rows[1].id;
  const projects = await pool.query("INSERT INTO projects (user_id, name) VALUES ($1, 'Project'), ($1, 'Empty'), ($2, 'Other') RETURNING id", [owner, foreign]);
  const [projectId, emptyId, foreignId] = projects.rows.map((row) => row.id);
  await pool.query(
    "INSERT INTO tasks (id, user_id, project_id, title, acceptance_criteria, updated_at) SELECT md5(i::text)::uuid, $1, $2, 'Task ' || i, 'ledger-only', '2026-01-01T00:00:00Z' FROM generate_series(1, 23) i",
    [owner, projectId],
  );
  const { default: app } = await import("../services/api/src/server");
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  const contextPath = (id: string) => `/framer/v1/projects/${id}/context`;
  const get = (url: string, credential?: string) => fetch(`${origin}${url}`, {
    headers: credential ? { Authorization: `Bearer ${credential}` } : undefined,
  });
  assert.equal((await get(contextPath(projectId))).status, 401);
  assert.equal((await get("/api/projects")).status, 401);
  const invalid = await fetch(origin + "/api/projects", { method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + token }, body: "private-fixture-marker" });
  assert.equal(invalid.status, 400);
  assert.deepEqual(await invalid.json(), { error: "Invalid request body." });
  assert.equal((await get(contextPath(projectId), "A".repeat(43))).status, 401);
  assert.equal((await get(contextPath("invalid"), token)).status, 400);
  assert.equal((await get(contextPath(foreignId), token)).status, 404);
  assert.equal((await get(contextPath("11111111-1111-4111-8111-111111111111"), token)).status, 404);
  const empty = await get(contextPath(emptyId), token);
  assert.equal(empty.status, 200);
  assert.deepEqual((await empty.json()).tasks, { status: "available", items: [] });
  const response = await get(contextPath(projectId), token);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const snapshot = await response.json();
  assert.equal(snapshot.tasks.items.length, 20);
  const ids = snapshot.tasks.items.map(({ id }: { id: string }) => id);
  assert.deepEqual(ids, ids.slice().sort());
  assert.doesNotMatch(JSON.stringify(snapshot), /user_id|ledger-only/);
  const hierarchy = await pool.query(
    "INSERT INTO project_nodes (user_id, project_id, node_type, name, relative_path) VALUES ($1, $2, 'folder', 'Fixture root', '') RETURNING id",
    [owner, projectId],
  );
  await pool.query("INSERT INTO task_dependencies (task_id, depends_on_task_id) VALUES ($1, $2)", [ids[0], ids[1]]);
  const graphPath = (id: string) => `/framer/v1/projects/${id}/graph`;
  assert.equal((await get(graphPath(projectId))).status, 401);
  assert.equal((await get(graphPath(foreignId), token)).status, 404);
  const graphResponse = await get(graphPath(projectId), token);
  assert.equal(graphResponse.status, 200);
  const graph = await graphResponse.json();
  assert.equal(graph.nodes.length, 25);
  assert.ok(graph.edges.some(({ from, to, relation }: { from: string; to: string; relation: string }) =>
    from === `task:${ids[0]}` && to === `task:${ids[1]}` && relation === "depends_on"));
  assert.ok(graph.edges.some(({ to, relation }: { to: string; relation: string }) =>
    to === `node:${hierarchy.rows[0].id}` && relation === "contains"));
  assert.doesNotMatch(JSON.stringify(graph), /user_id|ledger-only/);
  const route = (project: string, from: string, to: string) =>
    graphPath(project) + "/path?" + new URLSearchParams({ from, to, relation: "depends_on" });
  const forward = route(projectId, "task:" + ids[0], "task:" + ids[1]);
  assert.equal((await get(forward)).status, 401);
  assert.equal((await get(forward + "&depth=9", token)).status, 400);
  assert.equal((await get(forward + "&relation=all", token)).status, 400);
  assert.equal((await get(route(foreignId, "task:" + ids[0], "task:" + ids[1]), token)).status, 404);
  assert.equal((await get(route(projectId, "task:" + ids[0], "project:" + foreignId), token)).status, 404);
  const trace = await (await get(forward, token)).json();
  assert.equal(trace.revision, graph.revision);
  assert.deepEqual(trace.nodes.map((node: {id: string}) => node.id), ["task:" + ids[0], "task:" + ids[1]]);
  assert.equal(trace.edges[0].source.table, "task_dependencies");
  assert.equal((await (await get(route(projectId, "task:" + ids[1], "task:" + ids[0]), token)).json()).found, false);
  const checkpointsPath = (project: string) => `/framer/v1/projects/${project}/checkpoints`;
  const save = (id: string, credential: string = token) => fetch(origin + checkpointsPath(id), {
    method: "POST", headers: { Authorization: `Bearer ${credential}` },
  });
  assert.equal((await save(projectId, "A".repeat(43))).status, 401);
  assert.equal((await save(foreignId)).status, 404);
  assert.equal((await get(checkpointsPath(foreignId), token)).status, 404);
  assert.equal((await get(checkpointsPath(projectId) + "/invalid", token)).status, 400);
  assert.equal((await get(checkpointsPath(projectId) + "?limit=100", token)).status, 400);
  assert.deepEqual(await (await get(checkpointsPath(projectId), token)).json(), { checkpoints: [] });
  const saves = await Promise.all([save(projectId), save(projectId)]);
  assert.ok(saves.every(response => response.status === 200));
  const [original, duplicate] = await Promise.all(saves.map(response => response.json()));
  assert.equal(original.revision, graph.revision);
  assert.deepEqual(original, duplicate);
  const before = await (await get(checkpointsPath(projectId) + "/" + original.revision, token)).json();
  assert.deepEqual(before.nodes, graph.nodes);
  assert.deepEqual(before.edges, graph.edges);
  assert.equal((await get(checkpointsPath(foreignId) + "/" + original.revision, token)).status, 404);
  assert.equal((await get(checkpointsPath(emptyId) + "/" + original.revision, token)).status, 404);
  const graphPage = await get("/framer/graph");
  assert.equal(graphPage.status, 200);
  assert.match(graphPage.headers.get("content-security-policy") ?? "", /connect-src 'self'/);
  assert.match(await graphPage.text(), /<canvas id="map"/);
  assert.equal((await get("/framer/graph.js")).status, 200);
  const timings = [];
  for (let i = 0; i < 12; i++) {
    const start = performance.now();
    const next = await get(graphPath(projectId), token);
    assert.equal(next.status, 200);
    assert.equal((await next.json()).revision, graph.revision);
    timings.push(performance.now() - start);
  }
  timings.sort((a, b) => a - b);
  t.diagnostic(`Loopback graph, 25 nodes/${graph.edges.length} edges, 12 warm requests: median ${timings[5].toFixed(1)} ms, max ${timings[11].toFixed(1)} ms`);

  if (process.env.CHATLEDGER_TEST_PLAYWRIGHT) {
    const { chromium } = require(process.env.CHATLEDGER_TEST_PLAYWRIGHT);
    const browser = await chromium.launch({
      executablePath: process.env.CHATLEDGER_TEST_BROWSER,
      chromiumSandbox: true,
    });
    try {
      const page = await browser.newPage();
      const errors: string[] = [];
      page.on("pageerror", (error: Error) => errors.push(error.message));
      await page.goto(`${origin}/framer/graph`);
      await page.locator("#project").fill(projectId);
      await page.locator("#token").fill("Z".repeat(43));
      await page.getByRole("button", { name: "Load project" }).click();
      await page.getByRole("status").filter({ hasText: "HTTP 401" }).waitFor();
      assert.equal(await page.locator("#rows tr").count(), 0);
      await page.locator("#token").fill(token);
      const started = performance.now();
      await page.getByRole("button", { name: "Load project" }).click();
      await page.getByRole("status").filter({ hasText: "25 nodes" }).waitFor();
      const loadMs = performance.now() - started;
      assert.equal(await page.locator("#rows tr").count(), 25);
      await page.getByRole("button", { name: "3D Explorer", exact: true }).click();
      const bounds = await page.locator("#map").boundingBox();
      assert.ok(bounds && bounds.width > 0);
      const readCanvas = () => page.locator("#map").evaluate((canvas: HTMLCanvasElement) => canvas.toDataURL());
      const before = await readCanvas();
      await page.locator("#map").press("ArrowRight");
      assert.notEqual(await readCanvas(), before);
      await page.locator("#search").fill("Fixture root");
      await page.getByRole("button", { name: "Find", exact: true }).click();
      await page.locator("#inspector").filter({ hasText: "Source: project_nodes" }).waitFor();
      await page.locator("details").filter({ has: page.locator("#rows") }).locator("summary").click();
      await page.locator("#rows").getByRole("button", { name: "Task 1", exact: true }).click();
      await page.locator("#inspector").filter({ hasText: "Source: tasks" }).waitFor();
      assert.equal(await page.locator("#token").inputValue(), "");
      await page.locator("#revision").fill(original.revision);
      await page.locator("#compare").fill(original.revision);
      await page.locator("#token").fill(token);
      await page.getByRole("button", { name: "Load project" }).click();
      await page.locator("#changes summary").click();
      await page.getByText("No changes in the selected graph.").waitFor();
      await pool.query("UPDATE project_nodes SET name = $1 WHERE user_id = $2 AND project_id = $3 AND id = $4",
        ["Renamed fixture folder", owner, projectId, hierarchy.rows[0].id]);
      await page.locator("#revision").fill("");
      await page.locator("#token").fill(token);
      await page.getByRole("button", { name: "Load project" }).click();
      await page.getByText("Changed Renamed fixture folder", { exact: true }).waitFor();
      assert.deepEqual(errors, []);
      t.diagnostic(`Browser fixture loaded/rendered 25 nodes in ${loadMs.toFixed(0)} ms; load plus interaction checks ${(performance.now() - started).toFixed(0)} ms`);
    } finally {
      await browser.close();
    }
  }

  const cli = process.env.FRAMER_TEST_CLI;
  if (cli) {
    const child = spawn(process.execPath,
      [cli, "explain", "Inspect project", "--chatledger-project", projectId, "--json"],
      { cwd: process.env.FRAMER_TEST_CWD, env: { ...process.env, CHATLEDGER_ORIGIN: origin } },
    );
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (part) => { output += part; });
    const [code] = await once(child, "close");
    assert.equal(code, 0);
    const packet = JSON.parse(output).implementationPacket;
    assert.equal(packet.persistentProjectState.chatLedger.project.id, projectId);
    assert.equal(packet.persistentProjectState.chatLedger.tasks.items.length, 20);
    assert.deepEqual(packet.authoritativeTask.authoritativeAcceptanceCriteria.items, []);
  }
  await pool.query("UPDATE projects SET name = repeat('x', 161) WHERE id = $1", [projectId]);
  assert.equal((await get(contextPath(projectId), token)).status, 413);

  const update = (project: string, key: string, expectedVersion: number, status: string, auth = token) =>
    fetch(`${origin}/framer/v1/projects/${project}/tasks/${ids[0]}/status`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${auth}`, "Idempotency-Key": key, "Content-Type": "application/json" },
      body: JSON.stringify({ expectedVersion, status }),
    });
  assert.equal((await update(projectId, "test-key-unknown-0001", 1, "Blocked", "A".repeat(43))).status, 401);
  assert.equal((await update(foreignId, "test-key-foreign-0001", 1, "Blocked")).status, 404);
  const duplicates = await Promise.all([
    update(projectId, "test-key-duplicate-01", 1, "Blocked"),
    update(projectId, "test-key-duplicate-01", 1, "Blocked"),
  ]);
  assert.ok(duplicates.every((response) => response.status === 200));
  const [first, replay] = await Promise.all(duplicates.map((response) => response.json()));
  assert.deepEqual(first, replay);
  assert.equal(first.task.version, 2);
  assert.equal((await update(projectId, "test-key-duplicate-01", 1, "Done")).status, 409);
  assert.equal((await update(projectId, "test-key-stale-000001", 1, "Done")).status, 409);
  const changedResponse = await save(projectId);
  assert.equal(changedResponse.status, 200);
  const changed = await changedResponse.json();
  assert.notEqual(changed.revision, original.revision);
  const after = await (await get(checkpointsPath(projectId) + "/" + changed.revision, token)).json();
  const taskStatus = (snapshot: typeof after) => snapshot.nodes.find((n: { id: string }) => n.id === `task:${ids[0]}`).status;
  assert.equal(taskStatus(after), "Blocked");
  assert.notEqual(taskStatus(before), "Blocked");
  assert.deepEqual(await (await get(checkpointsPath(projectId) + "/" + original.revision, token)).json(), before);
  assert.deepEqual(await (await get(checkpointsPath(projectId), token)).json(), { checkpoints: [changed, original] });

  await pool.query(`
    CREATE FUNCTION fixture_reject_audit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'fixture audit failure'; END; $$;
    CREATE TRIGGER fixture_reject_audit BEFORE INSERT ON activity_events
      FOR EACH ROW EXECUTE FUNCTION fixture_reject_audit();
  `);
  try {
    assert.equal((await update(projectId, "test-key-rollback-001", 2, "Done")).status, 503);
    assert.equal((await save(emptyId)).status, 503);
    assert.deepEqual(await (await get(checkpointsPath(emptyId), token)).json(), { checkpoints: [] });
  } finally {
    await pool.query("DROP TRIGGER IF EXISTS fixture_reject_audit ON activity_events; DROP FUNCTION IF EXISTS fixture_reject_audit()");
  }
  const checkpointEvents = await pool.query(
    "SELECT payload->>'revision' AS revision FROM activity_events WHERE project_id = $1 AND event_type = 'project.graph_checkpoint_created' ORDER BY revision",
    [projectId],
  );
  assert.deepEqual(checkpointEvents.rows.map(row => row.revision), [changed.revision, original.revision].sort());
  const stored = await pool.query("SELECT status, version FROM tasks WHERE id = $1", [ids[0]]);
  assert.deepEqual(stored.rows[0], { status: "Blocked", version: 2 });
  const audit = await pool.query("SELECT event_type FROM activity_events WHERE task_id = $1", [ids[0]]);
  assert.deepEqual(audit.rows, [{ event_type: "task.status_changed" }]);
});
