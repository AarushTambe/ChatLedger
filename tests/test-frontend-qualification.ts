import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import { devNull, tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

function resolveBrowserExecutable(): string | undefined {
  const candidates = [
    process.env.CHATLEDGER_TEST_BROWSER,
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  ].filter((p): p is string => Boolean(p));
  return candidates.find((p) => fs.existsSync(p));
}

async function loopbackPort(): Promise<number> {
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
      if (msg.method === "Runtime.exceptionThrown") {
        this.exceptions.push(JSON.stringify(msg.params));
      }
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

test("frontend workspace qualification against disposable PostgreSQL", { timeout: 60_000 }, async (t) => {
  const browserExe = resolveBrowserExecutable();
  if (!browserExe) {
    t.skip("No Chrome/Edge executable found; set CHATLEDGER_TEST_BROWSER to run browser qualification.");
    return;
  }
  const data = process.env.CHATLEDGER_TEST_DATA_DIR;
  assert.ok(data && process.env.DATABASE_URL, "Provide an explicit disposable PostgreSQL fixture.");
  const tempRoot = fs.realpathSync(process.env.CHATLEDGER_TEST_TEMP_ROOT ?? tmpdir());
  assert.match(path.relative(tempRoot, fs.realpathSync(data)), /^chatledger-postgres-fixture-[0-9a-f]{32}[\\/]data$/);
  process.env.DOTENV_CONFIG_PATH = devNull;

  const { pool } = await import("../services/api/src/db");
  t.after(() => pool.end());

  const token = randomBytes(32).toString("base64url");
  process.env.CHATLEDGER_LOCAL_TOKEN = token;
  process.env.CHATLEDGER_OWNER_EMAIL = "fe-reg-" + randomBytes(8).toString("hex") + "@fixture.invalid";
  process.env.CHATLEDGER_OWNER_NAME = "Frontend Regression Owner";

  await pool.query(
    "INSERT INTO users(email, display_name) VALUES ($1, $2)",
    [process.env.CHATLEDGER_OWNER_EMAIL, process.env.CHATLEDGER_OWNER_NAME],
  );

  const { default: app } = await import("../services/api/src/server");
  let server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const apiPort = (server.address() as net.AddressInfo).port;
  const origin = `http://127.0.0.1:${apiPort}`;
  const apiBase = `${origin}/framer/v1`;
  const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

  const chromeProfile = fs.mkdtempSync(path.join(tempRoot, "chatledger-chrome-reg-"));
  const cdpPort = await loopbackPort();
  let chrome: ReturnType<typeof spawn> | undefined;
  let cdp: CdpClient | undefined;

  t.after(async () => {
    cdp?.close();
    if (chrome && chrome.exitCode === null) {
      chrome.kill("SIGKILL");
      await once(chrome, "close").catch(() => {});
    }
    server.closeAllConnections?.();
    await new Promise<void>((r) => server.close(() => r())).catch(() => {});
    try { fs.rmSync(chromeProfile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  });

  // Seed Showcase Project A (with XSS test strings), Empty Project B, and Large Project C (86+ nodes, 45 tasks, >160 deps)
  const { project: projA } = await (await fetch(`${apiBase}/projects`, {
    method: "POST", headers: auth,
    body: JSON.stringify({ name: "Alpha Intelligence <img src=x onerror=window.__xss=1>", description: "Showcase project" }),
  })).json();
  const { project: projB } = await (await fetch(`${apiBase}/projects`, {
    method: "POST", headers: auth,
    body: JSON.stringify({ name: "Empty Beta Project", description: "Empty project check" }),
  })).json();
  const { node: servicesFolder } = await (await fetch(`${apiBase}/projects/${projA.id}/nodes`, {
    method: "POST", headers: auth,
    body: JSON.stringify({ nodeType: "folder", name: "services" }),
  })).json();
  const { node: engineFile } = await (await fetch(`${apiBase}/projects/${projA.id}/nodes`, {
    method: "POST", headers: auth,
    body: JSON.stringify({ parentId: servicesFolder.id, nodeType: "file", name: "engine.ts", relativePath: "services/engine.ts", lifecycleState: "present" }),
  })).json();
  const { task: t1 } = await (await fetch(`${apiBase}/projects/${projA.id}/tasks`, {
    method: "POST", headers: auth,
    body: JSON.stringify({ title: "Core Schema Ready", priority: "high" }),
  })).json();
  const { task: t2 } = await (await fetch(`${apiBase}/projects/${projA.id}/tasks`, {
    method: "POST", headers: auth,
    body: JSON.stringify({ title: "Build Mind Map <script>window.__xss=2</script>", acceptanceCriteria: "2D expandable + 3D explorer", priority: "urgent" }),
  })).json();

  await fetch(`${apiBase}/projects/${projA.id}/tasks/${t2.id}/status`, {
    method: "PATCH", headers: { ...auth, "Idempotency-Key": "fe-reg-status-0001" },
    body: JSON.stringify({ expectedVersion: 1, status: "Blocked" }),
  });
  await fetch(`${apiBase}/projects/${projA.id}/tasks/${t2.id}/dependencies`, {
    method: "POST", headers: auth, body: JSON.stringify({ dependsOnTaskId: t1.id }),
  });
  await fetch(`${apiBase}/projects/${projA.id}/tasks/${t2.id}/nodes`, {
    method: "POST", headers: auth, body: JSON.stringify({ nodeId: engineFile.id, relationship: "target" }),
  });
  await fetch(`${apiBase}/projects/${projA.id}/decisions`, {
    method: "POST", headers: auth,
    body: JSON.stringify({ title: "Use SVG 2D expandable mind map", rationale: "Deterministic layout and legible labels", taskId: t2.id }),
  });

  const repoId = randomUUID();
  const { selectionId } = await (await fetch(`${apiBase}/projects/${projA.id}/repositories/${repoId}/observations`, {
    method: "POST", headers: auth,
    body: JSON.stringify({
      schemaVersion: 1, revision: "a".repeat(64), capturedAt: new Date().toISOString(), partial: false, inspectedFiles: 1, root: "repository",
      nodes: [
        { id: "repository", kind: "repository", label: "alpha" },
        { id: "folder:services", kind: "folder", label: "services", source: { path: "services" } },
        { id: "file:services/engine.ts", kind: "file", label: "engine.ts", source: { path: "services/engine.ts", contentHash: "b".repeat(64) } },
      ],
      edges: [
        { from: "repository", to: "folder:services", relation: "contains", provenance: "observed", source: { path: "services" } },
        { from: "folder:services", to: "file:services/engine.ts", relation: "contains", provenance: "observed", source: { path: "services/engine.ts", contentHash: "b".repeat(64) } },
      ],
    }),
  })).json();
  await fetch(`${apiBase}/projects/${projA.id}/repositories/${repoId}/task-links`, {
    method: "POST", headers: auth,
    body: JSON.stringify({ taskId: t2.id, selectionId, nodeId: "file:services/engine.ts", relation: "affects", evidence: { kind: "explicit", note: "Target engine file" } }),
  });
  const { revision } = await (await fetch(`${apiBase}/projects/${projA.id}/checkpoints`, {
    method: "POST", headers: { Authorization: `Bearer ${token}` },
  })).json();
  const t2Ctx = await (await fetch(`${apiBase}/projects/${projA.id}/tasks/${t2.id}/context`, {
    headers: { Authorization: `Bearer ${token}` },
  })).json();
  await fetch(`${apiBase}/projects/${projA.id}/tasks/${t2.id}/run-evidence`, {
    method: "POST", headers: auth,
    body: JSON.stringify({
      runId: randomUUID(), mode: "managed-local-verified", outcome: "completed",
      checkpointRevision: revision, artifactSha256: "2".repeat(64), sourceSha256: "3".repeat(64), candidateSha256: "4".repeat(64), testSha256: "5".repeat(64),
      reviewContextRevision: t2Ctx.graph.reviewContextRevision,
      reviewContextAlgorithm: "review-context:v2",
    }),
  });

  const { project: projC } = await (await fetch(`${apiBase}/projects`, {
    method: "POST", headers: auth, body: JSON.stringify({ name: "Large Scale Project", description: "86+ nodes, 45+ tasks, >160 deps" }),
  })).json();
  const { rows: [cRoot] } = await pool.query<{ id: string }>("SELECT id FROM project_nodes WHERE project_id = $1 AND parent_id IS NULL", [projC.id]);
  const { rows: [cOwner] } = await pool.query<{ user_id: string }>("SELECT user_id FROM projects WHERE id = $1", [projC.id]);
  for (let i = 0; i < 86; i++) {
    await pool.query(
      "INSERT INTO project_nodes(user_id, project_id, parent_id, node_type, name, relative_path) VALUES ($1, $2, $3, 'file', $4, $5)",
      [cOwner.user_id, projC.id, cRoot.id, `module-${i}.ts`, `src/module-${i}.ts`],
    );
  }
  const cTaskIds: string[] = [];
  for (let i = 0; i < 45; i++) {
    const { rows: [tr] } = await pool.query<{ id: string }>(
      "INSERT INTO tasks(user_id, project_id, title, updated_at) VALUES ($1, $2, $3, now() + $4 * interval '1 second') RETURNING id",
      [cOwner.user_id, projC.id, `Large Task ${i}`, i],
    );
    cTaskIds.push(tr.id);
  }
  for (let i = 1; i < 45; i++) {
    for (let j = 0; j < Math.min(4, i); j++) {
      await pool.query("INSERT INTO task_dependencies(task_id, depends_on_task_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [cTaskIds[i], cTaskIds[j]]);
    }
  }

  chrome = spawn(browserExe, [
    "--headless=new", "--disable-gpu", `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${chromeProfile}`, "--window-size=1440,1150", "about:blank",
  ], { windowsHide: true, stdio: "ignore" });

  let pageTarget: any;
  const deadline = Date.now() + 12_000;
  while (Date.now() < deadline) {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
      pageTarget = targets.find((item: any) => item.type === "page");
      if (pageTarget) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.ok(pageTarget, "Headless browser CDP did not start in time.");

  cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
  await cdp.connect();
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");

  async function waitFor(expr: string) {
    const end = Date.now() + 8_000;
    while (Date.now() < end) {
      if (await cdp!.eval(expr)) return;
      await new Promise((r) => setTimeout(r, 80));
    }
    throw new Error("Timed out waiting for: " + expr);
  }

  await cdp.send("Page.navigate", { url: `${origin}/framer/graph` });
  await waitFor("!!document.querySelector('#load')");
  await cdp.eval(`
    document.querySelector('#project').value = ${JSON.stringify(projA.id)};
    document.querySelector('#token').value = ${JSON.stringify(token)};
    document.querySelector('#load button.primary').click();
  `);
  await waitFor("document.querySelectorAll('#map-2d .node-card').length >= 5 && document.querySelectorAll('#project-select option').length >= 4");
  assert.equal(await cdp.eval("window.__xss"), undefined);

  await cdp.eval(`document.querySelector('#map-2d .node-card[data-node-id="task:${t2.id}"] rect').dispatchEvent(new MouseEvent('click', { bubbles: true }))`);
  await waitFor("document.querySelectorAll('#task-context-details li').length >= 3 && document.querySelectorAll('#run-evidence-list li').length === 1");
  assert.ok((await cdp.eval("document.querySelector('#breadcrumb').textContent")).includes("Build Mind Map"));

  const beforeCollapseCount = await cdp.eval("document.querySelectorAll('#map-2d .node-card').length");
  await cdp.eval(`document.querySelector('#map-2d .node-card[data-node-id="node:${servicesFolder.id}"] .toggle-btn').dispatchEvent(new MouseEvent('click', { bubbles: true }))`);
  assert.equal(await cdp.eval("document.querySelectorAll('#map-2d .node-card').length"), beforeCollapseCount - 1);
  await cdp.eval(`document.querySelector('#map-2d .node-card[data-node-id="node:${servicesFolder.id}"] .toggle-btn').dispatchEvent(new MouseEvent('click', { bubbles: true }))`);
  assert.equal(await cdp.eval("document.querySelectorAll('#map-2d .node-card').length"), beforeCollapseCount);

  await cdp.eval("document.querySelector('#filter-status').value = 'Blocked'; document.querySelector('#filter-status').dispatchEvent(new Event('change'));");
  assert.equal(await cdp.eval("document.querySelector('#visible-count').textContent"), "1");
  await cdp.eval("document.querySelector('#clear-filters').click()");
  assert.ok(Number(await cdp.eval("document.querySelector('#visible-count').textContent")) >= 5);

  // Activity + canonical graph + decisions + evidence refresh & deduplication without resetting viewport/collapsed state
  await cdp.eval(`document.querySelector('#map-2d .node-card[data-node-id="node:${servicesFolder.id}"] .toggle-btn').dispatchEvent(new MouseEvent('click', { bubbles: true }))`);
  assert.equal(await cdp.eval("document.querySelectorAll('#map-2d .node-card').length"), beforeCollapseCount - 1);
  await cdp.eval("document.querySelector('#map-2d').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))");
  const savedTransform = await cdp.eval("document.querySelector('#viewport-2d').getAttribute('transform')");
  const initialActivityCount = await cdp.eval("document.querySelectorAll('#activity-list li').length");
  const revisionBeforePoll = await cdp.eval("document.querySelector('#status').textContent");

  // Unchanged revision poll leaves status & transform untouched
  const prevRefreshTime = await cdp.eval("document.querySelector('#activity-refresh-time').textContent");
  await cdp.eval("document.querySelector('#activity-refresh').click()");
  await waitFor(`document.querySelector('#activity-refresh-time').textContent !== ${JSON.stringify(prevRefreshTime)}`);
  assert.equal(await cdp.eval("document.querySelector('#status').textContent"), revisionBeforePoll);
  assert.equal(await cdp.eval("document.querySelector('#viewport-2d').getAttribute('transform')"), savedTransform);

  // Mutate canonical task status, add decision & milestone, then refresh -> canonical graph, decisions, context & activity sync while preserving collapsed branch & viewport
  await fetch(`${apiBase}/projects/${projA.id}/tasks/${t2.id}/status`, {
    method: "PATCH", headers: { ...auth, "Idempotency-Key": "fe-reg-status-0002" },
    body: JSON.stringify({ expectedVersion: 2, status: "In Progress" }),
  });
  await fetch(`${apiBase}/projects/${projA.id}/decisions`, {
    method: "POST", headers: auth,
    body: JSON.stringify({ title: "Live sync verified", rationale: "Preserve camera and branches", taskId: t2.id }),
  });
  await fetch(`${apiBase}/projects/${projA.id}/conversations`, {
    method: "POST", headers: auth,
    body: JSON.stringify({
      title: "XSS <img src=x onerror=\"window.__xss=3\">",
      source: "framer",
      externalRef: "fe-conv-001",
      summary: "Untrusted summary check",
      summaryOrigin: "ai-generated",
      provenance: "framer-supplied",
      taskId: t2.id,
    }),
  });
  await fetch(`${apiBase}/projects/${projA.id}/tasks/${t2.id}/milestones`, {
    method: "POST", headers: { ...auth, "Idempotency-Key": "fe-reg-milestone-1" },
    body: JSON.stringify({ milestone: "Frontend regression check", kind: "verification" }),
  });

  await cdp.eval("document.querySelector('#activity-refresh').click()");
  await waitFor("document.querySelectorAll('#decisions-list li').length === 2 && document.querySelectorAll('#conversations-list li').length === 1 && document.querySelector('#task-context-status').textContent.includes('In Progress (v3)') && document.querySelector('#task-context-status').textContent.includes('review ')");
  assert.equal(await cdp.eval("window.__xss"), undefined);
  assert.notEqual(await cdp.eval("document.querySelector('#status').textContent"), revisionBeforePoll);
  assert.equal(await cdp.eval("document.querySelector('#viewport-2d').getAttribute('transform')"), savedTransform);
  assert.equal(await cdp.eval("document.querySelectorAll('#map-2d .node-card').length"), beforeCollapseCount - 1);

  // Backlog > 2 pages (34 new milestone events) bridges cursor without gaps or duplicates.
  for (let i = 0; i < 34; i++) {
    const msBurst = await fetch(`${apiBase}/projects/${projA.id}/tasks/${t2.id}/milestones`, {
      method: "POST",
      headers: { ...auth, "Idempotency-Key": `fe-burst-ms-${String(i).padStart(4, "0")}` },
      body: JSON.stringify({ milestone: `Burst-${String(i).padStart(2, "0")}`, kind: "verification" }),
    });
    assert.equal(msBurst.status, 201);
  }
  await cdp.eval("document.querySelector('#activity-refresh').click()");
  await waitFor("document.querySelector('#activity-list li')?.textContent?.includes('Burst-33')");
  const burstTexts = await cdp.eval("[...document.querySelectorAll('#activity-list li')].map(li => li.textContent)");
  assert.equal(burstTexts.length, 50);
  assert.ok(burstTexts.some((t: string) => t.includes("Burst-33")));
  assert.ok(burstTexts.some((t: string) => t.includes("Burst-00")));
  assert.equal(new Set(burstTexts).size, burstTexts.length);

  // Duplicate poll does not duplicate activity rows
  const countAfterSync = await cdp.eval("document.querySelectorAll('#activity-list li').length");
  assert.ok(countAfterSync >= initialActivityCount + 3);
  await cdp.eval("document.querySelector('#activity-refresh').click()");
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(await cdp.eval("document.querySelectorAll('#activity-list li').length"), countAfterSync);

  // Expand branch back before 3D switch
  await cdp.eval(`document.querySelector('#map-2d .node-card[data-node-id="node:${servicesFolder.id}"] .toggle-btn').dispatchEvent(new MouseEvent('click', { bubbles: true }))`);
  assert.equal(await cdp.eval("document.querySelectorAll('#map-2d .node-card').length"), beforeCollapseCount);

  await cdp.eval("document.querySelector('#mode-3d').click()");
  assert.equal(await cdp.eval("document.querySelector('#map').hidden"), false);
  assert.ok((await cdp.eval("document.querySelector('#inspector').textContent")).includes("Build Mind Map"));
  await cdp.eval("document.querySelector('#mode-2d').click()");

  server.closeAllConnections?.();
  await new Promise<void>((r) => server.close(() => r()));
  await cdp.eval("document.querySelector('#activity-refresh').click()");
  await waitFor("document.querySelector('#activity-conn-badge').textContent.includes('Disconnected') && !document.querySelector('#activity-reconnect').hidden");

  server = app.listen(apiPort, "127.0.0.1");
  await once(server, "listening");
  await cdp.eval("document.querySelector('#activity-reconnect').click()");
  await waitFor("document.querySelector('#activity-conn-badge').textContent.includes('Connected') && document.querySelector('#activity-reconnect').hidden");

  await cdp.eval(`(() => { const s = document.querySelector('#project-select'); s.value = ${JSON.stringify(projB.id)}; s.dispatchEvent(new Event('change')); })()`);
  await waitFor("document.querySelector('#status').textContent.includes('2 nodes') && document.querySelectorAll('#decisions-list li').length === 0");
  assert.equal(await cdp.eval("document.querySelector('#run-evidence').hidden"), true);

  await cdp.eval(`(() => { const s = document.querySelector('#project-select'); s.value = ${JSON.stringify(projC.id)}; s.dispatchEvent(new Event('change')); })()`);
  await waitFor("document.querySelector('#partial-badge').hidden === false && document.querySelectorAll('#map-2d .node-card').length > 0");
  await cdp.eval("document.querySelector('#load-full-tree').click()");
  await waitFor("document.querySelector('#status').textContent.includes('Expanded full hierarchy view')");

  // Gate 4: Search panel queries backend knowledge search and displays bounded results cleanly
  await cdp.eval(`(() => { const s = document.querySelector('#project-select'); s.value = ${JSON.stringify(projA.id)}; s.dispatchEvent(new Event('change')); })()`);
  await waitFor("document.querySelectorAll('#map-2d .node-card').length >= 5");
  await cdp.eval(`document.querySelector('#search').value = 'Live'; document.querySelector('#jump').click();`);
  await waitFor("document.querySelector('#search-panel').hidden === false && document.querySelectorAll('#search-results li').length >= 1");

  const { rows: [t2Db] } = await pool.query("SELECT status, version FROM tasks WHERE id = $1", [t2.id]);
  assert.deepEqual(t2Db, { status: "In Progress", version: 3 });
  assert.equal(cdp.exceptions.length, 0);
});
