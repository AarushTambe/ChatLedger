import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { realpathSync, rmSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { parseRunEvidence } from "../services/api/src/task-run-evidence-format";

const checkpointRevision = "a".repeat(64);
const artifactSha256 = "b".repeat(64);
const reviewContextRevision = "9".repeat(64);
const input = { runId: randomUUID(), mode: "assisted-user-reported", outcome: "completed", checkpointRevision, artifactSha256 };
const managedLegacyInput = {
  ...input,
  runId: randomUUID(),
  mode: "managed-local-verified",
  sourceSha256: "d".repeat(64),
  candidateSha256: "e".repeat(64),
  testSha256: "f".repeat(64),
};
const managedInput = {
  ...managedLegacyInput,
  reviewContextRevision,
  reviewContextAlgorithm: "review-context:v2",
};

test("run evidence format admits only explicit bounded metadata for each provenance", () => {
  assert.deepEqual(parseRunEvidence(input), input);
  assert.equal(parseRunEvidence({ ...input, runId: input.runId.toUpperCase(), mode: "fixture" })?.runId, input.runId);
  assert.equal(parseRunEvidence({ ...input, mode: "managed" }), undefined);
  assert.equal(parseRunEvidence({ ...input, outcome: "running" }), undefined);
  assert.equal(parseRunEvidence({ ...input, artifactSha256: "raw payload" }), undefined);
  assert.equal(parseRunEvidence({ ...input, checkpointRevision: artifactSha256.toUpperCase() }), undefined);
  assert.equal(parseRunEvidence({ ...input, transcript: "unexpected" }), undefined);
  assert.deepEqual(parseRunEvidence(managedInput), managedInput);
  assert.deepEqual(parseRunEvidence(managedLegacyInput), {
    ...managedLegacyInput,
    reviewContextRevision: null,
    reviewContextAlgorithm: null,
  });
  for (const update of [
    { mode: "fixture" },
    { mode: "assisted-user-reported" },
    { outcome: "failed" },
    { outcome: "cancelled" },
    { sourceSha256: undefined },
    { candidateSha256: "unverified" },
    { testSha256: managedInput.testSha256.toUpperCase() },
    { reviewContextRevision: "bad" },
    { reviewContextAlgorithm: "review-context:v99" },
    { reviewContextRevision: undefined },
    { reviewContextAlgorithm: undefined },
    { stdout: "raw result" },
  ]) assert.equal(parseRunEvidence({ ...managedInput, ...update }), undefined);
});

test("task run evidence is scoped, bounded, idempotent and audited atomically", async t => {
  const data = process.env.CHATLEDGER_TEST_DATA_DIR;
  assert.ok(data && process.env.DATABASE_URL, "Provide an explicit disposable PostgreSQL fixture.");
  const tempRoot = realpathSync(process.env.CHATLEDGER_TEST_TEMP_ROOT ?? tmpdir());
  assert.match(path.relative(tempRoot, realpathSync(data)), /^chatledger-postgres-fixture-[0-9a-f]{32}[\\/]data$/);
  process.env.DOTENV_CONFIG_PATH = devNull;
  const { pool } = await import("../services/api/src/db");
  assert.equal(realpathSync((await pool.query("SHOW data_directory")).rows[0].data_directory), realpathSync(data));
  const token = randomBytes(32).toString("base64url");
  process.env.CHATLEDGER_LOCAL_TOKEN = token;
  process.env.CHATLEDGER_OWNER_EMAIL = "run-evidence@fixture.invalid";
  process.env.CHATLEDGER_OWNER_NAME = "Fixture";
  const { rows: users } = await pool.query("INSERT INTO users(email, display_name) VALUES ($1,'Owner'), ('run-evidence-foreign@fixture.invalid','Other') RETURNING id",
    [process.env.CHATLEDGER_OWNER_EMAIL]);
  const [owner, other] = users.map(row => row.id);
  const { rows: projects } = await pool.query("INSERT INTO projects(user_id,name) VALUES ($1,'Project'),($1,'Sibling'),($2,'Foreign') RETURNING id", [owner, other]);
  const [project, sibling, foreign] = projects.map(row => row.id);
  const { rows: tasks } = await pool.query("INSERT INTO tasks(user_id,project_id,title) VALUES ($1,$3,'Fixture task'),($1,$3,'Empty'),($1,$4,'Sibling task'),($2,$5,'Foreign task') RETURNING id",
    [owner, other, project, sibling, foreign]);
  const [task, empty, siblingTask, foreignTask] = tasks.map(row => row.id);
  const siblingRevision = "c".repeat(64);
  await pool.query(`INSERT INTO project_graph_checkpoints(user_id,project_id,revision,graph)
    VALUES ($1,$2,$4,'{}'), ($1,$3,$5,'{}')`, [owner, project, sibling, checkpointRevision, siblingRevision]);
  const { default: app } = await import("../services/api/src/server");
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = "http://127.0.0.1:" + address.port;
  const route = (p = project, id = task) => `${origin}/framer/v1/projects/${p}/tasks/${id}/run-evidence`;
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const get = (url = route()) => fetch(url, { headers });
  const post = (body: unknown, url = route()) => fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
  assert.equal((await fetch(route())).status, 401);
  assert.equal((await post({ ...input, mode: "managed" })).status, 400);
  assert.equal((await get(route() + "?limit=100")).status, 400);
  for (const url of [route(project, foreignTask), route(foreign, foreignTask), route(project, siblingTask), route(sibling, task)]) {
    assert.equal((await get(url)).status, 404);
    assert.equal((await post(input, url)).status, 404);
  }
  assert.equal((await post({ ...input, checkpointRevision: siblingRevision })).status, 404);
  assert.deepEqual(await (await get(route(project, empty))).json(), { evidence: [] });
  const requests = await Promise.all([post(input), post(input)]);
  assert.deepEqual(requests.map(response => response.status), [200, 200]);
  const [saved, replay] = await Promise.all(requests.map(response => response.json()));
  assert.deepEqual(saved, replay);
  assert.equal(saved.mode, "assisted-user-reported");
  assert.match(saved.createdAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal((await post({ ...input, outcome: "failed" })).status, 409);
  assert.deepEqual(await (await get()).json(), { evidence: [saved] });
  assert.equal((await pool.query("SELECT id FROM activity_events WHERE event_type='task.run_evidence_recorded' AND entity_id=$1", [input.runId])).rowCount, 1);

  for (const url of [route(project, foreignTask), route(foreign, foreignTask), route(project, siblingTask), route(sibling, task)]) {
    assert.equal((await post(managedInput, url)).status, 404);
  }
  const staleManaged = await post(managedInput);
  assert.equal(staleManaged.status, 409);
  assert.equal((await staleManaged.json()).code, "STALE_GRAPH_CHECKPOINT");

  // Missing reviewContextRevision on new managed submission fails closed (400 REVIEW_CONTEXT_REQUIRED).
  const missingRevRes = await post({ ...managedLegacyInput, checkpointRevision });
  assert.equal(missingRevRes.status, 400);
  assert.equal((await missingRevRes.json()).code, "REVIEW_CONTEXT_REQUIRED");

  // Unsupported/obsolete reviewContextAlgorithm fails closed (409 UNSUPPORTED_REVIEW_CONTEXT_ALGORITHM).
  const oldAlgRes = await post({ ...managedInput, reviewContextAlgorithm: "review-context:v1" });
  assert.equal(oldAlgRes.status, 409);
  assert.equal((await oldAlgRes.json()).code, "UNSUPPORTED_REVIEW_CONTEXT_ALGORITHM");

  const { readReviewContextRevision, REVIEW_CONTEXT_ALGORITHM } = await import("../services/api/src/project-graph");
  const checkpointResponse = await fetch(`${origin}/framer/v1/projects/${project}/checkpoints`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(checkpointResponse.status, 200);
  const { revision: liveCheckpointRevision } = await checkpointResponse.json();
  const liveReviewContextRevision = await readReviewContextRevision(owner, project, task, undefined, liveCheckpointRevision);
  assert.ok(liveReviewContextRevision);
  const liveManagedInput = {
    ...managedInput,
    checkpointRevision: liveCheckpointRevision,
    reviewContextRevision: liveReviewContextRevision,
    reviewContextAlgorithm: REVIEW_CONTEXT_ALGORITHM,
  };

  // Current checkpointRevision + stale reviewContextRevision -> 409 STALE_REVIEW_CONTEXT.
  const staleReviewRes = await post({ ...liveManagedInput, reviewContextRevision: "1".repeat(64) });
  assert.equal(staleReviewRes.status, 409);
  assert.equal((await staleReviewRes.json()).code, "STALE_REVIEW_CONTEXT");

  assert.equal((await post({ ...liveManagedInput, checkpointRevision: siblingRevision })).status, 404);
  assert.equal((await post({ ...input, mode: "managed-local-verified" })).status, 400);
  const managedResponses = await Promise.all([post(liveManagedInput), post(liveManagedInput)]);
  assert.deepEqual(managedResponses.map(response => response.status), [200, 200]);
  const [managed, managedReplay] = await Promise.all(managedResponses.map(response => response.json()));
  assert.deepEqual(managed, { ...liveManagedInput, createdAt: managed.createdAt });
  assert.deepEqual(managedReplay, managed);
  assert.equal((await post({ ...liveManagedInput, testSha256: artifactSha256 })).status, 409);
  assert.equal((await post({ ...liveManagedInput, reviewContextRevision: "2".repeat(64) })).status, 409);
  assert.equal((await post({ ...input, runId: liveManagedInput.runId })).status, 409);
  assert.deepEqual((await (await get()).json()).evidence.find((row: { runId: string }) => row.runId === managed.runId), managed);
  assert.deepEqual((await pool.query(`
    SELECT payload FROM activity_events WHERE event_type='task.run_evidence_recorded' AND entity_id=$1
  `, [liveManagedInput.runId])).rows, [{ payload: {
    mode: liveManagedInput.mode, outcome: liveManagedInput.outcome, checkpoint_revision: liveCheckpointRevision,
    artifact_sha256: artifactSha256, source_sha256: liveManagedInput.sourceSha256,
    candidate_sha256: liveManagedInput.candidateSha256, test_sha256: liveManagedInput.testSha256,
    review_context_revision: liveReviewContextRevision, review_context_algorithm: REVIEW_CONTEXT_ALGORITHM,
  } }]);

  // Historical pre-010 receipt (review_context_revision IS NULL) replays cleanly with 8-field payload even after mutations.
  const legacyPre010RunId = randomUUID();
  await pool.query(`
    INSERT INTO task_run_evidence (user_id, project_id, task_id, run_id, mode, outcome, checkpoint_revision, artifact_sha256, source_sha256, candidate_sha256, test_sha256)
    VALUES ($1, $2, $3, $4, 'managed-local-verified', 'completed', $5, $6, $7, $8, $9)
  `, [owner, project, task, legacyPre010RunId, checkpointRevision, artifactSha256,
    managedLegacyInput.sourceSha256, managedLegacyInput.candidateSha256, managedLegacyInput.testSha256]);
  const legacyReplayRes = await post({ ...managedLegacyInput, runId: legacyPre010RunId });
  assert.equal(legacyReplayRes.status, 200);
  const legacyReplayBody = await legacyReplayRes.json();
  assert.equal("reviewContextRevision" in legacyReplayBody, false);
  // Adding a new reviewContextRevision on replay of a legacy null-revision receipt conflicts (409).
  assert.equal((await post({ ...liveManagedInput, runId: legacyPre010RunId, checkpointRevision })).status, 409);
  await assert.rejects(pool.query(`
    INSERT INTO task_run_evidence (user_id, project_id, task_id, run_id, mode, outcome, checkpoint_revision, artifact_sha256)
    VALUES ($1,$2,$3,gen_random_uuid(),'managed-local-verified','completed',$4,$5)
  `, [owner, project, task, checkpointRevision, artifactSha256]), { code: "23514" });

  const rollback = randomUUID();
  await pool.query(`CREATE FUNCTION fixture_reject_run_evidence_audit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'fixture audit failure'; END $$;
    CREATE TRIGGER fixture_reject_run_evidence BEFORE INSERT ON activity_events
    FOR EACH ROW WHEN (NEW.event_type = 'task.run_evidence_recorded') EXECUTE FUNCTION fixture_reject_run_evidence_audit()`);
  try {
    assert.equal((await post({ ...input, runId: rollback })).status, 503);
    assert.equal((await pool.query("SELECT run_id FROM task_run_evidence WHERE run_id=$1", [rollback])).rowCount, 0);
    assert.equal((await post({ ...liveManagedInput, runId: rollback })).status, 503);
    assert.equal((await pool.query("SELECT run_id FROM task_run_evidence WHERE run_id=$1", [rollback])).rowCount, 0);
  } finally {
    await pool.query("DROP TRIGGER fixture_reject_run_evidence ON activity_events; DROP FUNCTION fixture_reject_run_evidence_audit()");
  }

  const managedPilot = process.env.FRAMER_MANAGED_PILOT_SCRIPT;
  if (managedPilot) {
    const managedRoot = process.env.FRAMER_MANAGED_REPO_ROOT;
    assert.ok(path.isAbsolute(managedPilot) && managedRoot && path.isAbsolute(managedRoot),
      "Provide absolute paths for the managed pilot script and Framer checkout.");
    const { rows: [pilotTask, nextTask] } = await pool.query(`
      INSERT INTO tasks(user_id,project_id,title) VALUES
      ($1,$2,'Reject duplicate provider platform hints'),
      ($1,$2,'Review provider inventory hint provenance') RETURNING id
    `, [owner, project]);
    const childEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(SystemRoot|SystemDrive|WINDIR|ComSpec|Path|PATHEXT|TEMP|TMP|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|ProgramData|FRAMER_(?:MANAGED|OLLAMA|PROBE)_[A-Z0-9_]+)$/i.test(key)));
    const child = spawn(process.execPath, [realpathSync(managedPilot)], {
      cwd: realpathSync(managedRoot), windowsHide: true, timeout: 360_000,
      env: { ...childEnv, CHATLEDGER_ORIGIN: origin, CHATLEDGER_LOCAL_TOKEN: token,
        FRAMER_MANAGED_FIXTURE: "1", FRAMER_MANAGED_PROJECT_ID: project,
        FRAMER_MANAGED_TASK_ID: pilotTask.id, FRAMER_MANAGED_NEXT_TASK_ID: nextTask.id },
      stdio: ["ignore", "inherit", "inherit"],
    });
    assert.equal((await once(child, "close"))[0], 0);
    const nextTaskContext = await get(route(project, pilotTask.id));
    assert.equal(nextTaskContext.status, 200);
    const { evidence } = await nextTaskContext.json();
    assert.equal(evidence.length, 1);
    assert.equal(evidence[0].mode, "managed-local-verified");
    assert.equal(evidence[0].outcome, "completed");
    const { createdAt: _createdAt, ...persisted } = evidence[0];
    assert.deepEqual(parseRunEvidence(persisted), persisted);
    assert.deepEqual((await pool.query("SELECT status,version FROM tasks WHERE id=$1", [pilotTask.id])).rows,
      [{ status: "Open", version: 1 }]);
  }

  const cli = process.env.FRAMER_TEST_CLI;
  if (cli) {
    const plan = JSON.stringify({ schemaVersion: 1, tasks: [{ id: "fixture", dependsOn: [], outcome: "pass", handoff: { task: { rawTask: "Fixture" } } }] });
    async function run(...args: string[]) {
      const child = spawn(process.execPath, [cli!, "worker-fixture", ...args], {
        cwd: process.env.FRAMER_TEST_CWD,
        env: { ...process.env, CHATLEDGER_ORIGIN: origin }, timeout: 15000,
      });
      let output = "";
      child.stdout.setEncoding("utf8").on("data", chunk => { output += chunk; });
      child.stdin.end(plan);
      assert.equal((await once(child, "close"))[0], 0);
      return JSON.parse(output.trim().split("\n").at(-1)!);
    }
    const { workspace } = await run("create");
    t.after(() => {
      const resolved = realpathSync(workspace);
      if (path.dirname(resolved) === realpathSync(tmpdir()) && path.basename(resolved).startsWith("framer-fixture-worker-")) {
        rmSync(resolved, { recursive: true });
      }
    });
    assert.equal((await run("run", workspace)).status, "completed");
    const runId = randomUUID();
    const args = ["publish-evidence", workspace, "--project-id", project, "--task-id", task,
      "--run-id", runId, "--checkpoint-revision", checkpointRevision];
    const published = await run(...args);
    assert.deepEqual(await run(...args), published);
    const { evidence } = await (await get()).json();
    assert.ok(evidence.some((row: { runId: string; mode: string }) => row.runId === runId && row.mode === "fixture"));
  }

  if (process.env.CHATLEDGER_TEST_PLAYWRIGHT) {
    const { chromium } = require(process.env.CHATLEDGER_TEST_PLAYWRIGHT);
    const browser = await chromium.launch({ executablePath: process.env.CHATLEDGER_TEST_BROWSER, chromiumSandbox: true });
    try {
      const page = await browser.newPage();
      await page.goto(origin + "/framer/graph");
      await page.locator("#project").fill(project);
      await page.locator("#evidence-task").fill(task);
      await page.locator("#token").fill(token);
      await page.getByRole("button", { name: "Load project" }).click();
      await page.locator("#run-evidence-list").getByText(`Assisted user report · completed · ${input.runId}`, { exact: false }).waitFor();
      await page.locator("#run-evidence-list").getByText(`Verified Framer-managed run · completed · ${managedInput.runId}`, { exact: false }).waitFor();
      await page.locator("#evidence-task").fill(foreignTask);
      await page.locator("#token").fill(token);
      await page.getByRole("button", { name: "Load project" }).click();
      await page.getByText("Task evidence unavailable.", { exact: true }).waitFor();
      assert.equal(await page.locator("#run-evidence-list li").count(), 0);
    } finally { await browser.close(); }
  }
  // Verify the collection cap with stable ordering and no effect on canonical task state.
  await pool.query(`INSERT INTO task_run_evidence(user_id,project_id,task_id,run_id,mode,outcome,checkpoint_revision,artifact_sha256,created_at)
    SELECT $1,$2,$3,gen_random_uuid(),'fixture','completed',$4,$5,now()+ i * interval '1 second' FROM generate_series(1,22) i`,
    [owner, project, task, checkpointRevision, artifactSha256]);
  const bounded = await (await get()).json();
  assert.equal(bounded.evidence.length, 20);
  assert.ok(bounded.evidence[0].createdAt > bounded.evidence[19].createdAt);
  assert.deepEqual((await pool.query("SELECT status,version FROM tasks WHERE id=$1", [task])).rows, [{ status: "Open", version: 1 }]);
});

test("atomic managed evidence publication serializes with graph mutations across distinct connections", { timeout: 30_000 }, async (t) => {
  const { Client } = await import("pg");
  const { pool } = await import("../services/api/src/db");
  const { createProject } = await import("../services/api/src/projects-repository");
  const { createNode, getProjectRootNode, updateNode, moveNode, archiveNode } = await import("../services/api/src/nodes-repository");
  const { createTask, addTaskDependency, linkTaskToNode } = await import("../services/api/src/tasks-repository");
  const { updateScopedTaskStatus } = await import("../services/api/src/scoped-task-status");
  const { lockProjectGraph } = await import("../services/api/src/project-graph");
  t.after(() => pool.end());

  const token = randomBytes(32).toString("base64url");
  process.env.CHATLEDGER_LOCAL_TOKEN = token;
  process.env.CHATLEDGER_OWNER_EMAIL = "concurrency-" + randomBytes(8).toString("hex") + "@fixture.invalid";
  process.env.CHATLEDGER_OWNER_NAME = "Concurrency Fixture";

  const { rows: [ownerRow] } = await pool.query<{ id: string }>(
    "INSERT INTO users(email, display_name) VALUES ($1, $2) RETURNING id",
    [process.env.CHATLEDGER_OWNER_EMAIL, process.env.CHATLEDGER_OWNER_NAME],
  );
  const ownerId = ownerRow.id;
  const project = await createProject(ownerId, "Concurrency Project");
  const sibling = await createProject(ownerId, "Independent Sibling");
  const rootNode = await getProjectRootNode(ownerId, project.id);
  assert.ok(rootNode);
  const taskA = await createTask(ownerId, "Task A", project.id);
  const taskB = await createTask(ownerId, "Task B", project.id);

  const { default: app } = await import("../services/api/src/server");
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = "http://127.0.0.1:" + address.port;
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

  async function checkpoint(projectId = project.id): Promise<string> {
    const res = await fetch(`${origin}/framer/v1/projects/${projectId}/checkpoints`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(res.status, 200);
    return (await res.json()).revision;
  }

  const { readReviewContextRevision, REVIEW_CONTEXT_ALGORITHM } = await import("../services/api/src/project-graph");

  async function publishManaged(runId: string, rev: string, taskId = taskA.id, projectId = project.id, explicitReviewRev?: string) {
    const reviewRev = explicitReviewRev ?? (await readReviewContextRevision(ownerId, projectId, taskId)) ?? "0".repeat(64);
    return fetch(`${origin}/framer/v1/projects/${projectId}/tasks/${taskId}/run-evidence`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        runId,
        mode: "managed-local-verified",
        outcome: "completed",
        checkpointRevision: rev,
        artifactSha256,
        sourceSha256: "d".repeat(64),
        candidateSha256: "e".repeat(64),
        testSha256: "f".repeat(64),
        reviewContextRevision: reviewRev,
        reviewContextAlgorithm: REVIEW_CONTEXT_ALGORITHM,
      }),
    });
  }

  const writer = new Client({ connectionString: process.env.DATABASE_URL });
  const observer = new Client({ connectionString: process.env.DATABASE_URL });
  await writer.connect();
  await observer.connect();
  t.after(async () => {
    await writer.end().catch(() => {});
    await observer.end().catch(() => {});
  });

  const writerPid = (await writer.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
  const observerPid = (await observer.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
  assert.notEqual(writerPid, observerPid);

  async function waitForAdvisoryWaiter(holderPid: number) {
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline) {
      const { rows } = await observer.query<{ pid: number }>(
        `SELECT pid FROM pg_stat_activity
         WHERE pid <> $1 AND wait_event_type = 'Lock' AND wait_event = 'advisory'
           AND $1 = ANY(pg_blocking_pids(pid))`,
        [holderPid],
      );
      if (rows.length > 0) return rows[0].pid;
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error("Timed out waiting for advisory lock contention.");
  }

  // 1. Writer-first: writer acquires project_graph lock & mutates task, publisher waits and gets 409 STALE_GRAPH_CHECKPOINT.
  const rev1 = await checkpoint();
  const writerFirstRunId = randomUUID();
  await writer.query("BEGIN");
  await lockProjectGraph(writer, project.id);
  await writer.query("UPDATE tasks SET status = 'In Progress', version = version + 1, updated_at = NOW() WHERE id = $1", [taskA.id]);
  const pubPromise = publishManaged(writerFirstRunId, rev1);
  const blockedPubPid = await waitForAdvisoryWaiter(writerPid);
  assert.notEqual(blockedPubPid, writerPid);
  await writer.query("COMMIT");
  const writerFirstRes = await pubPromise;
  assert.equal(writerFirstRes.status, 409);
  assert.equal((await writerFirstRes.json()).code, "STALE_GRAPH_CHECKPOINT");
  assert.equal((await observer.query("SELECT 1 FROM task_run_evidence WHERE run_id = $1", [writerFirstRunId])).rowCount, 0);
  assert.equal((await observer.query("SELECT 1 FROM activity_events WHERE entity_id = $1", [writerFirstRunId])).rowCount, 0);

  // 2. Publisher-first: publisher holds project_graph lock, writer waits, publisher commits, writer advances graph, exact replay succeeds.
  const rev2 = await checkpoint();
  const pubReviewRev2 = await readReviewContextRevision(ownerId, project.id, taskA.id);
  assert.ok(pubReviewRev2);
  const pubFirstRunId = randomUUID();
  await observer.query("SELECT pg_advisory_lock(hashtext('test-pub-barrier'))");
  await pool.query(`
    CREATE FUNCTION fixture_pause_evidence_insert() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      PERFORM pg_advisory_lock(hashtext('test-pub-barrier'));
      PERFORM pg_advisory_unlock(hashtext('test-pub-barrier'));
      RETURN NEW;
    END $$;
    CREATE TRIGGER fixture_pause_evidence BEFORE INSERT ON task_run_evidence
    FOR EACH ROW EXECUTE FUNCTION fixture_pause_evidence_insert()
  `);
  try {
    const pubFirstPromise = publishManaged(pubFirstRunId, rev2, taskA.id, project.id, pubReviewRev2);
    // Wait until publisher is blocked on test-pub-barrier (meaning it already holds chatledger:project_graph lock).
    const pubPid = await waitForAdvisoryWaiter(observerPid);
    await writer.query("BEGIN");
    const writerLockPromise = lockProjectGraph(writer, project.id);
    const blockedWriterPid = await waitForAdvisoryWaiter(pubPid);
    assert.equal(blockedWriterPid, writerPid);

    await observer.query("SELECT pg_advisory_unlock(hashtext('test-pub-barrier'))");
    const pubFirstRes = await pubFirstPromise;
    assert.equal(pubFirstRes.status, 200);
    const pubFirstReceipt = await pubFirstRes.json();

    await writerLockPromise;
    await writer.query("UPDATE tasks SET status = 'Blocked', version = version + 1, updated_at = NOW() WHERE id = $1", [taskA.id]);
    await writer.query("COMMIT");

    // Exact replay after graph mutated still returns 200 with original receipt and no duplicate audit.
    const replayRes = await publishManaged(pubFirstRunId, rev2, taskA.id, project.id, pubReviewRev2);
    assert.equal(replayRes.status, 200);
    assert.deepEqual(await replayRes.json(), pubFirstReceipt);
    assert.equal((await observer.query("SELECT 1 FROM activity_events WHERE entity_id = $1", [pubFirstRunId])).rowCount, 1);
  } finally {
    await observer.query("SELECT pg_advisory_unlock_all()");
    await pool.query("DROP TRIGGER IF EXISTS fixture_pause_evidence ON task_run_evidence; DROP FUNCTION IF EXISTS fixture_pause_evidence_insert()");
  }

  // 3. Writer rollback: publisher waits on writer, writer rolls back, publisher succeeds on original checkpoint.
  const rev3 = await checkpoint();
  const rollbackWriterRunId = randomUUID();
  await writer.query("BEGIN");
  await lockProjectGraph(writer, project.id);
  await writer.query("UPDATE tasks SET status = 'Open', version = version + 1, updated_at = NOW() WHERE id = $1", [taskA.id]);
  const rollbackPubPromise = publishManaged(rollbackWriterRunId, rev3);
  await waitForAdvisoryWaiter(writerPid);
  await writer.query("ROLLBACK");
  assert.equal((await rollbackPubPromise).status, 200);

  // 4. Independent sibling project lock does NOT block publication on project.
  await writer.query("BEGIN");
  await lockProjectGraph(writer, sibling.id);
  const isolatedRunId = randomUUID();
  const isolatedRes = await publishManaged(isolatedRunId, rev3);
  assert.equal(isolatedRes.status, 200);
  await writer.query("ROLLBACK");

  // 5. Lock timeout (55P03) returns 503 and rolls back cleanly, then retry succeeds.
  const timeoutRunId = randomUUID();
  await writer.query("BEGIN");
  await lockProjectGraph(writer, project.id);
  const timeoutRes = await publishManaged(timeoutRunId, rev3);
  assert.equal(timeoutRes.status, 503);
  await writer.query("ROLLBACK");
  assert.equal((await observer.query("SELECT 1 FROM task_run_evidence WHERE run_id = $1", [timeoutRunId])).rowCount, 0);
  assert.equal((await publishManaged(timeoutRunId, rev3)).status, 200);

  // 6. Representative mutation families invalidate checkpoint, while excluded writes do not.
  const excludedRev = await checkpoint();
  const excludedReviewRev = await readReviewContextRevision(ownerId, project.id, taskA.id);
  assert.ok(excludedReviewRev);
  await linkTaskToNode(ownerId, taskA.id, rootNode.id, "target");
  // Linking a logical node leaves full-v2 checkpointRevision unchanged, but MUST invalidate review-context:v2 with 409 STALE_REVIEW_CONTEXT!
  const postLinkStaleReview = await publishManaged(randomUUID(), excludedRev, taskA.id, project.id, excludedReviewRev);
  assert.equal(postLinkStaleReview.status, 409);
  assert.equal((await postLinkStaleReview.json()).code, "STALE_REVIEW_CONTEXT");
  assert.equal((await publishManaged(randomUUID(), excludedRev)).status, 200);

  const node = await createNode({ userId: ownerId, projectId: project.id, parentId: rootNode.id, nodeType: "file", name: "spec.md" });
  assert.equal((await publishManaged(randomUUID(), excludedRev)).status, 409);

  const rNodeCreate = await checkpoint();
  await updateNode({ userId: ownerId, nodeId: node.id, expectedVersion: node.version, name: "spec-v2.md" });
  assert.equal((await publishManaged(randomUUID(), rNodeCreate)).status, 409);

  const folder = await createNode({ userId: ownerId, projectId: project.id, parentId: rootNode.id, nodeType: "folder", name: "docs" });
  const rNodeMove = await checkpoint();
  await moveNode({ userId: ownerId, nodeId: node.id, expectedVersion: node.version + 1, newParentId: folder.id });
  assert.equal((await publishManaged(randomUUID(), rNodeMove)).status, 409);

  const rNodeArchive = await checkpoint();
  await archiveNode(ownerId, node.id, node.version + 2);
  assert.equal((await publishManaged(randomUUID(), rNodeArchive)).status, 409);

  const rDep = await checkpoint();
  await addTaskDependency(ownerId, taskA.id, taskB.id);
  assert.equal((await publishManaged(randomUUID(), rDep)).status, 409);

  const rStatus = await checkpoint();
  await updateScopedTaskStatus(ownerId, project.id, taskB.id, 1, "Open", "idem-concurrency-status-1");
  assert.equal((await publishManaged(randomUUID(), rStatus)).status, 409);

  // Verify canonical taskA status/version was untouched by any evidence publications.
  assert.deepEqual((await observer.query("SELECT status, version FROM tasks WHERE id = $1", [taskA.id])).rows, [
    { status: "Blocked", version: 3 },
  ]);

  // 6b. Run ID uniqueness is scoped to (user, project, task, runId); cross-project/owner replay returns 404 without leaking receipt.
  assert.equal((await publishManaged(pubFirstRunId, rev2, taskB.id, project.id)).status, 409);
  assert.equal((await publishManaged(pubFirstRunId, rev2, taskA.id, sibling.id)).status, 404);

  // 6c. Concurrent createTask & createGraphCheckpoint serialize with managed publication.
  const revBeforeTask = await checkpoint();
  const taskRaceRunId = randomUUID();
  await writer.query("BEGIN");
  await lockProjectGraph(writer, project.id);
  const taskRacePub = publishManaged(taskRaceRunId, revBeforeTask);
  await waitForAdvisoryWaiter(writerPid);
  await writer.query(
    "INSERT INTO tasks(user_id, project_id, title) VALUES ($1, $2, 'Concurrent Task')",
    [ownerId, project.id],
  );
  await writer.query("COMMIT");
  const taskRaceRes = await taskRacePub;
  assert.equal(taskRaceRes.status, 409);
  assert.equal((await taskRaceRes.json()).code, "STALE_GRAPH_CHECKPOINT");

  // 7. ADR-012 Option A: large/partial project (>80 nodes, >40 tasks, >160 deps) supports full deterministic freshness.
  const partialProject = await createProject(ownerId, "Large Project");
  const partialRoot = await getProjectRootNode(ownerId, partialProject.id);
  assert.ok(partialRoot);
  for (let i = 0; i < 85; i++) {
    await pool.query(
      "INSERT INTO project_nodes(user_id, project_id, parent_id, node_type, name, relative_path) VALUES ($1, $2, $3, 'file', $4, $5)",
      [ownerId, partialProject.id, partialRoot.id, `file-${i}.ts`, `src/file-${i}.ts`],
    );
  }
  const insertedTasks: string[] = [];
  for (let i = 0; i < 45; i++) {
    const { rows: [tRow] } = await pool.query<{ id: string }>(
      "INSERT INTO tasks(user_id, project_id, title, updated_at) VALUES ($1, $2, $3, now() + $4 * interval '1 second') RETURNING id",
      [ownerId, partialProject.id, `Task ${i}`, i],
    );
    insertedTasks.push(tRow.id);
  }
  for (let i = 1; i < 45; i++) {
    for (let j = 0; j < Math.min(4, i); j++) {
      await pool.query(
        "INSERT INTO task_dependencies(task_id, depends_on_task_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
        [insertedTasks[i], insertedTasks[j]],
      );
    }
  }
  const oldestPartialTaskId = insertedTasks[0];
  const graphRes = await fetch(`${origin}/framer/v1/projects/${partialProject.id}/graph`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(graphRes.status, 200);
  const graphBody = await graphRes.json();
  assert.equal(graphBody.partial, true);
  assert.equal(graphBody.revisionAlgorithm, "full-v2");

  const startDigest = performance.now();
  const partialRev = await checkpoint(partialProject.id);
  t.diagnostic(`Large project (86 nodes, 45 tasks, >160 deps) checkpoint took ${(performance.now() - startDigest).toFixed(1)}ms`);

  // Hidden/out-of-limit task publishes cleanly against authoritative full-v2 + review-context:v2.
  const hiddenRunId = randomUUID();
  const hiddenReviewRev = (await readReviewContextRevision(ownerId, partialProject.id, oldestPartialTaskId))!;
  const partialRes = await publishManaged(hiddenRunId, partialRev, oldestPartialTaskId, partialProject.id, hiddenReviewRev);
  assert.equal(partialRes.status, 200);

  // Mutating the hidden/out-of-limit task invalidates the full-v2 checkpoint.
  await updateScopedTaskStatus(ownerId, partialProject.id, oldestPartialTaskId, 1, "In Progress", "idem-hidden-task-mut");
  const staleHiddenRes = await publishManaged(randomUUID(), partialRev, insertedTasks[44], partialProject.id);
  assert.equal(staleHiddenRes.status, 409);
  assert.equal((await staleHiddenRes.json()).code, "STALE_GRAPH_CHECKPOINT");

  // Exact replay of hiddenRunId still succeeds after hidden mutation.
  assert.equal((await publishManaged(hiddenRunId, partialRev, oldestPartialTaskId, partialProject.id, hiddenReviewRev)).status, 200);

  // 8. CL-FIX-002: semantic review-context:v2 revision & atomic 2-connection enforcement on POST /run-evidence.
  const { createDecision } = await import("../services/api/src/decisions-repository");

  const startRevCtx = performance.now();
  const largeRevCtx = await readReviewContextRevision(ownerId, partialProject.id, oldestPartialTaskId);
  assert.match(largeRevCtx ?? "", /^[a-f0-9]{64}$/);
  t.diagnostic(`Large project review-context revision took ${(performance.now() - startRevCtx).toFixed(1)}ms`);

  const ctxCheckRes = await fetch(`${origin}/framer/v1/projects/${partialProject.id}/tasks/${oldestPartialTaskId}/context`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(ctxCheckRes.status, 200);
  const ctxCheckJson = await ctxCheckRes.json();
  assert.equal(ctxCheckJson.graph.revision, (await checkpoint(partialProject.id)));
  assert.equal(ctxCheckJson.graph.reviewContextRevision, largeRevCtx);

  const rCtx0 = await readReviewContextRevision(ownerId, project.id, taskA.id);
  assert.match(rCtx0 ?? "", /^[a-f0-9]{64}$/);

  // Volatile activity milestone and fixture evidence must NOT change reviewContextRevision.
  const msRes = await fetch(`${origin}/framer/v1/projects/${project.id}/tasks/${taskA.id}/milestones`, {
    method: "POST",
    headers: { ...headers, "Idempotency-Key": "volatile-ms-check-0001" },
    body: JSON.stringify({ milestone: "heartbeat", summary: "volatile check" }),
  });
  assert.equal(msRes.status, 201);
  assert.equal(await readReviewContextRevision(ownerId, project.id, taskA.id), rCtx0);

  const curFull = await checkpoint();
  const fixRes = await fetch(`${origin}/framer/v1/projects/${project.id}/tasks/${taskA.id}/run-evidence`, {
    method: "POST",
    headers,
    body: JSON.stringify({ runId: randomUUID(), mode: "fixture", outcome: "completed", checkpointRevision: curFull, artifactSha256 }),
  });
  assert.equal(fixRes.status, 200);
  assert.equal(await readReviewContextRevision(ownerId, project.id, taskA.id), rCtx0);

  // Sibling-task decision must NOT invalidate taskA's reviewContextRevision.
  await createDecision(ownerId, project.id, { title: "TaskB-only decision", taskId: taskB.id });
  assert.equal(await readReviewContextRevision(ownerId, project.id, taskA.id), rCtx0);

  // Project-wide decision MUST participate in lockProjectGraph and invalidate reviewContextRevision atomically against concurrent publishManaged -> 409 STALE_REVIEW_CONTEXT.
  const revBeforeDec = await checkpoint();
  const raceReviewRunId = randomUUID();
  await writer.query("BEGIN");
  await lockProjectGraph(writer, project.id);
  const decPromise = fetch(`${origin}/framer/v1/projects/${project.id}/decisions`, {
    method: "POST",
    headers: { ...headers, "Idempotency-Key": "race-decision-lock-0001" },
    body: JSON.stringify({ title: "Project-wide constraint", rationale: "Must serialize" }),
  });
  const blockedDecPid = await waitForAdvisoryWaiter(writerPid);
  assert.notEqual(blockedDecPid, writerPid);
  await writer.query("COMMIT");
  assert.equal((await decPromise).status, 201);
  const staleAfterDecRes = await publishManaged(raceReviewRunId, revBeforeDec, taskA.id, project.id, rCtx0!);
  assert.equal(staleAfterDecRes.status, 409);
  assert.equal((await staleAfterDecRes.json()).code, "STALE_REVIEW_CONTEXT");
  assert.equal((await observer.query("SELECT 1 FROM task_run_evidence WHERE run_id = $1", [raceReviewRunId])).rowCount, 0);
  const rCtx1 = await readReviewContextRevision(ownerId, project.id, taskA.id);
  assert.notEqual(rCtx1, rCtx0);

  // Task acceptance_criteria update and logical node link MUST invalidate reviewContextRevision.
  await pool.query("UPDATE tasks SET acceptance_criteria = 'Updated strict AC' WHERE id = $1", [taskA.id]);
  const rCtx2 = await readReviewContextRevision(ownerId, project.id, taskA.id);
  assert.notEqual(rCtx2, rCtx1);

  const revNode = await createNode({ userId: ownerId, projectId: project.id, parentId: rootNode.id, nodeType: "file", name: "review-target.ts" });
  const rCtx3 = await readReviewContextRevision(ownerId, project.id, taskA.id);
  assert.notEqual(rCtx3, rCtx2);
  await linkTaskToNode(ownerId, taskA.id, revNode.id, "target");
  const rCtx4 = await readReviewContextRevision(ownerId, project.id, taskA.id);
  assert.notEqual(rCtx4, rCtx3);

  // 9. Supported deletion cascade cleans checkpoints and evidence cleanly.
  const cascadeProject = await createProject(ownerId, "Cascade Project");
  const cascadeTask = await createTask(ownerId, "Cascade Task", cascadeProject.id);
  const cascadeRev = await checkpoint(cascadeProject.id);
  const cascadeRunId = randomUUID();
  assert.equal((await publishManaged(cascadeRunId, cascadeRev, cascadeTask.id, cascadeProject.id)).status, 200);
  await pool.query("DELETE FROM tasks WHERE id = $1 AND user_id = $2", [cascadeTask.id, ownerId]);
  await pool.query("DELETE FROM projects WHERE id = $1 AND user_id = $2", [cascadeProject.id, ownerId]);
  assert.equal((await observer.query("SELECT 1 FROM task_run_evidence WHERE run_id = $1", [cascadeRunId])).rowCount, 0);
  assert.equal((await observer.query("SELECT 1 FROM project_graph_checkpoints WHERE project_id = $1", [cascadeProject.id])).rowCount, 0);
});
