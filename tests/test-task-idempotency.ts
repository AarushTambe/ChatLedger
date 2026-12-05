import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { realpathSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

test("CL-FIX-001 complete atomic task creation idempotency against disposable PostgreSQL", { timeout: 30_000 }, async (t) => {
  const data = process.env.CHATLEDGER_TEST_DATA_DIR;
  assert.ok(data && process.env.DATABASE_URL, "Provide an explicit disposable PostgreSQL fixture.");
  const tempRoot = realpathSync(process.env.CHATLEDGER_TEST_TEMP_ROOT ?? tmpdir());
  assert.match(path.relative(tempRoot, realpathSync(data)), /^chatledger-postgres-fixture-[0-9a-f]{32}[\\/]data$/);
  process.env.DOTENV_CONFIG_PATH = devNull;

  const { pool } = await import("../services/api/src/db");
  t.after(() => pool.end());

  const token = randomBytes(32).toString("base64url");
  process.env.CHATLEDGER_LOCAL_TOKEN = token;
  process.env.CHATLEDGER_OWNER_EMAIL = `idem-owner-${randomBytes(6).toString("hex")}@fixture.invalid`;
  process.env.CHATLEDGER_OWNER_NAME = "Idempotency Owner";

  const ownerRow = await pool.query<{ id: string }>(
    "INSERT INTO users(email, display_name) VALUES ($1, $2) RETURNING id",
    [process.env.CHATLEDGER_OWNER_EMAIL, process.env.CHATLEDGER_OWNER_NAME],
  );
  const ownerId = ownerRow.rows[0].id;
  const foreignUser = await pool.query<{ id: string }>(
    "INSERT INTO users(email, display_name) VALUES ($1, $2) RETURNING id",
    [`foreign-${randomBytes(6).toString("hex")}@fixture.invalid`, "Foreign Owner"],
  );
  const foreignProject = await pool.query<{ id: string }>(
    "INSERT INTO projects(user_id, name) VALUES ($1, 'Foreign Proj') RETURNING id",
    [foreignUser.rows[0].id],
  );

  const { default: app } = await import("../services/api/src/server");
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const base = `http://127.0.0.1:${addr.port}/framer/v1`;
  const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

  const post = (urlPath: string, body: unknown, key?: string, extraHeaders: Record<string, string> = {}) =>
    fetch(base + urlPath, {
      method: "POST",
      headers: { ...auth, ...(key ? { "Idempotency-Key": key } : {}), ...extraHeaders },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });

  const p1Res = await post("/projects", { name: "Idem Proj 1" }, "idem-proj-one-00001");
  assert.equal(p1Res.status, 201);
  const { project: p1 } = await p1Res.json();
  const p2Res = await post("/projects", { name: "Idem Proj 2" }, "idem-proj-two-00002");
  assert.equal(p2Res.status, 201);
  const { project: p2 } = await p2Res.json();

  // Parent task for testing parentTaskId idempotency & scope
  const parentRes = await post(`/projects/${p1.id}/tasks`, { title: "Parent Task" }, "parent-task-key-0001");
  assert.equal(parentRes.status, 201);
  const { task: parentTask } = await parentRes.json();

  // 1. Rejection of malformed body / unsupported fields / unauthorized / foreign project
  assert.equal((await post(`/projects/${p1.id}/tasks`, ["not-an-object"])).status, 400);
  assert.equal((await post(`/projects/${p1.id}/tasks`, { title: "Bad", extraField: 1 })).status, 400);
  assert.equal((await post(`/projects/${p1.id}/tasks`, { title: "No Auth" }, undefined, { Authorization: "Bearer wrong" })).status, 401);
  assert.equal((await post(`/projects/${foreignProject.rows[0].id}/tasks`, { title: "Foreign" }, "foreign-task-key-001")).status, 404);

  // Foreign parent task rejected
  const p2TaskRes = await post(`/projects/${p2.id}/tasks`, { title: "P2 Task" });
  const { task: p2Task } = await p2TaskRes.json();
  assert.equal((await post(`/projects/${p1.id}/tasks`, { title: "Bad Parent", parentTaskId: p2Task.id })).status, 404);

  // 2. Omission / default / null normalization equivalence + conflict on every material field
  const keyA = "task-idem-key-normalize-001";
  const createdA = await post(`/projects/${p1.id}/tasks`, { title: "  Normalized Task  " }, keyA);
  assert.equal(createdA.status, 201);
  const bodyA = await createdA.json();
  assert.equal(bodyA.task.title, "Normalized Task");
  assert.equal(bodyA.task.description, null);
  assert.equal(bodyA.task.acceptanceCriteria, null);
  assert.equal(bodyA.task.priority, "medium");
  assert.equal(bodyA.task.parentTaskId, null);

  // Exact normalized replay with explicit defaults/nulls
  const replayNorm = await post(`/projects/${p1.id}/tasks`, {
    title: "Normalized Task",
    description: null,
    acceptanceCriteria: null,
    priority: null,
    parentTaskId: null,
  }, keyA);
  assert.equal(replayNorm.status, 200);
  assert.deepEqual(await replayNorm.json(), bodyA);

  // Conflicts for each material field
  const conflicts = [
    { title: "Other Title" },
    { title: "Normalized Task", description: "" },
    { title: "Normalized Task", description: "Added desc" },
    { title: "Normalized Task", acceptanceCriteria: "" },
    { title: "Normalized Task", acceptanceCriteria: "Criteria changed" },
    { title: "Normalized Task", priority: "high" },
    { title: "Normalized Task", parentTaskId: parentTask.id },
  ];
  for (const c of conflicts) {
    const res = await post(`/projects/${p1.id}/tasks`, c, keyA);
    assert.equal(res.status, 409, `Expected 409 conflict for ${JSON.stringify(c)}`);
  }

  // Same key in another project succeeds independently
  const crossProjRes = await post(`/projects/${p2.id}/tasks`, { title: "P2 Normalized" }, keyA);
  assert.equal(crossProjRes.status, 201);
  assert.notEqual((await crossProjRes.json()).task.id, bodyA.task.id);

  // 3. Full payload with acceptanceCriteria, description, priority, parentTaskId + original receipt stability after status edit
  const keyFull = "task-idem-key-full-000002";
  const fullPayload = {
    title: "Full Spec Task",
    description: "Detailed scope",
    acceptanceCriteria: "All unit + integration tests pass",
    priority: "urgent",
    parentTaskId: parentTask.id,
  };
  const createdFull = await post(`/projects/${p1.id}/tasks`, fullPayload, keyFull);
  assert.equal(createdFull.status, 201);
  const fullBody = await createdFull.json();

  // Mutate task status and version
  const patchRes = await fetch(`${base}/projects/${p1.id}/tasks/${fullBody.task.id}/status`, {
    method: "PATCH",
    headers: { ...auth, "Idempotency-Key": "status-move-idem-0001" },
    body: JSON.stringify({ expectedVersion: 1, status: "In Progress" }),
  });
  assert.equal(patchRes.status, 200);

  // Replay MUST return original 201 task snapshot (status Proposed, version 1) as HTTP 200
  const replayAfterEdit = await post(`/projects/${p1.id}/tasks`, fullPayload, keyFull);
  assert.equal(replayAfterEdit.status, 200);
  assert.deepEqual(await replayAfterEdit.json(), fullBody);

  // Differing acceptanceCriteria still conflicts
  assert.equal((await post(`/projects/${p1.id}/tasks`, { ...fullPayload, acceptanceCriteria: "Relaxed criteria" }, keyFull)).status, 409);

  // 4. Concurrency: identical & conflicting submissions
  const concKey = "task-idem-key-concurrent-03";
  const concPayload = {
    title: "Concurrent Task",
    description: "Race test",
    acceptanceCriteria: "Single row only",
    priority: "high",
  };
  const [r1, r2, r3] = await Promise.all([
    post(`/projects/${p1.id}/tasks`, concPayload, concKey),
    post(`/projects/${p1.id}/tasks`, concPayload, concKey),
    post(`/projects/${p1.id}/tasks`, { ...concPayload, acceptanceCriteria: "Different criteria" }, concKey),
  ]);
  const statuses = [r1.status, r2.status, r3.status];
  assert.equal(r3.status === 409 || r1.status === 409 || r2.status === 409, true);
  assert.ok(statuses.includes(201));
  assert.ok(statuses.includes(200));
  const createdRows = await pool.query<{ id: string }>(
    `SELECT t.id FROM tasks t
     JOIN activity_events a ON a.entity_id = t.id AND a.event_type = 'task.created'
     WHERE a.user_id = $1 AND a.project_id = $2 AND a.payload ->> 'idempotency_key' = $3`,
    [ownerId, p1.id, concKey],
  );
  assert.equal(createdRows.rowCount, 1);

  // 5. Legacy key without idempotency_v === 2 fails closed (409) without rewriting receipt
  const legacyKey = "legacy-task-key-pre-v2-001";
  const legacyTaskId = randomUUID();
  await pool.query(
    `INSERT INTO tasks (id, user_id, project_id, title, acceptance_criteria, priority)
     VALUES ($1, $2, $3, 'Legacy Task', 'Old criteria', 'low')`,
    [legacyTaskId, ownerId, p1.id],
  );
  await pool.query(
    `INSERT INTO activity_events (user_id, project_id, task_id, event_type, entity_type, entity_id, payload)
     VALUES ($1, $2, $3, 'task.created', 'task', $3, $4::jsonb)`,
    [ownerId, p1.id, legacyTaskId, JSON.stringify({ title: "Legacy Task", status: "Proposed", parent_task_id: null, idempotency_key: legacyKey })],
  );
  const legacyReplay = await post(`/projects/${p1.id}/tasks`, { title: "Legacy Task", acceptanceCriteria: "Old criteria", priority: "low" }, legacyKey);
  assert.equal(legacyReplay.status, 409);
  const untouchedReceipt = await pool.query<{ payload: Record<string, unknown> }>(
    `SELECT payload FROM activity_events WHERE task_id = $1 AND event_type = 'task.created'`,
    [legacyTaskId],
  );
  assert.equal(untouchedReceipt.rows[0].payload.idempotency_v, undefined);

  // 6. Audit trigger failure rolls back task creation atomically
  await pool.query(`
    CREATE FUNCTION public.test_abort_task_created_audit() RETURNS TRIGGER AS $$
    BEGIN
      IF NEW.event_type = 'task.created' AND NEW.payload->>'title' = 'Rollback Trigger Task' THEN
        RAISE EXCEPTION 'Simulated audit failure';
      END IF;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;
    CREATE TRIGGER trg_test_abort_task_audit
      BEFORE INSERT ON activity_events
      FOR EACH ROW EXECUTE FUNCTION public.test_abort_task_created_audit();
  `);
  try {
    const rbKey = "task-rollback-key-000001";
    const rbRes = await post(`/projects/${p1.id}/tasks`, { title: "Rollback Trigger Task", acceptanceCriteria: "Should roll back" }, rbKey);
    assert.equal(rbRes.status, 503);
    const leaked = await pool.query(
      "SELECT 1 FROM tasks WHERE user_id = $1 AND project_id = $2 AND title = 'Rollback Trigger Task'",
      [ownerId, p1.id],
    );
    assert.equal(leaked.rowCount, 0);
  } finally {
    await pool.query("DROP TRIGGER IF EXISTS trg_test_abort_task_audit ON activity_events");
    await pool.query("DROP FUNCTION IF EXISTS public.test_abort_task_created_audit()");
  }

  // 7. Commit-before-response interruption: client drops before receiving 201; retry receives exact committed 200 receipt.
  const { createServer, request: httpRequest } = await import("node:http");
  let droppedFirst = false;
  const flakyGateway = createServer((req, res) => {
    const upstream = httpRequest(
      {
        hostname: "127.0.0.1",
        port: addr.port,
        path: req.url,
        method: req.method,
        headers: { ...req.headers, host: `127.0.0.1:${addr.port}` },
      },
      (upRes) => {
        if (!droppedFirst) {
          droppedFirst = true;
          upRes.resume();
          upRes.once("end", () => res.socket?.destroy());
          return;
        }
        res.writeHead(upRes.statusCode ?? 500, upRes.headers);
        upRes.pipe(res);
      },
    );
    req.pipe(upstream);
  });
  flakyGateway.listen(0, "127.0.0.1");
  await once(flakyGateway, "listening");
  t.after(() => new Promise<void>((resolve) => flakyGateway.close(() => resolve())));
  const gwAddr = flakyGateway.address();
  assert.ok(gwAddr && typeof gwAddr !== "string");

  const interruptedKey = "task-interrupted-commit-01";
  const interruptedPayload = {
    title: "Commit Before Disconnect",
    description: "Server commits before socket resets",
    acceptanceCriteria: "Safe retry returns exact receipt",
    priority: "high",
    parentTaskId: parentTask.id,
  };
  await assert.rejects(
    fetch(`http://127.0.0.1:${gwAddr.port}/framer/v1/projects/${p1.id}/tasks`, {
      method: "POST",
      headers: { ...auth, "Idempotency-Key": interruptedKey },
      body: JSON.stringify(interruptedPayload),
    }),
  );
  const retryInterrupted = await fetch(`http://127.0.0.1:${gwAddr.port}/framer/v1/projects/${p1.id}/tasks`, {
    method: "POST",
    headers: { ...auth, "Idempotency-Key": interruptedKey },
    body: JSON.stringify(interruptedPayload),
  });
  assert.equal(retryInterrupted.status, 200);
  const retriedJson = await retryInterrupted.json();
  assert.equal(retriedJson.task.title, "Commit Before Disconnect");
  assert.equal(retriedJson.task.acceptanceCriteria, "Safe retry returns exact receipt");
  assert.equal(retriedJson.task.priority, "high");
  assert.equal(retriedJson.task.parentTaskId, parentTask.id);
  const interruptedCount = await pool.query(
    `SELECT 1 FROM activity_events
     WHERE user_id = $1 AND project_id = $2 AND event_type = 'task.created'
       AND payload ->> 'idempotency_key' = $3`,
    [ownerId, p1.id, interruptedKey],
  );
  assert.equal(interruptedCount.rowCount, 1);

  // 8. Fresh server instance ("restart") still replays original 200 receipt
  const server2 = app.listen(0, "127.0.0.1");
  await once(server2, "listening");
  t.after(() => new Promise<void>((resolve) => server2.close(() => resolve())));
  const addr2 = server2.address();
  assert.ok(addr2 && typeof addr2 !== "string");
  const replayRestart = await fetch(`http://127.0.0.1:${addr2.port}/framer/v1/projects/${p1.id}/tasks`, {
    method: "POST",
    headers: { ...auth, "Idempotency-Key": keyFull },
    body: JSON.stringify(fullPayload),
  });
  assert.equal(replayRestart.status, 200);
  assert.deepEqual(await replayRestart.json(), fullBody);
});
