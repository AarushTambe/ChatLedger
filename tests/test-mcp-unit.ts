import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig, type Config } from "../services/mcp/src/client";
import { checkpointFrom } from "../services/mcp/src/hook";
import { createMcpServer, fit, idempotencyKey, instructionsFor, normalizeFolder, renderNote, startupBriefing } from "../services/mcp/src/server";

const TOKEN = randomBytes(32).toString("base64url");
const FAKE_DB_URL = "postgresql://fixture:" + randomBytes(16).toString("hex") + "@127.0.0.1:1/postgres";
const ORIGIN = "http://127.0.0.1:45678";
const home = mkdtempSync(path.join(tmpdir(), "chatledger-mcp-unit-"));
test.after(() => rmSync(home, { recursive: true, force: true }));
const cfg: Config = { origin: ORIGIN, token: TOKEN, home };
const P = randomUUID();
const T = randomUUID();
const CHAT = randomUUID();

type Route = (url: URL, init: RequestInit) => Response | Promise<Response>;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const healthy: Route = (url) => {
  if (url.pathname.endsWith("/readiness")) return json(200, { schemaVersion: 1, ready: true, missingMigrations: [] });
  // The session's chat, its task links and notes.
  if (url.pathname.endsWith(`/projects/${P}/conversations`)) return json(201, { conversation: { id: CHAT } });
  if (/\/conversations\/[^/]+\/(tasks|notes)$/.test(url.pathname)) return json(201, { linked: true, note: { id: randomUUID() } });
  if (url.pathname.endsWith("/capabilities")) {
    return json(200, { features: { tasks: true, decisions: true, conversations: true, search: true, executionAttempts: true } });
  }
  return json(500, { error: "unrouted" });
};

const calls: { url: URL; init: RequestInit }[] = [];
const captured: string[] = [];
function mockFetch(route: Route) {
  calls.length = 0;
  globalThis.fetch = (async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    // Guard: tests must never reach a real ChatLedger (owner services run on 3002/3003).
    assert.equal(url.origin, ORIGIN);
    calls.push({ url, init });
    const special = await route(url, init);
    return special.status === 500 && (await special.clone().json()).error === "unrouted" ? healthy(url, init) : special;
  }) as typeof fetch;
}

async function call(name: string, args: Record<string, unknown>, config = cfg, pin?: string, server = createMcpServer(config, pin, { folder: home })) {
  const { callTool } = server;
  const result = await callTool(name, args);
  const text = result.content[0].text;
  captured.push(text);
  return { text, isError: Boolean((result as { isError?: boolean }).isError) };
}

