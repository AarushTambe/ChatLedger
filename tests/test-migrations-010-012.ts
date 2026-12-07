import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, cpSync, rmSync, realpathSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

test("Migrations 010-012 incremental 001-009 upgrade, conversation intelligence, and decision lifecycle", { timeout: 45_000 }, async (t) => {
  const data = process.env.CHATLEDGER_TEST_DATA_DIR;
  assert.ok(data && process.env.DATABASE_URL, "Provide an explicit disposable PostgreSQL fixture.");
  const tempRoot = realpathSync(process.env.CHATLEDGER_TEST_TEMP_ROOT ?? tmpdir());
  assert.match(path.relative(tempRoot, realpathSync(data)), /^chatledger-postgres-fixture-[0-9a-f]{32}[\\/]data$/);
  process.env.DOTENV_CONFIG_PATH = devNull;

  const { Client, Pool } = await import("pg");
  const { pool } = await import("../services/api/src/db");
  const { runMigration } = await import("../services/api/src/run-migration");
  const { checkSchemaReadiness } = await import("../services/api/src/schema-readiness");
  t.after(() => pool.end());

  // 1. Test populated 001-009 -> 010-012 upgrade on a separate disposable DB inside the temporary cluster.
  const baseMigDir = path.resolve(__dirname, "../services/api/migrations");
  const tempMigDir = mkdtempSync(path.join(tempRoot, "chatledger-mig-upgrade-"));
  const baseUrl = new URL(process.env.DATABASE_URL);
  const upgDb = "upgrade_009_012_" + randomBytes(4).toString("hex");
  const dupDb = "dup_preflight_" + randomBytes(4).toString("hex");
  const admin = new Client({ connectionString: baseUrl.toString() });
  await admin.connect();

  const upgUrl = new URL(process.env.DATABASE_URL);
  upgUrl.pathname = "/" + upgDb;
  const dupUrl = new URL(process.env.DATABASE_URL);
  dupUrl.pathname = "/" + dupDb;

  try {
    await admin.query(`CREATE DATABASE "${upgDb}"`);
    await admin.query(`CREATE DATABASE "${dupDb}"`);
    cpSync(baseMigDir, tempMigDir, { recursive: true });
    for (const f of ["010_review_context_freshness.sql", "011_conversation_intelligence.sql", "012_decision_lifecycle.sql", "013_execution_lineage.sql", "014_folders_and_chat_notes.sql"]) {
      rmSync(path.join(tempMigDir, f), { force: true });
    }

    const upgPool = new Pool({ connectionString: upgUrl.toString() });
    try {
      const r009 = await runMigration({ pool: upgPool, migrationsDir: tempMigDir });
      assert.equal(r009.applied.length, 9);

      const { rows: [u] } = await upgPool.query<{ id: string }>(
        "INSERT INTO users (email, display_name) VALUES ('upg-owner@fixture.invalid', 'Upgrade Owner') RETURNING id",
      );
      const { rows: [p] } = await upgPool.query<{ id: string }>(
        "INSERT INTO projects (user_id, name) VALUES ($1, 'Upgraded Project') RETURNING id",
        [u.id],
      );
      const { rows: [taskRow] } = await upgPool.query<{ id: string }>(
        "INSERT INTO tasks (user_id, project_id, title) VALUES ($1, $2, 'Legacy Task') RETURNING id",
        [u.id, p.id],
      );
      const cpRev = "a".repeat(64);
      await upgPool.query(
        "INSERT INTO project_graph_checkpoints (user_id, project_id, revision, graph) VALUES ($1, $2, $3, '{}'::jsonb)",
        [u.id, p.id, cpRev],
      );
      const legacyRunId = randomUUID();
      await upgPool.query(
        `INSERT INTO task_run_evidence (user_id, project_id, task_id, run_id, mode, outcome, checkpoint_revision, artifact_sha256, source_sha256, candidate_sha256, test_sha256)
         VALUES ($1, $2, $3, $4, 'managed-local-verified', 'completed', $5, $6, $7, $8, $9)`,
        [u.id, p.id, taskRow.id, legacyRunId, cpRev, "b".repeat(64), "c".repeat(64), "d".repeat(64), "e".repeat(64)],
      );
      const { rows: [convRow] } = await upgPool.query<{ id: string }>(
        `INSERT INTO conversations (user_id, title, source, external_ref)
         VALUES ($1, 'Pre-011 Conv', 'manual', 'ext-legacy-1') RETURNING id`,
        [u.id],
      );
      const { rows: [decRow] } = await upgPool.query<{ id: string }>(
        `INSERT INTO decisions (user_id, project_id, title, rationale)
         VALUES ($1, $2, 'Legacy ADR', 'Pre-012 rationale') RETURNING id`,
        [u.id, p.id],
      );

      // Copy 010-012 back into tempMigDir and upgrade!
      const rUp = await runMigration({ pool: upgPool, migrationsDir: baseMigDir });
      assert.deepEqual(rUp.applied, [
        "010_review_context_freshness",
        "011_conversation_intelligence",
        "012_decision_lifecycle",
        "013_execution_lineage",
        "014_folders_and_chat_notes",
      ]);
      // ADR-011: no synthetic attempts are backfilled from legacy evidence.
      assert.equal((await upgPool.query("SELECT 1 FROM execution_attempts")).rowCount, 0);

      // Legacy rows preserve unknown provenance/status and NULL review revision (no fabricated proofs or blanket 'accepted').
      const { rows: [upgEv] } = await upgPool.query<{ review_context_revision: string | null; review_context_algorithm: string | null }>(
        "SELECT review_context_revision, review_context_algorithm FROM task_run_evidence WHERE run_id = $1",
        [legacyRunId],
      );
      assert.equal(upgEv.review_context_revision, null);
      assert.equal(upgEv.review_context_algorithm, null);

      const { rows: [upgConv] } = await upgPool.query<{ provenance: string; summary_origin: string }>(
        "SELECT provenance, summary_origin FROM conversations WHERE id = $1",
        [convRow.id],
      );
      assert.equal(upgConv.provenance, "unknown");
      assert.equal(upgConv.summary_origin, "unknown");

      const { rows: [upgDec] } = await upgPool.query<{ status: string; superseded_by_decision_id: string | null }>(
        "SELECT status, superseded_by_decision_id FROM decisions WHERE id = $1",
        [decRow.id],
      );
      assert.equal(upgDec.status, "unknown");
      assert.equal(upgDec.superseded_by_decision_id, null);

      const prevUrl = process.env.DATABASE_URL;
      const prevEmail = process.env.CHATLEDGER_OWNER_EMAIL;
      const prevName = process.env.CHATLEDGER_OWNER_NAME;
      process.env.DATABASE_URL = upgUrl.toString();
      process.env.CHATLEDGER_OWNER_EMAIL = "upg-owner@fixture.invalid";
      process.env.CHATLEDGER_OWNER_NAME = "Upgrade Owner";
      try {
        assert.deepEqual(await checkSchemaReadiness(), { schemaVersion: 1, ready: true, missingMigrations: [] });
      } finally {
        process.env.DATABASE_URL = prevUrl;
        process.env.CHATLEDGER_OWNER_EMAIL = prevEmail;
        process.env.CHATLEDGER_OWNER_NAME = prevName;
      }
    } finally {
      await upgPool.end();
    }

    // Verify 011 preflight fails cleanly & preserves duplicate legacy conversations without silently deleting/merging them.
    const dupPool = new Pool({ connectionString: dupUrl.toString() });
    try {
      await runMigration({ pool: dupPool, migrationsDir: tempMigDir });
      const { rows: [du] } = await dupPool.query<{ id: string }>(
        "INSERT INTO users (email, display_name) VALUES ('dup@fixture.invalid', 'Dup') RETURNING id",
      );
      await dupPool.query(
        `INSERT INTO conversations (user_id, title, source, external_ref)
         VALUES ($1, 'First', 'framer', 'dup-ext-1'), ($1, 'Second', 'framer', 'dup-ext-1')`,
        [du.id],
      );
      await assert.rejects(
        runMigration({ pool: dupPool, migrationsDir: baseMigDir }),
        /duplicate non-null \(user_id, source, external_ref\)/,
      );
      const { rows: stillBoth } = await dupPool.query("SELECT title FROM conversations WHERE user_id = $1 ORDER BY title", [du.id]);
      assert.equal(stillBoth.length, 2);
      const { rows: notApplied } = await dupPool.query("SELECT 1 FROM schema_migrations WHERE version = '011_conversation_intelligence'");
      assert.equal(notApplied.length, 0);
    } finally {
      await dupPool.end();
    }
  } finally {
    rmSync(tempMigDir, { recursive: true, force: true });
    await admin.query(`DROP DATABASE IF EXISTS "${upgDb}" WITH (FORCE)`).catch(() => {});
    await admin.query(`DROP DATABASE IF EXISTS "${dupDb}" WITH (FORCE)`).catch(() => {});
    await admin.end().catch(() => {});
  }

  // 2. Functional & concurrency tests on the main disposable DB for Gate 2 & Gate 3.
  const token = randomBytes(32).toString("base64url");
  process.env.CHATLEDGER_LOCAL_TOKEN = token;
  process.env.CHATLEDGER_OWNER_EMAIL = `gate23-${randomBytes(6).toString("hex")}@fixture.invalid`;
  process.env.CHATLEDGER_OWNER_NAME = "Gate 23 Owner";

  const { rows: [owner] } = await pool.query<{ id: string }>(
    "INSERT INTO users(email, display_name) VALUES ($1, $2) RETURNING id",
    [process.env.CHATLEDGER_OWNER_EMAIL, process.env.CHATLEDGER_OWNER_NAME],
  );
  const { rows: [foreign] } = await pool.query<{ id: string }>(
    "INSERT INTO users(email, display_name) VALUES ($1, 'Foreign') RETURNING id",
    [`foreign-${randomBytes(6).toString("hex")}@fixture.invalid`],
  );

  const { default: app } = await import("../services/api/src/server");
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const origin = `http://127.0.0.1:${addr.port}/framer/v1`;
  const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const api = (p: string, method = "GET", body?: unknown, extraHeaders: Record<string, string> = {}) =>
    fetch(`${origin}${p}`, {
      method,
      headers: { ...auth, ...extraHeaders },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

  // Capabilities verify review-context:v2 + new feature flags.
  const caps = await (await api("/capabilities")).json();
  assert.equal(caps.revisionAlgorithm, "full-v2");
  assert.equal(caps.reviewContextAlgorithm, "review-context:v2");
  assert.equal(caps.features.conversations, true);
  assert.equal(caps.features.decisionLifecycle, true);
  assert.equal(caps.features.reviewContextFreshness, true);

  const { project: p1 } = await (await api("/projects", "POST", { name: "Gate23 Project 1" })).json();
  const { project: p2 } = await (await api("/projects", "POST", { name: "Gate23 Project 2" })).json();
  const { rows: [foreignProj] } = await pool.query<{ id: string }>(
    "INSERT INTO projects(user_id, name) VALUES ($1, 'Foreign') RETURNING id",
    [foreign.id],
  );

  const { node: subsysA } = await (await api(`/projects/${p1.id}/nodes`, "POST", { nodeType: "subsystem", name: "auth-subsystem" })).json();
  const { node: subsysB } = await (await api(`/projects/${p1.id}/nodes`, "POST", { nodeType: "subsystem", name: "billing-subsystem" })).json();
  const { node: foreignNode } = await (await api(`/projects/${p2.id}/nodes`, "POST", { nodeType: "subsystem", name: "p2-subsys" })).json();

  const { task: taskA } = await (await api(`/projects/${p1.id}/tasks`, "POST", { title: "Task A", acceptanceCriteria: "Enforce subsysA" })).json();
  const { task: taskB } = await (await api(`/projects/${p1.id}/tasks`, "POST", { title: "Task B", acceptanceCriteria: "Independent subsysB" })).json();
  await api(`/projects/${p1.id}/tasks/${taskA.id}/nodes`, "POST", { nodeId: subsysA.id, relationship: "target" });
  await api(`/projects/${p1.id}/tasks/${taskB.id}/nodes`, "POST", { nodeId: subsysB.id, relationship: "target" });

  // Gate 2: Conversation intelligence validation, provenance, SHA-256 verification, externalRef dedup, bounds, and review non-contamination.
  const { readReviewContextRevision } = await import("../services/api/src/project-graph");
  const revBeforeConv = await readReviewContextRevision(owner.id, p1.id, taskA.id);
  const excerpt = "User: Do not weaken TLS verification.\nAgent: Confirmed <img src=x onerror=1>";
  const expectedSha = createHash("sha256").update(Buffer.from(excerpt, "utf8")).digest("hex");

  // Reject missing provenance, 'unknown' provenance, missing summaryOrigin with summary, bad excerptSha256, lone UTF-16 surrogate, >2000 summary.
  assert.equal((await api(`/projects/${p1.id}/conversations`, "POST", { title: "Bad", provenance: "unknown" })).status, 400);
  assert.equal((await api(`/projects/${p1.id}/conversations`, "POST", { title: "Bad", provenance: "user-supplied", summary: "Has sum" })).status, 400);
  assert.equal((await api(`/projects/${p1.id}/conversations`, "POST", { title: "Bad", provenance: "user-supplied", contentExcerpt: excerpt, excerptSha256: "0".repeat(64) })).status, 400);
  assert.equal((await api(`/projects/${p1.id}/conversations`, "POST", { title: "Bad\uD800", provenance: "user-supplied" })).status, 400);
  assert.equal((await api(`/projects/${p1.id}/conversations`, "POST", { title: "Bad", provenance: "user-supplied", summary: "x".repeat(2001), summaryOrigin: "ai-generated" })).status, 400);

  const convPayload = {
    title: "Security thread",
    source: "framer",
    externalRef: "thread-001",
    summary: "Discussed TLS enforcement",
    summaryOrigin: "ai-generated",
    contentExcerpt: excerpt,
    excerptSha256: expectedSha,
    provenance: "framer-supplied",
    taskId: taskA.id,
  };
  const cCreated = await api(`/projects/${p1.id}/conversations`, "POST", convPayload);
  assert.equal(cCreated.status, 201);
  const { conversation: conv1 } = await cCreated.json();
  assert.equal(conv1.excerptSha256, expectedSha);
  assert.equal(conv1.trustLevel, "untrusted_data");

  // Exact dedup on (user_id, source, external_ref) returns 200; altered summary/cross-project conflicts (409).
  assert.equal((await api(`/projects/${p1.id}/conversations`, "POST", convPayload)).status, 200);
  assert.equal((await api(`/projects/${p1.id}/conversations`, "POST", { ...convPayload, summary: "Changed!" })).status, 409);
  const { taskId: _omitTask, ...p2ConvPayload } = convPayload;
  assert.equal((await api(`/projects/${p2.id}/conversations`, "POST", p2ConvPayload)).status, 409);
  assert.equal((await api(`/projects/${foreignProj.id}/conversations`, "POST", p2ConvPayload)).status, 404);

  // Untrusted conversation text does NOT invalidate review-context:v2 nor mutate tasks.acceptance_criteria.
  assert.equal(await readReviewContextRevision(owner.id, p1.id, taskA.id), revBeforeConv);

  // Bounded retrieval in task-context keeps <= 16 KiB UTF-8 and marks untrusted data cleanly.
  const ctxWithConv = await (await api(`/projects/${p1.id}/tasks/${taskA.id}/context`)).json();
  assert.equal(ctxWithConv.recentConversations.length, 1);
  assert.equal(ctxWithConv.recentConversations[0].trustLevel, "untrusted_data");
  assert.equal(ctxWithConv.recentConversations[0].excerptSha256, expectedSha);

  // Cross-entity conversation provenance links: decisions.conversation_id and project_nodes.source_conversation_id.
  const { conversation: p2Conv } = await (await api(`/projects/${p2.id}/conversations`, "POST", {
    title: "P2 Thread",
    source: "manual",
    provenance: "user-supplied",
  })).json();
  assert.equal((await api(`/projects/${p1.id}/decisions`, "POST", {
    title: "Foreign Conv Dec",
    conversationId: p2Conv.id,
  })).status, 404);
  assert.equal((await api(`/projects/${p1.id}/nodes`, "POST", {
    nodeType: "specification",
    name: "Foreign Conv Spec",
    sourceConversationId: p2Conv.id,
  })).status, 404);

  const decConvHeaders = { "Idempotency-Key": "dec-conv-idem-0001" };
  const decFromConvRes = await api(`/projects/${p1.id}/decisions`, "POST", {
    title: "TLS Strict Pinning Note",
    rationale: "Referenced from security thread",
    taskId: taskA.id,
    conversationId: conv1.id,
  }, decConvHeaders);
  assert.equal(decFromConvRes.status, 201);
  const { decision: decFromConv } = await decFromConvRes.json();
  assert.equal(decFromConv.conversationId, conv1.id);
  assert.equal((await api(`/projects/${p1.id}/decisions`, "POST", {
    title: "TLS Strict Pinning Note",
    rationale: "Referenced from security thread",
    taskId: taskA.id,
    conversationId: conv1.id,
  }, decConvHeaders)).status, 200);
  assert.equal((await api(`/projects/${p1.id}/decisions`, "POST", {
    title: "TLS Strict Pinning Note",
    rationale: "Referenced from security thread",
    taskId: taskA.id,
    conversationId: null,
  }, decConvHeaders)).status, 409);

  const nodeFromConvRes = await api(`/projects/${p1.id}/nodes`, "POST", {
    nodeType: "specification",
    name: "tls-spec.md",
    sourceConversationId: conv1.id,
  });
  assert.equal(nodeFromConvRes.status, 201);
  const { node: nodeFromConv } = await nodeFromConvRes.json();
  assert.equal(nodeFromConv.sourceConversationId, conv1.id);

  const listedConvs = await (await api(`/projects/${p1.id}/conversations`)).json();
  const listedConv1 = listedConvs.items.find((c: { id: string }) => c.id === conv1.id);
  assert.ok(listedConv1);
  assert.deepEqual(listedConv1.linkedTaskIds, [taskA.id]);
  assert.deepEqual(listedConv1.linkedDecisionIds, [decFromConv.id]);
  assert.deepEqual(listedConv1.linkedNodeIds, [nodeFromConv.id]);

  // Ensure task-context exposes conversationId on linked decisions while keeping untrusted summary separate.
  const ctxWithLinkedDec = await (await api(`/projects/${p1.id}/tasks/${taskA.id}/context`)).json();
  assert.equal(ctxWithLinkedDec.decisions.find((d: { id: string }) => d.id === decFromConv.id)?.conversationId, conv1.id);

  // Gate 3: Decision lifecycle, legacy unknown -> accept, subsystem applicability, supersession, cycle prevention, concurrency & cascade.
  // Insert a legacy-style 'unknown' decision directly in DB for accept test.
  const { rows: [legacyDec] } = await pool.query<{ id: string }>(
    "INSERT INTO decisions (user_id, project_id, task_id, title, rationale) VALUES ($1, $2, $3, 'Legacy Unknown ADR', 'Preserve historical note') RETURNING id",
    [owner.id, p1.id, taskA.id],
  );
  const revWithUnknown = await readReviewContextRevision(owner.id, p1.id, taskA.id);
  const acceptedLegacy = await api(`/projects/${p1.id}/decisions/${legacyDec.id}/accept`, "POST");
  assert.equal(acceptedLegacy.status, 200);
  assert.equal((await acceptedLegacy.json()).decision.status, "accepted");
  const revAfterAccept = await readReviewContextRevision(owner.id, p1.id, taskA.id);
  assert.notEqual(revAfterAccept, revWithUnknown);

  // Subsystem-scoped decision linked ONLY to subsysB does NOT change taskA's review-context:v2, DOES change taskB's!
  const revB0 = await readReviewContextRevision(owner.id, p1.id, taskB.id);
  const revA0 = revAfterAccept!;
  const decSubsysBRes = await api(`/projects/${p1.id}/decisions`, "POST", {
    title: "Billing idempotency key",
    rationale: "Applies to subsysB only",
    status: "proposed",
    nodeIds: [subsysB.id],
  });
  assert.equal(decSubsysBRes.status, 201);
  const { decision: decSubsysB } = await decSubsysBRes.json();
  assert.deepEqual(decSubsysB.nodeIds, [subsysB.id]);
  assert.equal(decSubsysB.status, "proposed");
  assert.equal(await readReviewContextRevision(owner.id, p1.id, taskA.id), revA0);
  assert.notEqual(await readReviewContextRevision(owner.id, p1.id, taskB.id), revB0);

  // Cross-project nodeId rejected (404).
  assert.equal((await api(`/projects/${p1.id}/decisions`, "POST", { title: "Cross node", nodeIds: [foreignNode.id] })).status, 404);
  assert.equal((await api(`/projects/${p1.id}/decisions/${decSubsysB.id}/nodes`, "POST", { nodeId: foreignNode.id })).status, 404);

  // Link decision for subsysA -> invalidates taskA's reviewContextRevision AND checkpoints/run-evidence rejects stale context (409 STALE_REVIEW_CONTEXT).
  const cpRevA = (await (await api(`/projects/${p1.id}/checkpoints`, "POST")).json()).revision;
  const decSubsysARes = await api(`/projects/${p1.id}/decisions`, "POST", {
    title: "Auth JWT rotation",
    rationale: "Applies to subsysA",
    nodeIds: [subsysA.id],
  });
  const { decision: decSubsysA } = await decSubsysARes.json();
  const revA1 = (await readReviewContextRevision(owner.id, p1.id, taskA.id))!;
  assert.notEqual(revA1, revA0);

  // Trying to publish against pre-decSubsysA reviewContextRevision (with unchanged full-v2 cpRevA!) fails 409 STALE_REVIEW_CONTEXT.
  const staleDecPub = await api(`/projects/${p1.id}/tasks/${taskA.id}/run-evidence`, "POST", {
    runId: randomUUID(),
    mode: "managed-local-verified",
    outcome: "completed",
    checkpointRevision: cpRevA,
    artifactSha256: "1".repeat(64),
    sourceSha256: "2".repeat(64),
    candidateSha256: "3".repeat(64),
    testSha256: "4".repeat(64),
    reviewContextRevision: revA0,
    reviewContextAlgorithm: "review-context:v2",
  });
  assert.equal(staleDecPub.status, 409);
  assert.equal((await staleDecPub.json()).code, "STALE_REVIEW_CONTEXT");

  // Atomic supersession: create A -> B -> C; reject self-supersede, target-unknown, already-superseded, cycle C -> A!
  const supRes = await api(`/projects/${p1.id}/decisions/${decSubsysA.id}/supersede`, "POST", {
    replacement: {
      title: "Auth EdDSA tokens",
      rationale: "Upgrade from JWT HS256 while retaining JWT rationale",
      nodeIds: [subsysA.id],
    },
  }, { "Idempotency-Key": "supersede-auth-idem-01" });
  assert.equal(supRes.status, 200);
  const { decision: supA, supersededBy: decA2 } = await supRes.json();
  assert.equal(supA.status, "superseded");
  assert.equal(supA.supersededByDecisionId, decA2.id);
  assert.equal(supA.rationale, "Applies to subsysA");
  const revA2 = (await readReviewContextRevision(owner.id, p1.id, taskA.id))!;
  assert.notEqual(revA2, revA1);

  // Mutating node links on superseded decision fails 409; accepting superseded decision fails 409; self-supersede fails 409; already-superseded fails 409.
  assert.equal((await api(`/projects/${p1.id}/decisions/${decSubsysA.id}/nodes`, "POST", { nodeId: subsysB.id })).status, 409);
  assert.equal((await api(`/projects/${p1.id}/decisions/${decSubsysA.id}/accept`, "POST")).status, 409);
  assert.equal((await api(`/projects/${p1.id}/decisions/${decA2.id}/supersede`, "POST", { supersededByDecisionId: decA2.id })).status, 409);
  assert.equal((await api(`/projects/${p1.id}/decisions/${decSubsysA.id}/supersede`, "POST", { supersededByDecisionId: decA2.id })).status, 409);

  // Chain decA2 -> decA3, then attempt cycle decA3 -> decSubsysA (target already superseded) and decA3 -> decA2 (cycle check via DB or active target):
  const { decision: decA3 } = await (await api(`/projects/${p1.id}/decisions`, "POST", { title: "Auth v3", nodeIds: [subsysA.id] })).json();
  // Concurrent supersession race on decA2: only one wins, the other gets 409!
  const [race1, race2] = await Promise.all([
    api(`/projects/${p1.id}/decisions/${decA2.id}/supersede`, "POST", { supersededByDecisionId: decA3.id }),
    api(`/projects/${p1.id}/decisions/${decA2.id}/supersede`, "POST", { supersededByDecisionId: decSubsysB.id }),
  ]);
  const raceStatuses = [race1.status, race2.status].sort();
  assert.deepEqual(raceStatuses, [200, 409]);

  // Verify recursive cycle guard when target has superseded_by_decision_id pointing back to source via simulated chain.
  const decCycleCheck = await api(`/projects/${p1.id}/decisions/${decA3.id}/supersede`, "POST", { supersededByDecisionId: decA2.id });
  assert.equal(decCycleCheck.status, 409);

  // Gate 1 idempotency hardening: supersedeDecision checks all normalized replacement fields, conversations binds taskIds/startedAt,
  // PATCH /nodes validates sourceConversationId project scope, DELETE /tasks/:id/dependencies/:dep removes edges cleanly.
  assert.equal((await api(`/projects/${p1.id}/decisions/${decSubsysA.id}/supersede`, "POST", {
    replacement: {
      title: "Auth EdDSA tokens",
      rationale: "Upgrade from JWT HS256 while retaining JWT rationale",
      nodeIds: [subsysA.id],
    },
  }, { "Idempotency-Key": "supersede-auth-idem-01" })).status, 200);
  assert.equal((await api(`/projects/${p1.id}/decisions/${decSubsysA.id}/supersede`, "POST", {
    replacement: {
      title: "Auth EdDSA tokens",
      rationale: "Altered rationale must fail closed",
      nodeIds: [subsysA.id],
    },
  }, { "Idempotency-Key": "supersede-auth-idem-01" })).status, 409);

  const convIdemHeaders = { "Idempotency-Key": "conv-idem-full-0001" };
  assert.equal((await api(`/projects/${p1.id}/conversations`, "POST", {
    title: "Idempotent conv",
    source: "manual",
    provenance: "user-supplied",
    startedAt: "2026-12-04T10:00:00.000Z",
    taskIds: [taskA.id],
  }, convIdemHeaders)).status, 201);
  assert.equal((await api(`/projects/${p1.id}/conversations`, "POST", {
    title: "Idempotent conv",
    source: "manual",
    provenance: "user-supplied",
    startedAt: "2026-12-04T10:00:00.000Z",
    taskIds: [taskA.id],
  }, convIdemHeaders)).status, 200);
  assert.equal((await api(`/projects/${p1.id}/conversations`, "POST", {
    title: "Idempotent conv",
    source: "manual",
    provenance: "user-supplied",
    startedAt: "2026-12-04T10:00:00.000Z",
    taskIds: [taskB.id],
  }, convIdemHeaders)).status, 409);

  // PATCH /nodes/:nodeId validates sourceConversationId scope & archive visibility + dependency delete
  const { node: archTarget } = await (await api(`/projects/${p1.id}/nodes`, "POST", {
    nodeType: "specification",
    name: "legacy-oauth-spec.md",
    description: "Legacy OAuth rotation specification",
  })).json();
  assert.equal((await api(`/projects/${p1.id}/nodes/${archTarget.id}`, "PATCH", {
    expectedVersion: 1,
    sourceConversationId: p2Conv.id,
  })).status, 404);
  const patchedNodeRes = await api(`/projects/${p1.id}/nodes/${archTarget.id}`, "PATCH", {
    expectedVersion: 1,
    sourceConversationId: conv1.id,
  });
  assert.equal(patchedNodeRes.status, 200);
  assert.equal((await patchedNodeRes.json()).node.sourceConversationId, conv1.id);
  assert.equal((await api(`/projects/${p1.id}/nodes/${archTarget.id}/archive`, "POST", { expectedVersion: 2 })).status, 200);

  assert.equal((await api(`/projects/${p1.id}/tasks/${taskB.id}/dependencies`, "POST", { dependsOnTaskId: taskA.id })).status, 201);
  assert.equal((await api(`/projects/${p1.id}/tasks/${taskB.id}/dependencies/${taskA.id}`, "DELETE")).status, 200);
  assert.equal((await api(`/projects/${p1.id}/tasks/${taskB.id}/dependencies/${taskA.id}`, "DELETE")).status, 404);

  // Gate 3 Bounded Project-Wide Knowledge Search: FTS stemming, current vs superseded decisions, archived exclusion,
  // untrusted conversation separation, pagination, <= 16 KiB budget, and followUpPath.
  const searchActiveRes = await api(`/projects/${p1.id}/search?q=Auth&includeSuperseded=false&includeArchived=false`);
  assert.equal(searchActiveRes.status, 200);
  const searchActive = await searchActiveRes.json();
  assert.ok(searchActive.items.some((i: { kind: string; status: string }) => i.kind === "decision" && i.status === "accepted"));
  assert.ok(!searchActive.items.some((i: { kind: string; status: string }) => i.kind === "decision" && i.status === "superseded"));
  assert.ok(searchActive.omissions.supersededExcluded >= 1);

  const searchHistRes = await api(`/projects/${p1.id}/search?q=rotating&includeSuperseded=true&includeArchived=true&limit=2&offset=0`);
  assert.equal(searchHistRes.status, 200);
  const searchHist = await searchHistRes.json();
  assert.equal(searchHist.omissions.supersededExcluded, 0);
  assert.equal(searchHist.omissions.archivedExcluded, 0);
  assert.ok(searchHist.totalMatches >= 1);
  if (searchHist.totalMatches > 2) {
    assert.equal(searchHist.hasMore, true);
    assert.equal(searchHist.nextOffset, 2);
  }
  const searchAllRes = await api(`/projects/${p1.id}/search?q=TLS&includeArchived=true`);
  assert.equal(searchAllRes.status, 200);
  const searchAll = await searchAllRes.json();
  assert.ok(Buffer.byteLength(JSON.stringify(searchAll), "utf8") <= 16384);
  const convHit = searchAll.items.find((i: { kind: string }) => i.kind === "conversation");
  assert.ok(convHit);
  assert.equal(convHit.trustLevel, "untrusted_data");
  assert.equal(searchAll.omissions.untrustedDataIncluded, true);
  assert.equal((await api(`/projects/${foreignProj.id}/search?q=TLS`)).status, 404);

  // User deletion cleanup handles superseded FK chains cleanly without hitting RESTRICT error.
  const { rows: [tempUser] } = await pool.query<{ id: string }>(
    "INSERT INTO users(email, display_name) VALUES ('del-chain@fixture.invalid', 'Del') RETURNING id",
  );
  const { rows: [tempProj] } = await pool.query<{ id: string }>(
    "INSERT INTO projects(user_id, name) VALUES ($1, 'DelProj') RETURNING id",
    [tempUser.id],
  );
  const { rows: [td1] } = await pool.query<{ id: string }>(
    "INSERT INTO decisions(user_id, project_id, title, status) VALUES ($1, $2, 'D1', 'accepted') RETURNING id",
    [tempUser.id, tempProj.id],
  );
  const { rows: [td2] } = await pool.query<{ id: string }>(
    "INSERT INTO decisions(user_id, project_id, title, status) VALUES ($1, $2, 'D2', 'accepted') RETURNING id",
    [tempUser.id, tempProj.id],
  );
  await pool.query("UPDATE decisions SET status = 'superseded', superseded_by_decision_id = $1 WHERE id = $2", [td2.id, td1.id]);
  await pool.query("DELETE FROM users WHERE id = $1", [tempUser.id]);
  assert.equal((await pool.query("SELECT 1 FROM decisions WHERE user_id = $1", [tempUser.id])).rowCount, 0);
});
