import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { realpathSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

test("DEC04 task-scoped resumption context and repository reconciliation are scoped, bounded, read-only and reconstruct continuity", async (t) => {
  const data = process.env.CHATLEDGER_TEST_DATA_DIR;
  assert.ok(data && process.env.DATABASE_URL, "Provide an explicit disposable PostgreSQL fixture.");
  const tempRoot = realpathSync(process.env.CHATLEDGER_TEST_TEMP_ROOT ?? tmpdir());
  assert.match(path.relative(tempRoot, realpathSync(data)), /^chatledger-postgres-fixture-[0-9a-f]{32}[\\/]data$/);
  process.env.DOTENV_CONFIG_PATH = devNull;
  const { pool } = await import("../services/api/src/db");
  t.after(() => pool.end());

  const token = randomBytes(32).toString("base64url");
  process.env.CHATLEDGER_LOCAL_TOKEN = token;
  process.env.CHATLEDGER_OWNER_EMAIL = "dec04-" + randomBytes(8).toString("hex") + "@fixture.invalid";
  process.env.CHATLEDGER_OWNER_NAME = "DEC04 Fixture";

  const { default: app } = await import("../services/api/src/server");
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = "http://127.0.0.1:" + address.port;
  const headers = { Authorization: `Bearer ${token}` };

  // Missing owner must return 404 without creating owner.
  const fakeId = randomUUID();
  assert.equal((await fetch(`${origin}/framer/v1/projects/${fakeId}/tasks/${fakeId}/context`, { headers })).status, 404);
  assert.equal((await pool.query("SELECT 1 FROM users WHERE email = $1", [process.env.CHATLEDGER_OWNER_EMAIL])).rowCount, 0);

  const { rows: [owner, other] } = await pool.query<{ id: string }>(
    "INSERT INTO users(email, display_name) VALUES ($1, 'Owner'), ('dec04-foreign@fixture.invalid', 'Other') RETURNING id",
    [process.env.CHATLEDGER_OWNER_EMAIL],
  );

  const { createProject } = await import("../services/api/src/projects-repository");
  const { createNode, getProjectRootNode } = await import("../services/api/src/nodes-repository");
  const { createTask, addTaskDependency, linkTaskToNode } = await import("../services/api/src/tasks-repository");

  const project = await createProject(owner.id, "DEC04 Project");
  const sibling = await createProject(owner.id, "DEC04 Sibling");
  const foreign = await createProject(other.id, "Foreign Project");
  const root = await getProjectRootNode(owner.id, project.id);
  assert.ok(root);

  const prereq = await createTask(owner.id, "Prerequisite Task", project.id, "Setup DB", "high");
  const parent = await createTask(owner.id, "Parent Epic", project.id);
  const longUnicode = "🚀".repeat(2500) + "日本語テスト".repeat(500);
  const target = await createTask(owner.id, "Target Task " + "x".repeat(250), project.id, longUnicode, "urgent", {
    parentTaskId: parent.id,
    acceptanceCriteria: "Criteria " + "🎯".repeat(1500),
  });
  const child = await createTask(owner.id, "Child Subtask", project.id, null, "medium", { parentTaskId: target.id });
  const foreignTask = await createTask(other.id, "Foreign Task", foreign.id);
  await addTaskDependency(owner.id, target.id, prereq.id);

  const plannedMatch = await createNode({
    userId: owner.id, projectId: project.id, parentId: root.id,
    nodeType: "file", name: "matched.ts", relativePath: "src/matched.ts",
  });
  const plannedMissing = await createNode({
    userId: owner.id, projectId: project.id, parentId: root.id,
    nodeType: "file", name: "missing.ts", relativePath: "src/missing.ts",
  });
  await createNode({
    userId: owner.id, projectId: project.id, parentId: root.id,
    nodeType: "file", name: "dup-a.ts", relativePath: "src/dup.ts",
  });
  await createNode({
    userId: owner.id, projectId: project.id, parentId: root.id,
    nodeType: "file", name: "dup-b.ts", relativePath: "src/dup.ts",
  });
  await linkTaskToNode(owner.id, target.id, plannedMatch.id, "target");

  await pool.query(
    `INSERT INTO decisions(user_id, project_id, task_id, title, rationale, details)
     VALUES ($1, $2, $3, 'Active ADR', 'Canonical state', 'Use PostgreSQL')`,
    [owner.id, project.id, target.id],
  );

  const cpRes = await fetch(`${origin}/framer/v1/projects/${project.id}/checkpoints`, {
    method: "POST", headers,
  });
  assert.equal(cpRes.status, 200);
  const { revision } = await cpRes.json();

  // Record a failed fixture attempt and a verified managed run (reconstructing continuity).
  const failedRunId = randomUUID();
  const managedRunId = randomUUID();
  await pool.query(
    `INSERT INTO task_run_evidence(user_id, project_id, task_id, run_id, mode, outcome, checkpoint_revision, artifact_sha256, created_at)
     VALUES ($1, $2, $3, $4, 'assisted-user-reported', 'failed', $5, $6, now() - interval '10 seconds')`,
    [owner.id, project.id, target.id, failedRunId, revision, "a".repeat(64)],
  );
  const { readReviewContextRevision, REVIEW_CONTEXT_ALGORITHM } = await import("../services/api/src/project-graph");
  const reviewContextRevision = await readReviewContextRevision(owner.id, project.id, target.id, undefined, revision);
  assert.ok(reviewContextRevision);
  const postManaged = await fetch(`${origin}/framer/v1/projects/${project.id}/tasks/${target.id}/run-evidence`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({
      runId: managedRunId,
      mode: "managed-local-verified",
      outcome: "completed",
      checkpointRevision: revision,
      artifactSha256: "b".repeat(64),
      sourceSha256: "c".repeat(64),
      candidateSha256: "d".repeat(64),
      testSha256: "e".repeat(64),
      reviewContextRevision,
      reviewContextAlgorithm: REVIEW_CONTEXT_ALGORITHM,
    }),
  });
  assert.equal(postManaged.status, 200);

  // Store a repository observation with 1 match, 1 unobserved, 1 dup.
  const repositoryId = randomUUID();
  const selectionId = "1".repeat(64);
  const obsGraph = {
    schemaVersion: 1,
    source: "framer",
    provenance: "observed",
    repositoryId,
    revision: "2".repeat(64),
    capturedAt: new Date().toISOString(),
    partial: false,
    root: "repo:root",
    nodes: [
      { id: "file:src/matched.ts", kind: "file", label: "src/matched.ts", source: { path: "src/matched.ts", contentHash: "3".repeat(64) } },
      { id: "file:src/unobserved.ts", kind: "file", label: "src/unobserved.ts", source: { path: "src/unobserved.ts", contentHash: "4".repeat(64) } },
      { id: "file:src/dup.ts", kind: "file", label: "src/dup.ts", source: { path: "src/dup.ts", contentHash: "5".repeat(64) } },
    ],
    edges: [],
  };
  await pool.query(
    `INSERT INTO repository_graph_observations(user_id, project_id, repository_id, selection_id, source_revision, captured_at, graph)
     VALUES ($1, $2, $3, $4, $5, now(), $6::jsonb)`,
    [owner.id, project.id, repositoryId, selectionId, obsGraph.revision, JSON.stringify(obsGraph)],
  );

  // Cross-project / cross-owner / invalid query checks.
  assert.equal((await fetch(`${origin}/framer/v1/projects/${sibling.id}/tasks/${target.id}/context`, { headers })).status, 404);
  assert.equal((await fetch(`${origin}/framer/v1/projects/${foreign.id}/tasks/${foreignTask.id}/context`, { headers })).status, 404);
  assert.equal((await fetch(`${origin}/framer/v1/projects/${project.id}/tasks/${target.id}/context?extra=1`, { headers })).status, 400);

  // Task context retrieval: <= 16 KiB UTF-8, Cache-Control: no-store, provenance, blockers, continuity, unchanged status.
  const ctxRes = await fetch(`${origin}/framer/v1/projects/${project.id}/tasks/${target.id}/context`, { headers });
  assert.equal(ctxRes.status, 200);
  assert.equal(ctxRes.headers.get("cache-control"), "no-store");
  const ctxRaw = await ctxRes.text();
  assert.ok(Buffer.byteLength(ctxRaw, "utf8") <= 16 * 1024, `Context size ${Buffer.byteLength(ctxRaw, "utf8")} exceeded 16 KiB`);
  const ctx = JSON.parse(ctxRaw);
  assert.equal(ctx.schemaVersion, 1);
  assert.equal(ctx.task.status, "Open");
  assert.equal(ctx.task.version, 1);
  assert.equal(ctx.omissions.textTruncated, true);
  assert.equal(ctx.parentTask.id, parent.id);
  assert.deepEqual(ctx.subtasks.map((s: { id: string }) => s.id), [child.id]);
  assert.deepEqual(ctx.dependencies.prerequisites.map((p: { id: string }) => p.id), [prereq.id]);
  assert.equal(ctx.logicalNodes.length, 1);
  assert.equal(ctx.decisions.length, 1);
  assert.equal(ctx.decisions[0].title, "Active ADR");
  assert.equal(ctx.recentEvidence.length, 2);
  assert.equal(ctx.recentEvidence[0].runId, managedRunId);
  assert.equal(ctx.recentEvidence[1].runId, failedRunId);
  assert.ok(ctx.blockers.some((b: { kind: string; taskId: string }) => b.kind === "unfinished_prerequisite" && b.taskId === prereq.id));

  // Repository reconciliation: auth, paging, classifications, read-only.
  assert.equal((await fetch(`${origin}/framer/v1/projects/${sibling.id}/repositories/${repositoryId}/reconciliation`, { headers })).status, 404);
  assert.equal((await fetch(`${origin}/framer/v1/projects/${project.id}/repositories/${repositoryId}/reconciliation?limit=99`, { headers })).status, 400);

  const rec1Res = await fetch(`${origin}/framer/v1/projects/${project.id}/repositories/${repositoryId}/reconciliation?limit=2&offset=0`, { headers });
  assert.equal(rec1Res.status, 200);
  assert.equal(rec1Res.headers.get("cache-control"), "no-store");
  const rec1 = await rec1Res.json();
  assert.deepEqual(rec1.summary, { observedMatch: 1, plannedMissing: 1, unobserved: 1, ambiguous: 1 });
  assert.equal(rec1.total, 4);
  assert.equal(rec1.items.length, 2);
  assert.equal(rec1.hasMore, true);
  assert.equal(rec1.nextOffset, 2);

  const rec2Res = await fetch(`${origin}/framer/v1/projects/${project.id}/repositories/${repositoryId}/reconciliation?limit=2&offset=2`, { headers });
  assert.equal(rec2Res.status, 200);
  const rec2 = await rec2Res.json();
  assert.equal(rec2.items.length, 2);
  assert.equal(rec2.hasMore, false);
  assert.equal(rec2.nextOffset, null);

  const allItems = [...rec1.items, ...rec2.items];
  assert.equal(allItems.find((i: { relativePath: string }) => i.relativePath === "src/matched.ts")?.status, "observed_match");
  assert.equal(allItems.find((i: { relativePath: string }) => i.relativePath === "src/missing.ts")?.status, "planned_missing");
  assert.equal(allItems.find((i: { relativePath: string }) => i.relativePath === "src/unobserved.ts")?.status, "unobserved");
  assert.equal(allItems.find((i: { relativePath: string }) => i.relativePath === "src/dup.ts")?.status, "ambiguous");
  assert.equal(plannedMissing.id !== undefined, true);

  // Gate D & Checkpoint E: Service restart retains state, measures latency/size, and proves explicit omissions across >10 decisions/activity.
  await pool.query(
    `INSERT INTO decisions (user_id, project_id, title, rationale, details)
     SELECT $1, $2, 'Extra ADR ' || g, 'Continuity rationale ' || g, repeat('d', 400)
     FROM generate_series(1, 12) g`,
    [owner.id, project.id],
  );
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const restarted = app.listen(0, "127.0.0.1");
  t.after(() => new Promise<void>((resolve) => restarted.close(() => resolve())));
  await once(restarted, "listening");
  const restartedAddr = restarted.address();
  assert.ok(restartedAddr && typeof restartedAddr !== "string");
  const restartedOrigin = "http://127.0.0.1:" + restartedAddr.port;
  const tStart = performance.now();
  const retainedCtx = await fetch(`${restartedOrigin}/framer/v1/projects/${project.id}/tasks/${target.id}/context`, { headers });
  const resumeLatencyMs = performance.now() - tStart;
  assert.equal(retainedCtx.status, 200);
  const retainedRaw = await retainedCtx.text();
  const retainedBytes = Buffer.byteLength(retainedRaw, "utf8");
  assert.ok(retainedBytes <= 16 * 1024, `Resumed context size ${retainedBytes} exceeded 16 KiB`);
  const retainedJson = JSON.parse(retainedRaw);
  assert.equal(retainedJson.provenance, "canonical");
  assert.equal(retainedJson.recentEvidence.length, 2);
  assert.equal(retainedJson.task.status, "Open");
  assert.equal(retainedJson.omissions.decisionsTruncated, true);
  assert.match(retainedJson.graph?.reviewContextRevision ?? "", /^[a-f0-9]{64}$/);
  t.diagnostic(`Checkpoint E resumed context: ${retainedBytes} bytes in ${resumeLatencyMs.toFixed(1)}ms`);
});