const unrouted = () => json(500, { error: "unrouted" });
const writes: string[] = [];
const originalStdout = process.stdout.write.bind(process.stdout);
const originalStderr = process.stderr.write.bind(process.stderr);
test.before(() => {
  process.env.DATABASE_URL ??= FAKE_DB_URL;
  process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    writes.push(String(chunk));
    return (originalStdout as (...a: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    writes.push(String(chunk));
    return (originalStderr as (...a: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stderr.write;
});

test("schemas reject unknown fields, bad UUIDs and oversized strings without calling the API", async () => {
  mockFetch(unrouted);
  const cases: [string, Record<string, unknown>, RegExp][] = [
    ["list_tasks", { project_id: P, extra: 1 }, /^Invalid input: extra: unknown field$/],
    ["task_context", { project_id: "not-a-uuid", task_id: T }, /^Invalid input: project_id: must be a lowercase UUID$/],
    ["task_context", { project_id: P, task_id: T.toUpperCase() }, /^Invalid input: task_id: must be a lowercase UUID$/],
    ["create_task", { project_id: P, title: "x".repeat(241) }, /^Invalid input: title: must be at most 240 characters$/],
    ["create_task", { project_id: P, title: "   " }, /^Invalid input: title: must not be empty$/],
    ["search", { project_id: P, query: "q".repeat(201) }, /^Invalid input: query: must be at most 200 characters$/],
    ["set_task_status", { project_id: P, task_id: T, status: "Finished", expected_version: 1 }, /^Invalid input: status: must be one of/],
    ["set_task_status", { project_id: P, task_id: T, status: "Done", expected_version: 0 }, /^Invalid input: expected_version: must be >= 1$/],
    ["set_task_status", { project_id: P, task_id: T, status: "Done" }, /^Invalid input: expected_version: required$/],
    ["record_decision", { project_id: P, title: "t", operation_key: "short" }, /^Invalid input: operation_key: has an invalid format$/],
    ["create_project", { name: "n".repeat(161) }, /^Invalid input: name: must be at most 160 characters$/],
    ["record_decision", { project_id: P, title: "t", status: "superseded" }, /^Invalid input: status: must be one of proposed, accepted$/],
  ];
  for (const [name, args, expected] of cases) {
    const result = await call(name, args);
    assert.ok(result.isError, name);
    assert.match(result.text, expected);
  }
  assert.equal(calls.length, 0);
});

test("every error condition produces its one-line message", async () => {
  const cases: [string, Route, string, Record<string, unknown>, RegExp][] = [
    ["unreachable", () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }); },
      "list_projects", {}, new RegExp(`^ChatLedger API not reachable at ${ORIGIN}\\. Start it with: npm run dev:api$`)],
    ["401", () => json(401, { error: "Authentication required." }),
      "list_projects", {}, /^ChatLedger rejected the token\. Set CHATLEDGER_LOCAL_TOKEN to the value in .+\.env\.$/],
    ["403", () => json(403, { error: "Direct IPv4 loopback access is required." }),
      "list_projects", {}, /^ChatLedger only accepts direct loopback calls; use http:\/\/127\.0\.0\.1:45678\.$/],
    ["not ready", (u) => u.pathname.endsWith("/readiness")
      ? json(503, { schemaVersion: 1, ready: false, code: "MIGRATIONS_MISSING", missingMigrations: ["012_a", "013_b"] }) : unrouted(),
      "list_projects", {}, /^ChatLedger database is missing migrations: 012_a, 013_b\. Run: npm run db:migrate$/],
    ["404 task", (u) => u.pathname.includes("/context") ? json(404, { error: "Task not found." }) : unrouted(),
      "task_context", { project_id: P, task_id: T }, /^Task not found in this project\.$/],
    ["404 project", (u) => u.pathname.includes("/tasks") ? json(404, { error: "Project not found." }) : unrouted(),
      "list_tasks", { project_id: P }, /^Project not found\.$/],
    ["409 version", (u, init) => init.method === "PATCH"
      ? json(409, { error: "Task version conflict: reload the task before updating it." })
      : u.pathname.endsWith(`/tasks/${T}`) ? json(200, { task: { id: T, version: 7 } }) : unrouted(),
      "set_task_status", { project_id: P, task_id: T, status: "Done", expected_version: 3 },
      /^Task changed \(now version 7\)\. Call task_context and retry with expected_version 7\.$/],
    ["409 key", (u, init) => init.method === "POST" && u.pathname.endsWith("/decisions") ? json(409, { error: "Idempotency-Key conflict." }) : unrouted(),
      "record_decision", { project_id: P, title: "t", operation_key: "k".repeat(20) },
      /^This operation_key was already used with different arguments\.$/],
    ["400", (u, init) => init.method === "POST" && u.pathname.endsWith(`/projects/${P}/tasks`) ? json(400, { error: "Non-empty task title (<=240 chars) is required." }) : unrouted(),
      "create_task", { project_id: P, title: "ok" }, /^Invalid input: request: Non-empty task title/],
    ["503 busy", (u, init) => init.method === "POST" && u.pathname.endsWith(`/projects/${P}/tasks`) ? json(503, { error: "Project graph is busy; retry shortly." }) : unrouted(),
      "create_task", { project_id: P, title: "ok" }, /^ChatLedger is busy; retry shortly\.$/],
  ];
  for (const [label, route, name, args, expected] of cases) {
    mockFetch(route);
    const result = await call(name, args);
    assert.ok(result.isError, label);
    assert.match(result.text, expected, label);
    assert.ok(!result.text.includes("\n"), `${label} is one line`);
  }
});

test("503 is retried once for reads and keyed writes, never for 4xx", async () => {
  let posts = 0;
  mockFetch((u, init) => {
    if (init.method !== "POST" || !u.pathname.endsWith(`/projects/${P}/tasks`)) return unrouted();
    posts++;
    return posts === 1 ? json(503, { error: "busy" }) : json(201, { task: { id: T, title: "ok", status: "Open", priority: "medium", version: 1 } });
  });
  const ok = await call("create_task", { project_id: P, title: "ok" });
  assert.ok(!ok.isError);
  assert.equal(posts, 2);
  let gets = 0;
  mockFetch((u) => u.pathname.includes("/tasks") ? (gets++, json(400, { error: "bad" })) : unrouted());
  await call("list_tasks", { project_id: P });
  assert.equal(gets, 1);
});

test("idempotency keys are deterministic, distinct per arguments and well-formed", async () => {
  const a = idempotencyKey("create_task", { project_id: P, title: "x", priority: "low" });
  const b = idempotencyKey("create_task", { priority: "low", title: "x", project_id: P });
  const c = idempotencyKey("create_task", { project_id: P, title: "y", priority: "low" });
  const d = idempotencyKey("record_decision", { project_id: P, title: "x", priority: "low" });
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.notEqual(a, d);
  for (const key of [a, c, d]) assert.match(key, /^[A-Za-z0-9_-]{16,128}$/);

  const sent: string[] = [];
  mockFetch((u, init) => {
    if (init.method !== "POST" || !u.pathname.endsWith(`/projects/${P}/tasks`)) return unrouted();
    sent.push((init.headers as Record<string, string>)["Idempotency-Key"]);
    return json(201, { task: { id: T, title: "x", status: "Open", priority: "low", version: 1 } });
  });
  const session = createMcpServer(cfg, undefined, { folder: home });
  await call("create_task", { project_id: P, title: "x", priority: "low" }, cfg, undefined, session);
  await call("create_task", { project_id: P, title: "x", priority: "low" }, cfg, undefined, session);
  await call("create_task", { project_id: P, title: "x", priority: "low", operation_key: "my-own-key-123456" }, cfg, undefined, session);
  await call("create_task", { project_id: P, title: "x", priority: "low" });
  assert.equal(sent[0], sent[1], "a retry in the same chat reuses its key");
  assert.equal(sent[2], "my-own-key-123456");
  assert.notEqual(sent[3], sent[0], "another chat records its own write");
  assert.match(sent[0], /^[A-Za-z0-9_-]{16,128}$/);
});

test("record_decision is stored as proposed unless the caller says accepted", async () => {
  const bodies: { status: string; conversationId?: string }[] = [];
  mockFetch((u, init) => {
    if (init.method !== "POST" || !u.pathname.endsWith("/decisions")) return unrouted();
    const body = JSON.parse(String(init.body));
    bodies.push(body);
    return json(201, { decision: { id: T, title: body.title, status: body.status, taskId: null } });
  });
  await call("record_decision", { project_id: P, title: "a" });
  await call("record_decision", { project_id: P, title: "b", status: "accepted" });
  assert.deepEqual(bodies.map((b) => b.status), ["proposed", "accepted"]);
  assert.ok(bodies.every((b) => b.conversationId === CHAT), "decisions are linked to the session's chat");
});

test("results over 16 KiB are truncated with next_offset or next_cursor", async () => {
  const items = Array.from({ length: 20 }, (_, i) => ({ id: randomUUID(), title: "t".repeat(240) + i, status: "Open", priority: "low", version: 1, description: "d".repeat(4000) }));
  mockFetch((u) => u.pathname.endsWith("/tasks") ? json(200, { items, total: 100, nextOffset: 60 }) : unrouted());
  const small = await call("list_tasks", { project_id: P, offset: 40 });
  assert.ok(!small.isError);
  assert.ok(!JSON.parse(small.text).truncated, "compact task fields keep 20 tasks under the cap");

  const big = { items: Array.from({ length: 30 }, (_, i) => ({ id: i, snippet: "s".repeat(1000) })), next_offset: 70 };
  const trimmed = JSON.parse(fit(big, 40));
  assert.equal(trimmed.truncated, true);
  assert.equal(trimmed.next_offset, 40 + trimmed.items.length);
  assert.ok(Buffer.byteLength(fit(big, 40)) <= 16 * 1024);
  const cursorPage = JSON.parse(fit({ items: big.items, next_cursor: "abc" }));
  assert.equal(cursorPage.truncated, true);
  assert.equal(cursorPage.next_cursor, "abc");
  const blob = JSON.parse(fit({ huge: "x".repeat(20000) }));
  assert.equal(blob.truncated, true);
});

test("non-loopback origins are rejected before any request", async () => {
  mockFetch(unrouted);
  for (const origin of ["http://localhost:3002", "https://127.0.0.1:3002", "http://10.0.0.5:3002", "http://127.0.0.1:3002/x", "http://127.0.0.1:0", "http://127.0.0.1.evil:3002"]) {
    const config = loadConfig({ CHATLEDGER_HOME: home, CHATLEDGER_ORIGIN: origin, CHATLEDGER_LOCAL_TOKEN: TOKEN });
    assert.match(config.error ?? "", /must be http:\/\/127\.0\.0\.1:<port>/, origin);
    const result = await call("list_projects", {}, config);
    assert.ok(result.isError);
  }
  assert.equal(calls.length, 0);
});

test(".env fallback reads only the origin and token keys", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "chatledger-mcp-env-"));
  writeFileSync(path.join(dir, ".env"), `DATABASE_URL=${FAKE_DB_URL}\nCHATLEDGER_LOCAL_TOKEN="${TOKEN}"\nCHATLEDGER_ORIGIN=http://127.0.0.1:45678\n`);
  const config = loadConfig({ CHATLEDGER_HOME: dir });
  assert.deepEqual(Object.keys(config).sort(), ["home", "origin", "token"]);
  assert.equal(config.token, TOKEN);
  assert.equal(config.origin, ORIGIN);
  assert.ok(!JSON.stringify(config).includes(FAKE_DB_URL));
  writeFileSync(path.join(dir, ".env"), `PORT=4567
CHATLEDGER_LOCAL_TOKEN=${TOKEN}
`);
  assert.equal(loadConfig({ CHATLEDGER_HOME: dir }).origin, "http://127.0.0.1:4567");
  rmSync(dir, { recursive: true, force: true });
  const empty = loadConfig({ CHATLEDGER_HOME: home });
  assert.match(empty.error ?? "", /^ChatLedger token not found/);
});

