import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import { devNull, tmpdir } from "node:os";
import path from "node:path";
import express from "express";

function resolveBrowserExecutable(): string | undefined {
  const candidates = [
    process.env.CHATLEDGER_TEST_BROWSER,
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  ].filter((p): p is string => Boolean(p));
  return candidates.find((p) => fs.existsSync(p));
}

async function freePort(): Promise<number> {
  const s = net.createServer();
  return new Promise((resolve, reject) => {
    s.once("error", reject).listen(0, "127.0.0.1", () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close((e) => (e ? reject(e) : resolve(p)));
    });
  });
}

class CdpClient {
  private ws: WebSocket;
  private id = 0;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  public exceptions: string[] = [];
  constructor(wsUrl: string) {
    this.ws = new WebSocket(wsUrl);
    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.method === "Runtime.exceptionThrown") this.exceptions.push(JSON.stringify(msg.params));
      if (msg.id && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id)!;
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message));
        else p.resolve(msg.result);
      }
    });
  }
  async connect() {
    if (this.ws.readyState === WebSocket.OPEN) return;
    await new Promise<void>((resolve, reject) => {
      this.ws.addEventListener("open", () => resolve(), { once: true });
      this.ws.addEventListener("error", () => reject(new Error("CDP ws error")), { once: true });
    });
  }
  send(method: string, params: Record<string, unknown> = {}) {
    const id = ++this.id;
    return new Promise<any>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression: string) {
    const res = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) throw new Error("Eval failed: " + JSON.stringify(res.exceptionDetails));
    return res.result?.value;
  }
  close() {
    this.ws.close();
  }
}

