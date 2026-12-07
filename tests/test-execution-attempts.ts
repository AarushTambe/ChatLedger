import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { realpathSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { parseAttemptAdmission, parseAttemptTransition } from "../services/api/src/execution-attempts-format";

const sha = (c: string) => c.repeat(64);
const key = () => randomBytes(16).toString("base64url");
const base = (repositoryId: string) => ({
  attemptId: randomUUID(), repositoryId, role: "project-worker", sourceRevision: sha("1"),
  profileSha256: sha("2"), protectedInputsSha256: sha("3"), approvalSha256: sha("4"),
});

test("attempt formats admit only bounded, explicit fields", () => {
  const repo = randomUUID();
  const ok = base(repo);
  assert.deepEqual(parseAttemptAdmission(ok), {
    ...ok, workflowId: null, workflowTaskId: null, retryOfAttemptId: null, prerequisites: [],
  });
  const [a, b] = [randomUUID(), randomUUID()].sort();
  assert.deepEqual(parseAttemptAdmission({ ...ok, prerequisites: [{ taskId: b, attemptId: a }, { taskId: a, attemptId: b }] })?.prerequisites,
    [{ taskId: a, attemptId: b }, { taskId: b, attemptId: a }]);
  for (const update of [
    { role: "planner" }, { sourceRevision: "HEAD" }, { attemptId: "x" }, { workflowId: randomUUID() },
    { retryOfAttemptId: ok.attemptId }, { prompt: "raw" },
    { prerequisites: [{ taskId: a, attemptId: ok.attemptId }] },
    { prerequisites: [{ taskId: a, attemptId: b }, { taskId: a, attemptId: b }] },
    { prerequisites: Array.from({ length: 17 }, () => ({ taskId: randomUUID(), attemptId: randomUUID() })) },
  ]) assert.equal(parseAttemptAdmission({ ...ok, ...update }), undefined);
  assert.deepEqual(parseAttemptTransition({ expectedVersion: 1, state: "failed", reasonCode: "worker.lost" }),
    { expectedVersion: 1, state: "failed", reasonCode: "worker.lost", evidenceSha256: null });
  for (const body of [
    { expectedVersion: 0, state: "failed" }, { expectedVersion: 1, state: "running" },
    { expectedVersion: 1, state: "failed", reasonCode: "Has Spaces" }, { expectedVersion: 1, state: "verified", log: "x" },
  ]) assert.equal(parseAttemptTransition(body), undefined);
});

test("execution attempts are scoped, replayable, fenced and never touch canonical task state", async t => {
  const data = process.env.CHATLEDGER_TEST_DATA_DIR;
  assert.ok(data && process.env.DATABASE_URL, "Provide an explicit disposable PostgreSQL fixture.");
  const tempRoot = realpathSync(process.env.CHATLEDGER_TEST_TEMP_ROOT ?? tmpdir());
  assert.match(path.relative(tempRoot, realpathSync(data)), /^chatledger-postgres-fixture-[0-9a-f]{32}[\\/]data$/);
  process.env.DOTENV_CONFIG_PATH = devNull;
  const { pool } = await import("../services/api/src/db");
  assert.equal(realpathSync((await pool.query("SHOW data_directory")).rows[0].data_directory), realpathSync(data));
  const token = randomBytes(32).toString("base64url");
  process.env.CHATLEDGER_LOCAL_TOKEN = token;
  process.env.CHATLEDGER_OWNER_EMAIL = "attempts@fixture.invalid";
  process.env.CHATLEDGER_OWNER_NAME = "Fixture";
  const { rows: users } = await pool.query("INSERT INTO users(email, display_name) VALUES ($1,'Owner'), ('attempts-foreign@fixture.invalid','Other') RETURNING id",
    [process.env.CHATLEDGER_OWNER_EMAIL]);
  const [owner, other] = users.map(row => row.id);
  const { rows: projects } = await pool.query("INSERT INTO projects(user_id,name) VALUES ($1,'Project'),($1,'Sibling'),($2,'Foreign') RETURNING id", [owner, other]);
  const [project, sibling, foreign] = projects.map(row => row.id);
  const { rows: tasks } = await pool.query(`INSERT INTO tasks(user_id,project_id,title) VALUES
    ($1,$3,'Worker task'),($1,$3,'Dependent task'),($1,$4,'Sibling task'),($2,$5,'Foreign task') RETURNING id`,
    [owner, other, project, sibling, foreign]);
  const [task, task2, siblingTask, foreignTask] = tasks.map(row => row.id);
  const repo = randomUUID();
  const otherRepo = randomUUID();
  await pool.query(`INSERT INTO repository_graph_observations(user_id,project_id,repository_id,selection_id,source_revision,captured_at,graph)
    VALUES ($1,$2,$3,$5,$5,NOW(),'{}'), ($1,$2,$4,$5,$5,NOW(),'{}')`, [owner, project, repo, otherRepo, sha("5")]);

  const { default: app } = await import("../services/api/src/server");
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = "http://127.0.0.1:" + address.port;
  const route = (p = project, id = task) => `${origin}/framer/v1/projects/${p}/tasks/${id}/execution-attempts`;
  const auth = { Authorization: `Bearer ${token}` };
  const post = (url: string, body: unknown, k: string | null = key()) => fetch(url, {
    method: "POST", body: JSON.stringify(body),
    headers: { ...auth, "Content-Type": "application/json", ...(k ? { "Idempotency-Key": k } : {}) },
  });
  const admit = (body: unknown, k = key(), url = route()) => post(url, body, k);
  const move = (attemptId: string, body: unknown, k = key(), url = route()) => post(`${url}/${attemptId}/transitions`, body, k);
  const json = async (response: Response) => ({ status: response.status, body: await response.json() });

  const { readFullProjectRevision, readReviewContextRevision } = await import("../services/api/src/project-graph");
  const before = {
    revision: await readFullProjectRevision(owner, project),
    review: await readReviewContextRevision(owner, project, task),
    tasks: (await pool.query("SELECT id, status, version FROM tasks WHERE project_id=$1 ORDER BY id", [project])).rows,
  };

  // Authentication, validation and scope.
  const root = base(repo);
  assert.equal((await fetch(route())).status, 401);
  assert.equal((await post(route(), root, null)).status, 400);
  assert.equal((await admit({ ...root, role: "planner" })).status, 400);
  for (const url of [route(project, foreignTask), route(foreign, foreignTask), route(project, siblingTask), route(sibling, task)]) {
    assert.equal((await admit(root, key(), url)).status, 404);
    assert.equal((await fetch(url, { headers: auth })).status, 404);
  }
  assert.equal((await admit({ ...root, repositoryId: randomUUID() })).status, 404, "unobserved repository");

  // Concurrent identical admissions record one attempt and one audit event.
  const rootKey = key();
  const first = await Promise.all([admit(root, rootKey), admit(root, rootKey)].map(p => p.then(json)));
  assert.deepEqual(first.map(r => r.status).sort(), [200, 201]);
  assert.deepEqual(first[0].body, first[1].body);
  const receipt = first[0].body;
  assert.equal(receipt.attemptNumber, 1);
  assert.equal(receipt.chainRootAttemptId, root.attemptId);
  assert.equal(receipt.state, "running");
  assert.equal((await pool.query("SELECT 1 FROM activity_events WHERE event_type='task.execution_attempt_admitted' AND entity_id=$1", [root.attemptId])).rowCount, 1);
  const conflict = await json(await admit({ ...root, profileSha256: sha("9") }, rootKey));
  assert.deepEqual([conflict.status, conflict.body.code], [409, "ATTEMPT_CONFLICT"]);
  assert.equal((await admit(root)).status, 409, "same attempt under another key");
  assert.equal((await admit(root, rootKey, route(sibling, siblingTask))).status, 404, "replay outside scope");
  const early = await json(await admit({ ...base(repo), retryOfAttemptId: root.attemptId }));
  assert.deepEqual([early.status, early.body.code], [409, "RETRY_PARENT_NOT_TERMINAL"]);

  // Transitions: version fencing, evidence requirement, matrix, exact replay.
  const unproven = await json(await move(root.attemptId, { expectedVersion: 1, state: "verified" }));
  assert.deepEqual([unproven.status, unproven.body.code], [409, "VERIFICATION_EVIDENCE_REQUIRED"]);
  const stale = await json(await move(root.attemptId, { expectedVersion: 2, state: "failed" }));
  assert.deepEqual([stale.status, stale.body.code], [409, "STALE_ATTEMPT_VERSION"]);
  const cleanupKey = key();
  const cleanup = await json(await move(root.attemptId, { expectedVersion: 1, state: "cleanup-required", reasonCode: "worker.lost" }, cleanupKey));
  assert.equal(cleanup.status, 200);
  assert.deepEqual([cleanup.body.previousState, cleanup.body.state, cleanup.body.version], ["running", "cleanup-required", 2]);
  const invalid = await json(await move(root.attemptId, { expectedVersion: 2, state: "verified" }));
  assert.deepEqual([invalid.status, invalid.body.code], [409, "INVALID_ATTEMPT_TRANSITION"]);
  assert.equal((await move(root.attemptId, { expectedVersion: 2, state: "cancelled" })).status, 200);
  const replay = await json(await move(root.attemptId, { expectedVersion: 1, state: "cleanup-required", reasonCode: "worker.lost" }, cleanupKey));
  assert.deepEqual(replay, cleanup, "old receipt replays after later transitions");
  assert.equal((await move(root.attemptId, { expectedVersion: 1, state: "failed" }, cleanupKey)).status, 409);
  const late = await json(await move(root.attemptId, { expectedVersion: 3, state: "verified" }));
  assert.deepEqual([late.status, late.body.code], [409, "INVALID_ATTEMPT_TRANSITION"]);

  // A cancelled attempt cannot publish late managed verification.
  const checkpoint = await (await fetch(`${origin}/framer/v1/projects/${project}/checkpoints`, { method: "POST", headers: auth })).json();
  const managed = async (runId: string) => {
    const reviewContextRevision = await readReviewContextRevision(owner, project, task, undefined, checkpoint.revision);
    return fetch(`${origin}/framer/v1/projects/${project}/tasks/${task}/run-evidence`, {
      method: "POST", headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({
        runId, mode: "managed-local-verified", outcome: "completed", checkpointRevision: checkpoint.revision,
        artifactSha256: sha("a"), sourceSha256: sha("b"), candidateSha256: sha("c"), testSha256: sha("d"),
        reviewContextRevision, reviewContextAlgorithm: "review-context:v2",
      }),
    });
  };
  const fenced = await json(await managed(root.attemptId));
  assert.deepEqual([fenced.status, fenced.body.code], [409, "ATTEMPT_NOT_RUNNING"]);
  assert.equal((await pool.query("SELECT 1 FROM task_run_evidence WHERE run_id=$1", [root.attemptId])).rowCount, 0);

  // Retry chain: scope must match, numbering follows the chain, one successor per parent.
  const mismatch = await json(await admit({ ...base(otherRepo), retryOfAttemptId: root.attemptId }));
  assert.deepEqual([mismatch.status, mismatch.body.code], [409, "RETRY_SCOPE_MISMATCH"]);
  const retry = { ...base(repo), retryOfAttemptId: root.attemptId };
  const retried = await json(await admit(retry));
  assert.equal(retried.status, 201);
  assert.deepEqual([retried.body.attemptNumber, retried.body.chainRootAttemptId], [2, root.attemptId]);
  assert.equal((await move(retry.attemptId, { expectedVersion: 1, state: "failed", reasonCode: "tests.failed" })).status, 200);
  const racers = await Promise.all([1, 2].map(() => admit({ ...base(repo), retryOfAttemptId: retry.attemptId }).then(json)));
  assert.deepEqual(racers.map(r => r.status).sort(), [201, 409]);
  assert.equal(racers.find(r => r.status === 201)?.body.attemptNumber, 3);

  // Verification needs a matching accepted managed receipt for a project worker.
  const worker = base(repo);
  assert.equal((await admit(worker)).status, 201);
  assert.equal((await managed(worker.attemptId)).status, 200);
  assert.equal((await move(worker.attemptId, { expectedVersion: 1, state: "verified", evidenceSha256: sha("e") })).status, 409);
  const verifiedKey = key();
  const verified = await json(await move(worker.attemptId, { expectedVersion: 1, state: "verified" }, verifiedKey));
  assert.deepEqual([verified.status, verified.body.state, verified.body.evidenceSha256], [200, "verified", sha("a")]);

  // A checkpoint handoff verifies with its own evidence digest.
  const handoff = { ...base(repo), role: "checkpoint-handoff" };
  assert.equal((await admit(handoff)).status, 201);
  assert.equal((await move(handoff.attemptId, { expectedVersion: 1, state: "verified" })).status, 409);
  const handoffKey = key();
  assert.equal((await move(handoff.attemptId, { expectedVersion: 1, state: "verified", evidenceSha256: sha("f") }, handoffKey)).status, 200);

  // Prerequisites must exist in the project and be verified.
  const route2 = route(project, task2);
  assert.equal((await admit({ ...base(repo), prerequisites: [{ taskId: task, attemptId: randomUUID() }] }, key(), route2)).status, 404);
  assert.equal((await admit({ ...base(repo), prerequisites: [{ taskId: siblingTask, attemptId: worker.attemptId }] }, key(), route2)).status, 404);
  const unverified = await json(await admit({ ...base(repo), prerequisites: [{ taskId: task, attemptId: retry.attemptId }] }, key(), route2));
  assert.deepEqual([unverified.status, unverified.body.code], [409, "PREREQUISITE_NOT_VERIFIED"]);
  const dependent = { ...base(repo), prerequisites: [{ taskId: task, attemptId: worker.attemptId }] };
  const dependentReceipt = await json(await admit(dependent, key(), route2));
  assert.equal(dependentReceipt.status, 201);
  assert.deepEqual(dependentReceipt.body.prerequisites, dependent.prerequisites);

  // Reads: pagination and per-attempt history.
  const page1 = await (await fetch(route() + "?limit=2", { headers: auth })).json();
  assert.equal(page1.items.length, 2);
  assert.ok(page1.nextCursor);
  const rest = await (await fetch(route() + "?limit=50&cursor=" + page1.nextCursor, { headers: auth })).json();
  const ids = [...page1.items, ...rest.items].map((a: { attemptId: string }) => a.attemptId);
  assert.equal(new Set(ids).size, 5);
  assert.equal(rest.nextCursor, null);
  assert.equal((await fetch(route() + "?limit=2&cursor=" + page1.nextCursor.slice(1), { headers: auth })).status, 400);
  const history = await (await fetch(`${route()}/${root.attemptId}`, { headers: auth })).json();
  assert.deepEqual(history.transitions.map((x: { state: string }) => x.state), ["cleanup-required", "cancelled"]);
  assert.equal((await fetch(`${route(sibling, task)}/${root.attemptId}`, { headers: auth })).status, 404);

  // Task context carries the recent attempts.
  const context = await (await fetch(`${origin}/framer/v1/projects/${project}/tasks/${task}/context`, { headers: auth })).json();
  assert.equal(context.recentAttempts.length, 5);
  assert.equal(context.omissions.attemptsTruncated, false);
  assert.deepEqual(context.recentAttempts[0], {
    attemptId: handoff.attemptId, role: "checkpoint-handoff", state: "verified", attemptNumber: 1,
    retryOfAttemptId: null, reasonCode: null, updatedAt: context.recentAttempts[0].updatedAt,
  });

  // Attempts are runtime facts: canonical tasks and freshness digests are unchanged.
  assert.deepEqual((await pool.query("SELECT id, status, version FROM tasks WHERE project_id=$1 ORDER BY id", [project])).rows, before.tasks);
  assert.equal(await readFullProjectRevision(owner, project), before.revision);
  assert.equal(await readReviewContextRevision(owner, project, task), before.review);

  // Exact replay: a server-derived worker digest may be omitted; a caller-supplied handoff digest may not.
  const workerReplay = await json(await move(worker.attemptId, { expectedVersion: 1, state: "verified" }, verifiedKey));
  assert.deepEqual(workerReplay, verified);
  assert.equal((await move(handoff.attemptId, { expectedVersion: 1, state: "verified" }, handoffKey)).status, 409);
  assert.equal((await move(handoff.attemptId, { expectedVersion: 1, state: "verified", evidenceSha256: sha("f") }, handoffKey)).status, 200);

  // A retry keeps its predecessor's workflow task, not only its workflow.
  const workflowId = randomUUID();
  const wf = { ...base(repo), workflowId, workflowTaskId: randomUUID() };
  assert.equal((await admit(wf, key(), route2)).status, 201);
  assert.equal((await move(wf.attemptId, { expectedVersion: 1, state: "failed" }, key(), route2)).status, 200);
  const wfMismatch = await json(await admit({ ...base(repo), workflowId, workflowTaskId: randomUUID(), retryOfAttemptId: wf.attemptId }, key(), route2));
  assert.deepEqual([wfMismatch.status, wfMismatch.body.code], [409, "RETRY_SCOPE_MISMATCH"]);

  // Fence races between two real sessions, released only after the API request is observed waiting on the row lock.
  const { Client } = await import("pg");
  const holder = new Client({ connectionString: process.env.DATABASE_URL });
  const observer = new Client({ connectionString: process.env.DATABASE_URL });
  await holder.connect();
  await observer.connect();
  t.after(async () => {
    await holder.end().catch(() => {});
    await observer.end().catch(() => {});
  });
  const holderPid = (await holder.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
  const waitForRowLockWaiter = async () => {
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline) {
      const { rowCount } = await observer.query(`SELECT 1 FROM pg_stat_activity
        WHERE wait_event_type = 'Lock' AND wait_event IN ('tuple', 'transactionid') AND $1 = ANY(pg_blocking_pids(pid))`, [holderPid]);
      if (rowCount) return;
      await new Promise(r => setTimeout(r, 15));
    }
    throw new Error("Timed out waiting for row lock contention.");
  };

  // Cancellation first: the waiting publication sees the committed cancel and writes nothing.
  const cancelFirst = base(repo);
  assert.equal((await admit(cancelFirst)).status, 201);
  await holder.query("BEGIN");
  await holder.query("UPDATE execution_attempts SET state='cancelled', version=version + 1 WHERE attempt_id=$1", [cancelFirst.attemptId]);
  const blockedPublication = managed(cancelFirst.attemptId);
  await waitForRowLockWaiter();
  await holder.query("COMMIT");
  const cancelFirstResult = await json(await blockedPublication);
  assert.deepEqual([cancelFirstResult.status, cancelFirstResult.body.code], [409, "ATTEMPT_NOT_RUNNING"]);
  assert.equal((await pool.query("SELECT 1 FROM task_run_evidence WHERE run_id=$1", [cancelFirst.attemptId])).rowCount, 0);

  // Publication first: the waiting verify transition sees the committed managed receipt.
  const publishFirst = base(repo);
  assert.equal((await admit(publishFirst)).status, 201);
  await holder.query("BEGIN");
  await holder.query("SELECT 1 FROM execution_attempts WHERE attempt_id=$1 FOR SHARE", [publishFirst.attemptId]);
  await holder.query(`INSERT INTO task_run_evidence (user_id, project_id, task_id, run_id, mode, outcome, checkpoint_revision,
      artifact_sha256, source_sha256, candidate_sha256, test_sha256)
    VALUES ($1,$2,$3,$4,'managed-local-verified','completed',$5,$6,$6,$6,$6)`,
  [owner, project, task, publishFirst.attemptId, checkpoint.revision, sha("7")]);
  const blockedVerify = move(publishFirst.attemptId, { expectedVersion: 1, state: "verified" });
  await waitForRowLockWaiter();
  await holder.query("COMMIT");
  const publishFirstResult = await json(await blockedVerify);
  assert.deepEqual([publishFirstResult.status, publishFirstResult.body.state, publishFirstResult.body.evidenceSha256],
    [200, "verified", sha("7")]);

  // A failed audit insert rolls the attempt back.
  const rolledBack = base(repo);
  await pool.query(`CREATE FUNCTION fixture_reject_attempt_audit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'fixture audit failure'; END $$;
    CREATE TRIGGER fixture_reject_attempt BEFORE INSERT ON activity_events
    FOR EACH ROW WHEN (NEW.event_type LIKE 'task.execution_attempt_%') EXECUTE FUNCTION fixture_reject_attempt_audit()`);
  try {
    assert.equal((await admit(rolledBack)).status, 503);
    assert.equal((await move(dependent.attemptId, { expectedVersion: 1, state: "failed" }, key(), route2)).status, 503);
  } finally {
    await pool.query("DROP TRIGGER fixture_reject_attempt ON activity_events; DROP FUNCTION fixture_reject_attempt_audit()");
  }
  assert.equal((await pool.query("SELECT 1 FROM execution_attempts WHERE attempt_id=$1", [rolledBack.attemptId])).rowCount, 0);
  assert.equal((await pool.query("SELECT state FROM execution_attempts WHERE attempt_id=$1", [dependent.attemptId])).rows[0].state, "running");

  // Deleting a task removes its attempts and the edges that point at them.
  await pool.query("DELETE FROM tasks WHERE id=$1", [task]);
  assert.equal((await pool.query("SELECT 1 FROM execution_attempts WHERE task_id=$1", [task])).rowCount, 0);
  assert.equal((await pool.query("SELECT 1 FROM execution_attempt_dependencies WHERE depends_on_task_id=$1", [task])).rowCount, 0);
  await pool.query("DELETE FROM users WHERE id=$1", [owner]);
  assert.equal((await pool.query("SELECT 1 FROM execution_attempts WHERE user_id=$1", [owner])).rowCount, 0);
  await pool.end();
});
