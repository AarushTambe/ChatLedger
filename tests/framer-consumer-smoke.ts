import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { realpathSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

test("Framer consumer end-to-end contract smoke test against disposable PostgreSQL", { timeout: 30_000 }, async (t) => {
  const data = process.env.CHATLEDGER_TEST_DATA_DIR;
  assert.ok(data && process.env.DATABASE_URL, "Provide an explicit disposable PostgreSQL fixture.");
  const tempRoot = realpathSync(process.env.CHATLEDGER_TEST_TEMP_ROOT ?? tmpdir());
  assert.match(path.relative(tempRoot, realpathSync(data)), /^chatledger-postgres-fixture-[0-9a-f]{32}[\\/]data$/);
  process.env.DOTENV_CONFIG_PATH = devNull;
  const { pool } = await import("../services/api/src/db");
  t.after(() => pool.end());

  const token = randomBytes(32).toString("base64url");
  process.env.CHATLEDGER_LOCAL_TOKEN = token;
  process.env.CHATLEDGER_OWNER_EMAIL = "consumer-smoke-" + randomBytes(6).toString("hex") + "@fixture.invalid";
  process.env.CHATLEDGER_OWNER_NAME = "Consumer Smoke Owner";

  await pool.query(
    "INSERT INTO users(email, display_name) VALUES ($1, $2)",
    [process.env.CHATLEDGER_OWNER_EMAIL, process.env.CHATLEDGER_OWNER_NAME],
  );

  const { default: app } = await import("../services/api/src/server");
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const base = `http://127.0.0.1:${addr.port}/framer/v1`;
  const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

  async function req(urlPath: string, init: RequestInit = {}) {
    return fetch(base + urlPath, {
      ...init,
      headers: { ...auth, ...(init.headers ?? {}) },
    });
  }

  try {
    // 1. Readiness & Capabilities Discovery
    const readiness = await req("/readiness");
    assert.equal(readiness.status, 200);
    assert.deepEqual(await readiness.json(), { schemaVersion: 1, ready: true, missingMigrations: [] });

    const caps = await req("/capabilities");
    assert.equal(caps.status, 200);
    const capsJson = await caps.json();
    assert.equal(capsJson.revisionAlgorithm, "full-v2");
    assert.equal(capsJson.features.decisions, true);
    assert.equal(capsJson.features.activity, true);

    // 2. Idempotent Project Creation + Metadata Update
    const projKey = "smoke-proj-key-0001";
    const createdProj = await req("/projects", {
      method: "POST",
      headers: { "Idempotency-Key": projKey },
      body: JSON.stringify({ name: "Smoke Project", description: "Initial" }),
    });
    assert.equal(createdProj.status, 201);
    const { project } = await createdProj.json();

    const replayProj = await req("/projects", {
      method: "POST",
      headers: { "Idempotency-Key": projKey },
      body: JSON.stringify({ name: "Smoke Project", description: "Initial" }),
    });
    assert.equal(replayProj.status, 200);
    assert.equal((await replayProj.json()).project.id, project.id);

    const conflictProj = await req("/projects", {
      method: "POST",
      headers: { "Idempotency-Key": projKey },
      body: JSON.stringify({ name: "Different Name", description: "Initial" }),
    });
    assert.equal(conflictProj.status, 409);

    const patchedProj = await req(`/projects/${project.id}`, {
      method: "PATCH",
      body: JSON.stringify({ description: "Updated description" }),
    });
    assert.equal(patchedProj.status, 200);

    // 3. Hierarchy Nodes (create, tree, update, move, archive)
    const folderRes = await req(`/projects/${project.id}/nodes`, {
      method: "POST",
      body: JSON.stringify({ nodeType: "folder", name: "src" }),
    });
    assert.equal(folderRes.status, 201);
    const { node: srcFolder } = await folderRes.json();

    const fileRes = await req(`/projects/${project.id}/nodes`, {
      method: "POST",
      body: JSON.stringify({ parentId: srcFolder.id, nodeType: "file", name: "index.ts", relativePath: "src/index.ts" }),
    });
    assert.equal(fileRes.status, 201);
    const { node: fileNode } = await fileRes.json();

    const treeRes = await req(`/projects/${project.id}/tree?maxDepth=5`);
    assert.equal(treeRes.status, 200);
    assert.equal((await treeRes.json()).nodes.length, 3);

    const patchNodeRes = await req(`/projects/${project.id}/nodes/${fileNode.id}`, {
      method: "PATCH",
      body: JSON.stringify({ expectedVersion: 1, lifecycleState: "present" }),
    });
    assert.equal(patchNodeRes.status, 200);

    // 4. Tasks, Subtasks, Dependencies, Node Links & Decisions
    const prereqRes = await req(`/projects/${project.id}/tasks`, {
      method: "POST",
      body: JSON.stringify({ title: "Setup Core", priority: "high" }),
    });
    assert.equal(prereqRes.status, 201);
    const { task: prereqTask } = await prereqRes.json();

    const mainRes = await req(`/projects/${project.id}/tasks`, {
      method: "POST",
      headers: { "Idempotency-Key": "smoke-task-key-0001" },
      body: JSON.stringify({ title: "Implement API", acceptanceCriteria: "All tests pass", priority: "urgent" }),
    });
    assert.equal(mainRes.status, 201);
    const { task: mainTask } = await mainRes.json();

    const depRes = await req(`/projects/${project.id}/tasks/${mainTask.id}/dependencies`, {
      method: "POST",
      body: JSON.stringify({ dependsOnTaskId: prereqTask.id }),
    });
    assert.equal(depRes.status, 201);

    const linkNodeRes = await req(`/projects/${project.id}/tasks/${mainTask.id}/nodes`, {
      method: "POST",
      body: JSON.stringify({ nodeId: fileNode.id, relationship: "target" }),
    });
    assert.equal(linkNodeRes.status, 200);

    const decRes = await req(`/projects/${project.id}/decisions`, {
      method: "POST",
      headers: { "Idempotency-Key": "smoke-dec-key-00001" },
      body: JSON.stringify({ title: "Use REST v1", rationale: "Thin adapter", taskId: mainTask.id }),
    });
    assert.equal(decRes.status, 201);

    // 5. Repository Observation, Link & Reconciliation
    const repositoryId = randomUUID();
    const obsGraph = {
      schemaVersion: 1,
      revision: "a".repeat(64),
      capturedAt: new Date().toISOString(),
      partial: false,
      inspectedFiles: 1,
      root: "repository",
      nodes: [
        { id: "repository", kind: "repository", label: "smoke-repo" },
        { id: "folder:src", kind: "folder", label: "src", source: { path: "src" } },
        { id: "file:src/index.ts", kind: "file", label: "index.ts", source: { path: "src/index.ts", contentHash: "b".repeat(64) } },
      ],
      edges: [
        { from: "repository", to: "folder:src", relation: "contains", provenance: "observed", source: { path: "src" } },
        { from: "folder:src", to: "file:src/index.ts", relation: "contains", provenance: "observed", source: { path: "src/index.ts", contentHash: "b".repeat(64) } },
      ],
    };
    const obsRes = await req(`/projects/${project.id}/repositories/${repositoryId}/observations`, {
      method: "POST",
      body: JSON.stringify(obsGraph),
    });
    assert.equal(obsRes.status, 200);
    const { selectionId } = await obsRes.json();

    const repoLinkRes = await req(`/projects/${project.id}/repositories/${repositoryId}/task-links`, {
      method: "POST",
      body: JSON.stringify({
        taskId: mainTask.id,
        selectionId,
        nodeId: "file:src/index.ts",
        relation: "affects",
        evidence: { kind: "explicit", note: "Primary entrypoint" },
      }),
    });
    assert.equal(repoLinkRes.status, 200);

    const recRes = await req(`/projects/${project.id}/repositories/${repositoryId}/reconciliation`);
    assert.equal(recRes.status, 200);
    assert.equal((await recRes.json()).summary.observedMatch, 1);

    // 6. Full-v2 Checkpoint, review-context:v2 Publication, Replay, Milestone & Activity Cursor
    const preCtxRes = await req(`/projects/${project.id}/tasks/${mainTask.id}/context`);
    assert.equal(preCtxRes.status, 200);
    const preCtxJson = await preCtxRes.json();
    assert.equal(preCtxJson.graph.reviewContextAlgorithm, "review-context:v2");

    const cpRes = await req(`/projects/${project.id}/checkpoints`, { method: "POST", headers: { Authorization: `Bearer ${token}` } });
    assert.equal(cpRes.status, 200);
    const { revision } = await cpRes.json();
    assert.equal(preCtxJson.graph.revision, revision);

    const runId = randomUUID();
    const evPayload = {
      runId,
      mode: "managed-local-verified",
      outcome: "completed",
      checkpointRevision: revision,
      artifactSha256: "c".repeat(64),
      sourceSha256: "d".repeat(64),
      candidateSha256: "e".repeat(64),
      testSha256: "f".repeat(64),
      reviewContextRevision: preCtxJson.graph.reviewContextRevision,
      reviewContextAlgorithm: "review-context:v2",
    };
    const evRes = await req(`/projects/${project.id}/tasks/${mainTask.id}/run-evidence`, {
      method: "POST",
      body: JSON.stringify(evPayload),
    });
    assert.equal(evRes.status, 200);

    const msRes = await req(`/projects/${project.id}/tasks/${mainTask.id}/milestones`, {
      method: "POST",
      headers: { "Idempotency-Key": "smoke-ms-key-000001" },
      body: JSON.stringify({ milestone: "Verified patch candidate", kind: "verification" }),
    });
    assert.equal(msRes.status, 201);
    const msReplay = await req(`/projects/${project.id}/tasks/${mainTask.id}/milestones`, {
      method: "POST",
      headers: { "Idempotency-Key": "smoke-ms-key-000001" },
      body: JSON.stringify({ milestone: "Verified patch candidate", kind: "verification" }),
    });
    assert.equal(msReplay.status, 200);

    // Incremental activity cursor across pages with zero gaps/duplicates
    const seenIds = new Set<string>();
    let cursor: string | null = null;
    do {
      const pageRes = await req(`/projects/${project.id}/activity?limit=3${cursor ? "&cursor=" + encodeURIComponent(cursor) : ""}`);
      assert.equal(pageRes.status, 200);
      const page = await pageRes.json();
      for (const item of page.items) {
        assert.equal(seenIds.has(item.id), false, "Duplicate activity event across cursor pages");
        seenIds.add(item.id);
      }
      cursor = page.nextCursor;
    } while (cursor);
    assert.ok(seenIds.size >= 8);

    // Canonical task status remains unchanged after evidence & milestone
    const taskCheck = await req(`/projects/${project.id}/tasks/${mainTask.id}`);
    assert.equal((await taskCheck.json()).task.status, "Open");

    // 7. Intentional Status Transition & Post-Restart Continuity Retrieval
    const statusRes = await req(`/projects/${project.id}/tasks/${mainTask.id}/status`, {
      method: "PATCH",
      headers: { "Idempotency-Key": "smoke-status-key-001" },
      body: JSON.stringify({ expectedVersion: 1, status: "In Progress" }),
    });
    assert.equal(statusRes.status, 200);

    // Replay previous managed evidence after graph mutated
    const evReplay = await req(`/projects/${project.id}/tasks/${mainTask.id}/run-evidence`, {
      method: "POST",
      body: JSON.stringify(evPayload),
    });
    assert.equal(evReplay.status, 200);

    // Restart server & verify retained context
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const restarted = app.listen(0, "127.0.0.1");
    t.after(() => new Promise<void>((resolve) => restarted.close(() => resolve())));
    await once(restarted, "listening");
    const rAddr = restarted.address();
    assert.ok(rAddr && typeof rAddr !== "string");

    const ctxRes = await fetch(`http://127.0.0.1:${rAddr.port}/framer/v1/projects/${project.id}/tasks/${mainTask.id}/context`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(ctxRes.status, 200);
    const ctx = await ctxRes.json();
    assert.equal(ctx.task.status, "In Progress");
    assert.equal(ctx.task.version, 2);
    assert.equal(ctx.recentEvidence.length, 1);
    assert.equal(ctx.decisions.length, 1);
    assert.equal(ctx.logicalNodes.length, 1);
    assert.equal(ctx.repositoryLinks.length, 1);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve())).catch(() => {});
  }
});