async function seedDemoData(origin: string, token: string, pool: import("pg").Pool, ownerId: string) {
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const api = async (p: string, method = "GET", body?: unknown, extraHeaders: Record<string, string> = {}) => {
    const res = await fetch(`${origin}/framer/v1${p}`, {
      method,
      headers: { ...headers, ...extraHeaders },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${p} -> HTTP ${res.status}: ${text}`);
    return JSON.parse(text);
  };

  // Vault 1: Rich Architecture Benchmark (Clearly marked DEMO)
  const { project: mainProj } = await api("/projects", "POST", {
    name: "[DEMO] ChatLedger Architecture Vault",
    description: "Representative persisted engineering architecture across specs, subsystems, files, ADRs, tasks, conversations, and verification evidence.",
  });

  // Hierarchy (distinct from graph)
  const { node: coreSub } = await api(`/projects/${mainProj.id}/nodes`, "POST", {
    nodeType: "subsystem",
    name: "Core Graph & Freshness Engine",
    relativePath: "services/api/src",
    description: "Transactional project_graph locking, full-v2 structural hashing, and review-context:v2 digest computation.",
    lifecycleState: "present",
  });
  const { node: uiSub } = await api(`/projects/${mainProj.id}/nodes`, "POST", {
    nodeType: "subsystem",
    name: "Engineering Workspace UI",
    relativePath: "services/api/public",
    description: "Obsidian-inspired dark engineering intelligence workspace with Force Graph, Mind Map, and 3D explorer.",
    lifecycleState: "present",
  });
  const { node: authSub } = await api(`/projects/${mainProj.id}/nodes`, "POST", {
    nodeType: "subsystem",
    name: "Loopback Auth & Boundaries",
    relativePath: "services/api/src/boundaries",
    description: "Direct IPv4 loopback Host binding and bearer token validation.",
    lifecycleState: "present",
  });

  const { node: specFresh } = await api(`/projects/${mainProj.id}/nodes`, "POST", {
    parentId: coreSub.id,
    nodeType: "specification",
    name: "review-context:v2 Specification",
    relativePath: "docs/FRAMER_INTEGRATION_CONTRACT.md",
    description: "Must atomically bind accepted decisions, criteria, tasks, dependencies, and pinned files without mutating tasks.status.",
    lifecycleState: "present",
  });
  const { node: specAuth } = await api(`/projects/${mainProj.id}/nodes`, "POST", {
    parentId: authSub.id,
    nodeType: "specification",
    name: "Loopback Security Spec",
    relativePath: "docs/DECISIONS.md",
    description: "Strict 127.0.0.1 host match and private ignored CHATLEDGER_LOCAL_TOKEN authentication.",
    lifecycleState: "present",
  });
  const { node: specUi } = await api(`/projects/${mainProj.id}/nodes`, "POST", {
    parentId: uiSub.id,
    nodeType: "specification",
    name: "Obsidian Workspace Benchmark",
    relativePath: "CHATLEDGER_OBSIDIAN_WORKSPACE_REDESIGN.md",
    description: "Full-height interactive knowledge graph with collapsible explorer, contextual inspector, and explicit states.",
    lifecycleState: "planned",
  });

  const { node: fileGraph } = await api(`/projects/${mainProj.id}/nodes`, "POST", {
    parentId: coreSub.id,
    nodeType: "file",
    name: "project-graph.ts",
    relativePath: "services/api/src/project-graph.ts",
    description: "PostgreSQL SHA-256 revision algorithms (full-v2 and review-context:v2).",
    lifecycleState: "present",
  });
  const { node: fileSearch } = await api(`/projects/${mainProj.id}/nodes`, "POST", {
    parentId: coreSub.id,
    nodeType: "file",
    name: "project-search.ts",
    relativePath: "services/api/src/project-search.ts",
    description: "Bounded <= 16 KiB full-text search across decisions, tasks, nodes, conversations, and evidence.",
    lifecycleState: "present",
  });
  const { node: fileEvidence } = await api(`/projects/${mainProj.id}/nodes`, "POST", {
    parentId: coreSub.id,
    nodeType: "file",
    name: "task-run-evidence.ts",
    relativePath: "services/api/src/task-run-evidence.ts",
    description: "Idempotent atomic evidence publication and historical replay gate.",
    lifecycleState: "modified",
  });
  const { node: filePreview } = await api(`/projects/${mainProj.id}/nodes`, "POST", {
    parentId: uiSub.id,
    nodeType: "file",
    name: "preview.js",
    relativePath: "services/api/public/preview/preview.js",
    description: "Unified Canvas force physics, SVG hierarchical mind map, and 3D explorer.",
    lifecycleState: "present",
  });
  const { node: legacyNode } = await api(`/projects/${mainProj.id}/nodes`, "POST", {
    parentId: coreSub.id,
    nodeType: "specification",
    name: "Legacy Partial Projection Spec",
    relativePath: "docs/legacy-projection.md",
    description: "Superseded partial-only revision check retained as archived history.",
    lifecycleState: "planned",
  });
  await api(`/projects/${mainProj.id}/nodes/${legacyNode.id}/archive`, "POST", { expectedVersion: 1 });

  // Untrusted Conversations with excerpt SHA-256
  const excerpt1 = "Architect: Ensure review-context:v2 hashes active/superseded decision chains without leaking untrusted chat text.\nFramer: Confirmed.";
  const sha1 = createHash("sha256").update(Buffer.from(excerpt1, "utf8")).digest("hex");
  const { conversation: convArch } = await api(`/projects/${mainProj.id}/conversations`, "POST", {
    title: "Chief Architect Review — Freshness & Decision Graph",
    source: "framer",
    externalRef: "demo-thread-arch-01",
    summary: "Agreed on full-v2 checkpoint stability paired with review-context:v2 invalidation.",
    summaryOrigin: "human-authored",
    contentExcerpt: excerpt1,
    excerptSha256: sha1,
    provenance: "framer-supplied",
  });

  // Tasks & Subtasks & Dependencies
  const { task: taskFresh } = await api(`/projects/${mainProj.id}/tasks`, "POST", {
    title: "Implement Atomic Review-Context Freshness Gate",
    description: "Guarantee managed publication rejects stale architectural decisions.",
    acceptanceCriteria: "409 STALE_REVIEW_CONTEXT returned atomically under lockProjectGraph; 200 on exact replay.",
    priority: "high",
  });
  const { task: taskSubDigest } = await api(`/projects/${mainProj.id}/tasks`, "POST", {
    parentTaskId: taskFresh.id,
    title: "Compute deterministic PostgreSQL review-context:v2 hash",
    acceptanceCriteria: "Hash tasks, decisions, logicalNodes, and pinned repositoryLinks deterministically.",
    priority: "high",
  });
  const { task: taskFramerClient } = await api(`/projects/${mainProj.id}/tasks`, "POST", {
    parentTaskId: taskFresh.id,
    title: "Align Framer live client reviewContextRevision payload",
    description: "Blocked pending Codex update to chatledger-live.ts to submit reviewContextRevision.",
    acceptanceCriteria: "Joint native Framer pilot completes end-to-end managed publication.",
    priority: "urgent",
  });
  const { task: taskSearch } = await api(`/projects/${mainProj.id}/tasks`, "POST", {
    title: "Ship Bounded Project-Wide Knowledge Search",
    acceptanceCriteria: "PostgreSQL FTS search <= 16 KiB with omission counters and untrusted isolation.",
    priority: "medium",
  });
  const { task: taskUi } = await api(`/projects/${mainProj.id}/tasks`, "POST", {
    title: "Design Obsidian-Inspired Engineering Workspace",
    acceptanceCriteria: "Full-height force graph, collapsible explorer, contextual inspector, mind map, and 3D explorer.",
    priority: "high",
  });
  const { task: taskMigration013 } = await api(`/projects/${mainProj.id}/tasks`, "POST", {
    title: "Finalize Execution Lineage & Structured Test Contract (013)",
    acceptanceCriteria: "Joint approval of ADR-011 execution_attempts and execution_test_results tables.",
    priority: "medium",
  });

  // Canonical statuses + dependencies
  await api(`/projects/${mainProj.id}/tasks/${taskSubDigest.id}/status`, "PATCH", { expectedVersion: 1, status: "Done" }, { "Idempotency-Key": "demo-stat-subdigest-01" });
  await api(`/projects/${mainProj.id}/tasks/${taskSearch.id}/status`, "PATCH", { expectedVersion: 1, status: "Done" }, { "Idempotency-Key": "demo-stat-search-01" });
  await api(`/projects/${mainProj.id}/tasks/${taskUi.id}/status`, "PATCH", { expectedVersion: 1, status: "In Progress" }, { "Idempotency-Key": "demo-stat-ui-00001" });
  await api(`/projects/${mainProj.id}/tasks/${taskFramerClient.id}/status`, "PATCH", { expectedVersion: 1, status: "Blocked" }, { "Idempotency-Key": "demo-stat-blocked-01" });

  await api(`/projects/${mainProj.id}/tasks/${taskFramerClient.id}/dependencies`, "POST", { dependsOnTaskId: taskSubDigest.id });
  await api(`/projects/${mainProj.id}/tasks/${taskMigration013.id}/dependencies`, "POST", { dependsOnTaskId: taskFramerClient.id });
  await api(`/projects/${mainProj.id}/conversations/${convArch.id}/tasks`, "POST", { taskId: taskFresh.id });

  // Cross-entity task -> node links
  await api(`/projects/${mainProj.id}/tasks/${taskSubDigest.id}/nodes`, "POST", { nodeId: specFresh.id, relationship: "verification" });
  await api(`/projects/${mainProj.id}/tasks/${taskSubDigest.id}/nodes`, "POST", { nodeId: fileGraph.id, relationship: "target" });
  await api(`/projects/${mainProj.id}/tasks/${taskFramerClient.id}/nodes`, "POST", { nodeId: fileEvidence.id, relationship: "target" });
  await api(`/projects/${mainProj.id}/tasks/${taskSearch.id}/nodes`, "POST", { nodeId: fileSearch.id, relationship: "output" });
  await api(`/projects/${mainProj.id}/tasks/${taskUi.id}/nodes`, "POST", { nodeId: specUi.id, relationship: "target" });
  await api(`/projects/${mainProj.id}/tasks/${taskUi.id}/nodes`, "POST", { nodeId: filePreview.id, relationship: "output" });
  await api(`/projects/${mainProj.id}/tasks/${taskFresh.id}/nodes`, "POST", { nodeId: specAuth.id, relationship: "context" });

  // Decisions (accepted, superseded, proposed)
  const { decision: decOld } = await api(`/projects/${mainProj.id}/decisions`, "POST", {
    title: "ADR-012 Legacy: Bounded Projection Graph Digest",
    rationale: "Initial fast projection digest before large-project edge blind spots were identified.",
    status: "accepted",
    nodeIds: [coreSub.id],
  });
  await api(`/projects/${mainProj.id}/decisions/${decOld.id}/supersede`, "POST", {
    replacement: {
      title: "ADR-012: Unrestricted Deterministic full-v2 Digest",
      rationale: "Compute SHA-256 across all active nodes, tasks, and dependencies independent of UI 80/40/160 caps.",
      nodeIds: [coreSub.id, specFresh.id],
      conversationId: convArch.id,
      status: "accepted",
    },
  });
  await api(`/projects/${mainProj.id}/decisions`, "POST", {
    title: "ADR-010: Per-Project Advisory Graph Serialization",
    rationale: "Acquire lockProjectGraph in sorted hashtext order under 1500ms lock_timeout before freshness check.",
    nodeIds: [coreSub.id, authSub.id],
    taskId: taskFresh.id,
    conversationId: convArch.id,
    status: "accepted",
  });
  await api(`/projects/${mainProj.id}/decisions`, "POST", {
    title: "ADR-018: Review Context Freshness Enforcement (v2)",
    rationale: "Invalidate managed publication whenever applicable architectural decisions or task criteria change.",
    nodeIds: [specFresh.id],
    taskId: taskFramerClient.id,
    status: "accepted",
  });
  await api(`/projects/${mainProj.id}/decisions`, "POST", {
    title: "ADR-011: Execution Lineage & Structured Tests (013 Proposal)",
    rationale: "Add execution_attempts, execution_test_runs, execution_test_results, and execution_artifacts once approved.",
    nodeIds: [uiSub.id, coreSub.id],
    taskId: taskMigration013.id,
    status: "proposed",
  });

  // Repository Observation + Task Repository Link + Run Evidence Receipts
  const repoId = randomUUID();
  const fileContent = "export const reviewAlgo = 'review-context:v2';";
  const fileHash = createHash("sha256").update(fileContent).digest("hex");
  const obsRev = "a".repeat(64);
  const { selectionId } = await api(`/projects/${mainProj.id}/repositories/${repoId}/observations`, "POST", {
    schemaVersion: 1,
    revision: obsRev,
    capturedAt: new Date().toISOString(),
    partial: false,
    inspectedFiles: 1,
    root: "repository",
    nodes: [
      { id: "repository", kind: "repository", label: "ChatLedger" },
      { id: "file:project-graph.ts", kind: "file", label: "project-graph.ts", source: { path: "project-graph.ts", contentHash: fileHash } },
    ],
    edges: [
      { from: "repository", to: "file:project-graph.ts", relation: "contains", provenance: "observed", source: { path: "project-graph.ts", contentHash: fileHash } },
    ],
  });
  await api(`/projects/${mainProj.id}/repositories/${repoId}/task-links`, "POST", {
    taskId: taskSubDigest.id,
    selectionId,
    nodeId: "file:project-graph.ts",
    relation: "affects",
    evidence: { kind: "explicit", note: "Verified deterministic PostgreSQL SHA-256 query path" },
  });

  const cp = await api(`/projects/${mainProj.id}/checkpoints`, "POST");
  const subCtx = await api(`/projects/${mainProj.id}/tasks/${taskSubDigest.id}/context`);
  await api(`/projects/${mainProj.id}/tasks/${taskSubDigest.id}/run-evidence`, "POST", {
    runId: randomUUID(),
    mode: "managed-local-verified",
    outcome: "completed",
    checkpointRevision: cp.revision,
    artifactSha256: "1".repeat(64),
    sourceSha256: "2".repeat(64),
    candidateSha256: "3".repeat(64),
    testSha256: "4".repeat(64),
    reviewContextRevision: subCtx.graph.reviewContextRevision,
    reviewContextAlgorithm: "review-context:v2",
  });
  await api(`/projects/${mainProj.id}/tasks/${taskFramerClient.id}/run-evidence`, "POST", {
    runId: randomUUID(),
    mode: "fixture",
    outcome: "failed",
    checkpointRevision: cp.revision,
    artifactSha256: "9".repeat(64),
  });

  // Vault 2: Large Scale Vault (120+ nodes across bounds)
  const { project: largeProj } = await api("/projects", "POST", {
    name: "[DEMO] Large Topology (120+ Entities)",
    description: "Tests zoom-aware label density, bounded 80/40/160 server projection, and Load Full Tree expansion.",
  });
  const { rows: [lRoot] } = await pool.query<{ id: string }>("SELECT id FROM project_nodes WHERE project_id = $1 AND parent_id IS NULL", [largeProj.id]);
  const clusters: string[] = [];
  for (let c = 0; c < 4; c++) {
    const { rows: [sub] } = await pool.query<{ id: string }>(
      "INSERT INTO project_nodes(user_id, project_id, parent_id, node_type, name) VALUES ($1, $2, $3, 'subsystem', $4) RETURNING id",
      [ownerId, largeProj.id, lRoot.id, `Subsystem-${c + 1}`],
    );
    clusters.push(sub.id);
    for (let f = 0; f < 21; f++) {
      await pool.query(
        "INSERT INTO project_nodes(user_id, project_id, parent_id, node_type, name, relative_path) VALUES ($1, $2, $3, 'file', $4, $5)",
        [ownerId, largeProj.id, sub.id, `mod-${c}-${f}.ts`, `src/sub-${c}/mod-${f}.ts`],
      );
    }
  }
  const lTasks: string[] = [];
  for (let i = 0; i < 42; i++) {
    const { rows: [t] } = await pool.query<{ id: string }>(
      "INSERT INTO tasks(user_id, project_id, title, status) VALUES ($1, $2, $3, $4) RETURNING id",
      [ownerId, largeProj.id, `Task #${i + 1}`, i % 5 === 0 ? "Blocked" : i % 3 === 0 ? "Done" : "Open"],
    );
    lTasks.push(t.id);
    if (i > 0) {
      await pool.query("INSERT INTO task_dependencies(task_id, depends_on_task_id) VALUES ($1, $2)", [t.id, lTasks[i - 1]]);
    }
  }

  // Vault 3: Empty Sandbox Vault
  const { project: emptyProj } = await api("/projects", "POST", {
    name: "[DEMO] Empty Vault Baseline",
    description: "Verifies clean empty-state messaging instead of silent blank canvas.",
  });

  return { mainProj, largeProj, emptyProj, blockedTaskId: taskFramerClient.id, specFreshId: specFresh.id };
}

async function main() {
  const captureOnly = process.argv.includes("--capture-screenshots");
  const portArgIdx = process.argv.indexOf("--port");
  const requestedPort = portArgIdx !== -1 ? Number(process.argv[portArgIdx + 1]) : 3005;

  const pgPort = await freePort();
  const tempRoot = fs.realpathSync(tmpdir());
  const fixtureDir = fs.mkdtempSync(path.join(tempRoot, "chatledger-obsidian-preview-"));
  const dataDir = path.join(fixtureDir, "data");
  const logFile = path.join(fixtureDir, "postgres.log");
  let pgStarted = false;

  const pgEnv = { ...process.env };
  delete pgEnv.PGDATABASE;
  delete pgEnv.PGHOST;
  delete pgEnv.PGPORT;
  delete pgEnv.PGUSER;

  const cleanup = async (pool?: import("pg").Pool, httpServer?: import("node:http").Server) => {
    httpServer?.closeAllConnections?.();
    await new Promise<void>((r) => (httpServer ? httpServer.close(() => r()) : r()));
    await pool?.end().catch(() => {});
    if (pgStarted) {
      try { execFileSync("pg_ctl", ["-D", dataDir, "-w", "-m", "fast", "stop"], { env: pgEnv, stdio: "ignore", windowsHide: true }); } catch {}
    }
    if (!fs.existsSync(path.join(dataDir, "postmaster.pid"))) {
      fs.rmSync(fixtureDir, { recursive: true, force: true });
    }
  };

  console.error("[preview] Starting disposable PostgreSQL cluster...");
  execFileSync("initdb", ["-D", dataDir, "-U", "postgres", "-A", "trust", "--encoding=UTF8", "--locale=C"], { env: pgEnv, stdio: "ignore", windowsHide: true });
  execFileSync("pg_ctl", ["-D", dataDir, "-l", logFile, "-o", `-h 127.0.0.1 -p ${pgPort}`, "-w", "start"], { env: pgEnv, stdio: "ignore", windowsHide: true });
  pgStarted = true;
  execFileSync("createdb", ["-h", "127.0.0.1", "-p", String(pgPort), "-U", "postgres", "chatledger_preview"], { env: pgEnv, stdio: "ignore", windowsHide: true });

  const token = randomBytes(32).toString("base64url");
  process.env.DOTENV_CONFIG_PATH = devNull;
  process.env.DATABASE_URL = `postgresql://postgres@127.0.0.1:${pgPort}/chatledger_preview`;
  process.env.CHATLEDGER_LOCAL_TOKEN = token;
  process.env.CHATLEDGER_OWNER_EMAIL = "preview-demo@chatledger.local";
  process.env.CHATLEDGER_OWNER_NAME = "Obsidian Preview Demo";

  const { pool } = await import("../services/api/src/db");
  const { runMigration } = await import("../services/api/src/run-migration");
  await runMigration({ pool, migrationsDir: path.resolve(__dirname, "../services/api/migrations") });

  const { rows: [owner] } = await pool.query<{ id: string }>(
    "INSERT INTO users(email, display_name) VALUES ($1, $2) RETURNING id",
    [process.env.CHATLEDGER_OWNER_EMAIL, process.env.CHATLEDGER_OWNER_NAME],
  );

  const { default: coreApp } = await import("../services/api/src/server");
  const previewApp = express();
  const previewDir = path.resolve(__dirname, "../services/api/public/preview");
  previewApp.get("/framer/preview", (_req, res) => {
    res.set({
      "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      "Cache-Control": "no-store",
    }).sendFile(path.join(previewDir, "preview.html"));
  });
  previewApp.get("/framer/preview.css", (_req, res) => {
    res.set("X-Content-Type-Options", "nosniff").sendFile(path.join(previewDir, "preview.css"));
  });
  previewApp.get("/framer/preview.js", (_req, res) => {
    res.set("X-Content-Type-Options", "nosniff").sendFile(path.join(previewDir, "preview.js"));
  });

  let defaultProjId = "";
  previewApp.get("/framer/preview-demo-info", (_req, res) => {
    res.set("Cache-Control", "no-store").json({ demo: true, token, projectId: defaultProjId });
  });
  previewApp.use(coreApp);

  const listenPort = captureOnly ? await freePort() : requestedPort;
  const server = previewApp.listen(listenPort, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${listenPort}`;

  console.error(`[preview] Seeding demo vaults against ${origin}...`);
  const seeded = await seedDemoData(origin, token, pool, owner.id);
  defaultProjId = seeded.mainProj.id;
  console.error("[preview] Demo vaults seeded.");

  if (!captureOnly) {
    console.log(`Obsidian Preview ready at ${origin}/framer/preview`);
    console.log(`Seeded demo vaults: main=${seeded.mainProj.id}, large=${seeded.largeProj.id}, empty=${seeded.emptyProj.id}`);
    process.on("SIGINT", async () => { await cleanup(pool, server); process.exit(0); });
    process.on("SIGTERM", async () => { await cleanup(pool, server); process.exit(0); });
    return;
  }

  // Capture multi-resolution real browser screenshots & performance timings
  const browserExe = resolveBrowserExecutable();
  assert.ok(browserExe, "Chrome/Edge executable not found for screenshot capture.");
  const artifactDir = "C:\\Users\\Aarush Tambe\\.gemini\\antigravity\\brain\\17ef0317-d6a2-418c-b4b1-6d4e871e382b";
  fs.mkdirSync(artifactDir, { recursive: true });

  const cdpPort = await freePort();
  const profileDir = path.join(fixtureDir, "chrome-profile");
  const chrome = spawn(browserExe, [
    "--headless=new", "--disable-gpu", `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${profileDir}`, "--window-size=1920,1080", "about:blank",
  ], { windowsHide: true, stdio: "ignore" });

  let cdp: CdpClient | undefined;
  try {
    let target: any;
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline) {
      try {
        const targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
        target = targets.find((t: any) => t.type === "page");
        if (target) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.ok(target, "Chrome CDP target unavailable");
    cdp = new CdpClient(target.webSocketDebuggerUrl);
    await cdp.connect();
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");

    const waitFor = async (expr: string) => {
      const end = Date.now() + 10_000;
      while (Date.now() < end) {
        if (await cdp!.eval(expr)) return;
        await new Promise((r) => setTimeout(r, 80));
      }
      throw new Error("Timed out waiting for: " + expr);
    };
    const snap = async (filename: string) => {
      const { data } = await cdp!.send("Page.captureScreenshot", { format: "png" });
      fs.writeFileSync(path.join(artifactDir, filename), Buffer.from(data, "base64"));
    };

    const interactions: Record<string, unknown> = {};

    // 1. 1440x900 captures & interactive verification
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const t0 = performance.now();
    await cdp.send("Page.navigate", { url: `${origin}/framer/preview` });
    await waitFor("document.querySelector('#conn-label')?.textContent?.includes('Demo Vault Connected') && document.querySelectorAll('#explorer-body .tree-item').length >= 5");
    await new Promise((r) => setTimeout(r, 600));
    const initialLoadMs = performance.now() - t0;

    // Verify inspector minimizes cleanly when nothing is selected
    const defaultRightWidth = await cdp.eval("document.querySelector('#right-sidebar').getBoundingClientRect().width");
    assert.equal(defaultRightWidth, 0, "Inspector should collapse automatically when no entity is selected");
    interactions.defaultInspectorCollapsed = true;

    // Verify Explorer collapse caret & responsive left sidebar resize
    const beforeRows = await cdp.eval("document.querySelectorAll('#explorer-body .tree-item').length");
    await cdp.eval("document.querySelectorAll('#explorer-body .tree-caret')[1]?.click()");
    await new Promise((r) => setTimeout(r, 80));
    const afterCaretRows = await cdp.eval("document.querySelectorAll('#explorer-body .tree-item').length");
    assert.ok(afterCaretRows < beforeRows, `Expected explorer branch collapse to reduce visible rows (${afterCaretRows} < ${beforeRows})`);
    await cdp.eval("document.querySelectorAll('#explorer-body .tree-caret')[1]?.click()");
    await new Promise((r) => setTimeout(r, 80));
    interactions.explorerCollapse = { beforeRows, afterCaretRows };

    await cdp.eval("document.documentElement.style.setProperty('--left-w', '336px')");
    const resizedLeftW = await cdp.eval("Math.round(document.querySelector('#left-sidebar').getBoundingClientRect().width)");
    assert.ok(resizedLeftW >= 330, `Left sidebar resize failed: ${resizedLeftW}`);
    await cdp.eval("document.documentElement.style.setProperty('--left-w', '298px')");
    interactions.resizedLeftW = resizedLeftW;

    await snap("obsidian-preview-graph-1440x900.png");

    // Verify relationship filter changes edge count deterministically
    const baseCounts = await cdp.eval("document.querySelector('#status-counts').textContent");
    await cdp.eval("document.querySelector('#btn-graph-settings').click(); document.querySelector('[data-rel=\"governs\"]').click();");
    await new Promise((r) => setTimeout(r, 100));
    const filteredCounts = await cdp.eval("document.querySelector('#status-counts').textContent");
    assert.notEqual(filteredCounts, baseCounts, "Relationship filter must alter visible edge count");
    await cdp.eval("document.querySelector('[data-rel=\"governs\"]').click(); document.querySelector('#btn-graph-settings').click();");
    interactions.relationshipFiltering = { baseCounts, filteredCounts };

    // Select Blocked Task to auto-open contextual inspector + backlinks + evidence
    const tSel0 = performance.now();
    await cdp.eval(`document.querySelector('[data-tab="tasks"]').click()`);
    await waitFor("document.querySelectorAll('#explorer-body .tree-item').length >= 4");
    await cdp.eval(`[...document.querySelectorAll('#explorer-body .tree-item')].find(b => b.textContent.includes('Blocked'))?.click()`);
    await waitFor("document.querySelector('#right-sidebar').getBoundingClientRect().width > 300 && document.querySelector('#inspector-content').textContent.includes('Backlinks') && document.querySelector('#inspector-content').textContent.includes('artifact')");
    await new Promise((r) => setTimeout(r, 250));
    const selectInspectorMs = performance.now() - tSel0;
    await snap("obsidian-preview-inspector-1440x900.png");

    // Search modal (Ctrl+K)
    await cdp.eval(`document.querySelector('#open-search-palette').click(); document.querySelector('#palette-input').value = 'freshness'; document.querySelector('#palette-input').dispatchEvent(new Event('input'));`);
    await waitFor("document.querySelectorAll('#palette-results li').length >= 1");
    await snap("obsidian-preview-search-1440x900.png");
    await cdp.eval("document.querySelector('#palette-close').click()");

    // Mind Map 1440x900 + verify collapse/expand & cross-links
    await cdp.eval(`document.querySelector('[data-tab="tree"]').click(); document.querySelector('#btn-mode-mindmap').click();`);
    await waitFor("document.querySelectorAll('#svg-mindmap .mm-node').length >= 10 && !document.querySelector('#svg-mindmap').hasAttribute('hidden')");
    const mmFullCount = await cdp.eval("document.querySelectorAll('#svg-mindmap .mm-node').length");
    await cdp.eval("document.querySelector('#btn-collapse-all').click()");
    await new Promise((r) => setTimeout(r, 120));
    const mmCollapsedCount = await cdp.eval("document.querySelectorAll('#svg-mindmap .mm-node').length");
    assert.ok(mmCollapsedCount < mmFullCount, `Expected Mind Map collapse to reduce card count (${mmCollapsedCount} < ${mmFullCount})`);
    await cdp.eval("document.querySelector('#btn-expand-all').click()");
    await new Promise((r) => setTimeout(r, 200));
    const mmXLinks = await cdp.eval("document.querySelectorAll('#svg-mindmap .mm-crosslink').length");
    assert.ok(mmXLinks >= 1, "Expected Mind Map to display cross-branch relationship arcs on focused entity");
    interactions.mindMap = { mmFullCount, mmCollapsedCount, mmXLinks };
    await snap("obsidian-preview-mindmap-1440x900.png");

    // 3D Explorer 1440x900 + real CDP pointer orbit drag & 3D canvas node picking
    await cdp.eval(`document.querySelector('#btn-mode-3d').click()`);
    await waitFor("!document.querySelector('#canvas-3d').hasAttribute('hidden')");
    const hudBefore = await cdp.eval("document.querySelector('#hud-3d').textContent");
    const box3d = await cdp.eval("document.querySelector('#canvas-3d').getBoundingClientRect().toJSON()");
    const cx = Math.round(box3d.left + box3d.width / 2);
    const cy = Math.round(box3d.top + box3d.height / 2);
    await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: cx, y: cy, button: "left", clickCount: 1 });
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: cx + 70, y: cy - 28, button: "left" });
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: cx + 70, y: cy - 28, button: "left", clickCount: 1 });
    await new Promise((r) => setTimeout(r, 150));
    const hudAfter = await cdp.eval("document.querySelector('#hud-3d').textContent");
    assert.notEqual(hudAfter, hudBefore, "3D pointer orbit drag must update yaw/pitch camera HUD");

    // Pick a different node (ADR-018) by clicking exact projected canvas pixel coordinates
    const pickTarget = await cdp.eval(`(() => {
      const r = document.querySelector('#canvas-3d').getBoundingClientRect();
      const dbg = window.__previewDebug();
      const adr = dbg.pts3d.find(p => p.id.startsWith('decision:') && p.id !== dbg.selectedId) || dbg.pts3d[0];
      return { x: Math.round(r.left + adr.x), y: Math.round(r.top + adr.y), expectedId: adr.id };
    })()`);
    await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: pickTarget.x, y: pickTarget.y, button: "left", clickCount: 1 });
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: pickTarget.x, y: pickTarget.y, button: "left", clickCount: 1 });
    await new Promise((r) => setTimeout(r, 150));
    const pickedAfterClick = await cdp.eval("window.__previewDebug().selectedId");
    assert.ok(pickedAfterClick && pickedAfterClick !== "null", "3D canvas pixel click must select a node");
    // Verify Escape minimizes inspector & clears selection cleanly, then test keyboard shortcut '2' -> '3'
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape" });
    await waitFor("document.querySelector('#right-sidebar').getBoundingClientRect().width === 0");
    interactions.inspectorClosedOnEscape = true;
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "2", code: "Digit2" });
    await waitFor("!document.querySelector('#svg-mindmap').hasAttribute('hidden')");
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "3", code: "Digit3" });
    await waitFor("!document.querySelector('#canvas-3d').hasAttribute('hidden')");
    await cdp.eval(`[...document.querySelectorAll('#explorer-body .tree-item')].find(b => b.textContent.includes('Core Graph'))?.click()`);
    await new Promise((r) => setTimeout(r, 200));
    await snap("obsidian-preview-3d-1440x900.png");
    interactions.orbit3d = { hudBefore, hudAfter, pickedAfterClick };

    // Empty Vault state 1440x900
    await cdp.eval(`document.querySelector('#btn-mode-graph').click()`);
    await cdp.eval(`(() => { const s = document.querySelector('#project-select'); s.value = ${JSON.stringify(seeded.emptyProj.id)}; s.dispatchEvent(new Event('change')); })()`);
    await waitFor("!document.querySelector('#state-overlay').hidden && document.querySelector('#state-title').textContent.includes('No engineering entities')");
    await new Promise((r) => setTimeout(r, 200));
    await snap("obsidian-preview-empty-1440x900.png");

    // Restore main vault for 1920x1080 captures
    await cdp.eval(`(() => { const s = document.querySelector('#project-select'); s.value = ${JSON.stringify(seeded.mainProj.id)}; s.dispatchEvent(new Event('change')); })()`);
    await waitFor("document.querySelector('#state-overlay').hidden && document.querySelectorAll('#explorer-body .tree-item').length >= 5");

    // 2. 1920x1080 captures
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });
    await cdp.eval(`document.querySelector('#btn-mode-graph').click(); document.querySelector('#btn-zoom-fit').click();`);
    await new Promise((r) => setTimeout(r, 350));
    await snap("obsidian-preview-graph-1920x1080.png");

    await cdp.eval(`document.querySelector('#btn-mode-mindmap').click(); document.querySelector('#btn-zoom-fit').click();`);
    await waitFor("document.querySelectorAll('#svg-mindmap .mm-node').length >= 10 && !document.querySelector('#svg-mindmap').hasAttribute('hidden')");
    await new Promise((r) => setTimeout(r, 250));
    await snap("obsidian-preview-mindmap-1920x1080.png");

    await cdp.eval(`document.querySelector('#btn-mode-3d').click(); document.querySelector('#btn-3d-iso').click();`);
    await new Promise((r) => setTimeout(r, 250));
    await snap("obsidian-preview-3d-1920x1080.png");

    // Switch back to graph (deselect so full cluster canvas shows) and test large 120+ graph at 1920x1080
    await cdp.eval(`document.querySelector('#btn-inspector-close')?.click(); document.querySelector('#btn-mode-graph').click()`);
    const tLarge0 = performance.now();
    await cdp.eval(`(() => { const s = document.querySelector('#project-select'); s.value = ${JSON.stringify(seeded.largeProj.id)}; s.dispatchEvent(new Event('change')); })()`);
    await waitFor("document.querySelector('#bounded-banner').hidden === false");
    await new Promise((r) => setTimeout(r, 500));
    const largeGraphMs = performance.now() - tLarge0;
    await snap("obsidian-preview-large-1920x1080.png");

    assert.equal(cdp.exceptions.length, 0, `Uncaught preview JS exceptions: ${cdp.exceptions.join("; ")}`);
    console.log(JSON.stringify({
      status: "ok",
      exceptions: cdp.exceptions.length,
      interactions,
      timingsMs: {
        initialLoadMs: Number(initialLoadMs.toFixed(1)),
        selectInspectorMs: Number(selectInspectorMs.toFixed(1)),
        largeGraphMs: Number(largeGraphMs.toFixed(1)),
      },
      screenshots: [
        "obsidian-preview-graph-1440x900.png",
        "obsidian-preview-inspector-1440x900.png",
        "obsidian-preview-search-1440x900.png",
        "obsidian-preview-mindmap-1440x900.png",
        "obsidian-preview-3d-1440x900.png",
        "obsidian-preview-empty-1440x900.png",
        "obsidian-preview-graph-1920x1080.png",
        "obsidian-preview-mindmap-1920x1080.png",
        "obsidian-preview-3d-1920x1080.png",
        "obsidian-preview-large-1920x1080.png",
      ],
    }));
  } finally {
    cdp?.close();
    chrome.kill("SIGKILL");
    await cleanup(pool, server);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