test("without project_id, tools use the project linked to the working folder", async () => {
  mockFetch((u) => u.pathname.endsWith("/folder-project") ? json(404, { error: "No project is linked to this folder." }) : unrouted());
  const missing = await call("project_context", {});
  assert.ok(missing.isError);
  assert.match(missing.text, /^No ChatLedger project is linked to .+\. Call create_project to start one here, or link_folder to attach an existing project\.$/);

  // An API older than migration 014 answers with Express's default 404, which is not "not linked".
  mockFetch((u) => u.pathname.endsWith("/folder-project") ? new Response("Cannot GET", { status: 404 }) : unrouted());
  assert.match((await call("list_tasks", {})).text, /^This ChatLedger API is older than the MCP server expects/);
  const atHome = await call("list_tasks", {}, cfg, undefined, createMcpServer(cfg, undefined, { folder: homedir() }));
  assert.match(atHome.text, /^The working folder is unknown/);

  const seen: string[] = [];
  mockFetch((u) => {
    if (u.pathname.endsWith("/folder-project")) {
      seen.push(u.searchParams.get("path")!);
      return json(200, { project: { id: P } });
    }
    if (u.pathname.endsWith(`/projects/${P}/tasks`)) return json(200, { items: [], total: 0, nextOffset: null });
    return unrouted();
  });
  const listed = await call("list_tasks", {});
  assert.ok(!listed.isError, listed.text);
  assert.deepEqual(seen, [normalizeFolder(home)]);
});

test("pinned servers refuse project_id", async () => {
  mockFetch(unrouted);
  const result = await call("list_tasks", { project_id: randomUUID() }, cfg, P);
  assert.ok(result.isError);
  assert.match(result.text, /pinned to project/);
  assert.equal(calls.length, 0);
});

test("notes store refs as hashed line ranges, flagged when the code changes", async () => {
  writeFileSync(path.join(home, "a.ts"), "one\ntwo\nthree\nfour\n");
  mockFetch(unrouted);
  const saved = await call("save_chat_note", { project_id: P, note: "Parser lives here.", refs: "a.ts#L2-3" });
  assert.ok(!saved.isError, saved.text);
  const posted = calls.find((c) => c.url.pathname.endsWith("/notes"))!;
  const body = JSON.parse(String(posted.init.body)).body as string;
  assert.match(body, /^Parser lives here\.\nrefs: a\.ts#L2-3@[0-9a-f]{8}$/);

  for (const [refs, problem] of [["../x.ts#L1-2", /outside the working folder/], ["a.ts#L3-9", /does not exist/], ["a.ts", /must look like/], ["a.ts#L5-2", /must look like/]] as const) {
    const bad = await call("save_chat_note", { project_id: P, note: "n", refs });
    assert.ok(bad.isError);
    assert.match(bad.text, problem);
  }

  assert.equal(await renderNote(body, home), "Parser lives here. [refs: a.ts#L2-3]");
  writeFileSync(path.join(home, "a.ts"), "one\nTWO\nthree\nfour\n");
  assert.equal(await renderNote(body, home), "Parser lives here. [refs: a.ts#L2-3 (stale: code changed, verify)]");
  rmSync(path.join(home, "a.ts"));
  assert.equal(await renderNote(body, home), "Parser lives here. [refs: a.ts#L2-3 (gone)]");
  assert.equal(await renderNote("plain note", home), "plain note");
});

test("the start-up briefing goes into the instructions, capped, with a fallback", async () => {
  writeFileSync(path.join(home, "b.ts"), "x\ny\n");
  const noteBody = "Next: wire the loader.\nrefs: b.ts#L1-2@00000000";
  let filler = 0;
  let checkpoints = 0;
  const route: Route = (u, init) => {
    if (u.pathname.endsWith("/folder-project")) return json(200, { project: { id: P } });
    if (u.pathname.endsWith(`/projects/${P}/context`)) {
      return json(200, { project: { id: P, name: "Demo" }, tasks: { items: [
        { id: T, title: "Wire loader", status: "In Progress", version: 2 },
        { id: randomUUID(), title: "Old work", status: "Done", version: 3 },
      ] } });
    }
    if (u.pathname.endsWith("/decisions")) return json(200, { items: [
      { id: randomUUID(), title: "Use pg", status: "accepted", rationale: "One store." },
      { id: randomUUID(), title: "Use sqlite", status: "superseded", rationale: "Replaced." },
    ] });
    if (u.pathname.endsWith("/conversations/notes")) return json(200, { items: [
      ...Array(checkpoints).fill({ body: "Checkpoint at session end. Recent asks: " + "c".repeat(380) }),
      { body: noteBody }, ...Array(filler).fill({ body: "n".repeat(390) }),
    ] });
    if (u.pathname.endsWith(`/projects/${P}/conversations`) && (init.method ?? "GET") === "GET") {
      return json(200, { items: [1, 2, 3].map(() => ({ id: randomUUID(), title: "chat", updatedAt: "2026-12-08T00:00:00Z" })) });
    }
    return unrouted();
  };
  mockFetch(route);
  const briefing = await startupBriefing(cfg, undefined, home);
  assert.ok(briefing);
  assert.match(briefing, /\[In Progress\] Wire loader/);
  assert.doesNotMatch(briefing, /Old work/);
  assert.match(briefing, /Decision \[accepted\]: Use pg \(why: One store\.\)/);
  assert.doesNotMatch(briefing, /Use sqlite/, "superseded decisions stay out of the briefing");
  assert.match(briefing, /Next: wire the loader\. \[refs: b\.ts#L1-2 \(stale: code changed, verify\)\]/);
  assert.doesNotMatch(briefing, /More:/);
  // Over the cap, decisions are cut before notes: notes hold the next steps.
  filler = 3;
  const full = (await startupBriefing(cfg, undefined, home))!;
  assert.ok(full.length <= 3000, String(full.length));
  assert.match(full, /Next: wire the loader\./);
  assert.doesNotMatch(full, /Decision/);
  assert.match(full, /More: call project_context/);
  // Hook checkpoints (newest first from the API) never push an agent's own note out.
  filler = 0;
  checkpoints = 3;
  const crowded = (await startupBriefing(cfg, undefined, home))!;
  assert.match(crowded, /Next: wire the loader\./);
  assert.ok(crowded.indexOf("Next: wire") < crowded.indexOf("Checkpoint at session end"), crowded);
  checkpoints = 0;
  const text = instructionsFor(briefing);
  assert.match(text, /skip project_context/);
  assert.ok(text.endsWith(briefing));

  mockFetch((u) => u.pathname.endsWith("/folder-project") ? json(404, { error: "No project is linked to this folder." }) : unrouted());
  assert.equal(await startupBriefing(cfg, undefined, home), undefined);
  assert.match(instructionsFor(undefined), /call project_context/);
  rmSync(path.join(home, "b.ts"));
});

test("the PreCompact checkpoint keeps recent asks, changed files and ranged reads as refs", async () => {
  writeFileSync(path.join(home, "c.ts"), "1\n2\n3\n4\n5\n");
  const at = (file: string) => path.join(home, file);
  const entries = [
    { type: "user", message: { content: "First ask about the loader" } },
    { type: "user", message: { content: [{ type: "tool_result", content: "file dump" }] } },
    { type: "assistant", message: { content: [{ type: "text", text: "Early thought." }] } },
    { type: "assistant", message: { content: [
      { type: "text", text: "The loader is\nsafe to split." },
      { type: "tool_use", name: "Read", input: { file_path: at("c.ts"), offset: 2, limit: 3 } },
      { type: "tool_use", name: "Read", input: { file_path: at("c.ts") } }, // whole file: not a ref
      { type: "tool_use", name: "Read", input: { file_path: at("c.ts"), offset: 4, limit: 10 } }, // past the end: dropped
      { type: "tool_use", name: "Read", input: { file_path: path.join(tmpdir(), "elsewhere.ts"), offset: 1, limit: 2 } },
      { type: "tool_use", name: "Edit", input: { file_path: at("c.ts"), old_string: "2", new_string: "two" } },
    ] } },
    { type: "user", message: { content: "<command-name>/compact</command-name>" } },
    { type: "user", isMeta: true, message: { content: "meta" } },
    { type: "user", message: { content: [{ type: "text", text: "Second ask:\n  fix it" }] } },
  ];
  const transcript = entries.map((e) => JSON.stringify(e)).join("\n") + "\nnot json\n";
  const { note, refs } = await checkpointFrom(transcript, normalizeFolder(home));
  assert.equal(note, 'Checkpoint before compaction. Recent asks: "First ask about the loader" then "Second ask: fix it". Last conclusion: "The loader is safe to split.". Files changed: c.ts.');
  assert.equal(refs, "c.ts#L2-4");
  const empty = await checkpointFrom("", normalizeFolder(home));
  assert.deepEqual(empty, { note: "Checkpoint before compaction. Recent asks: none. Files changed: none.", refs: "" });
  rmSync(path.join(home, "c.ts"));
});

test("no secret appears in any result, stdout or stderr", () => {
  process.stdout.write = originalStdout;
  process.stderr.write = originalStderr;
  const all = captured.join("\n") + writes.join("");
  assert.ok(captured.length > 20);
  for (const secret of [TOKEN, FAKE_DB_URL, process.env.DATABASE_URL!]) assert.ok(!all.includes(secret));
});
