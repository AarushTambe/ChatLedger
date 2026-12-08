// Token benchmark: does ChatLedger memory save tokens against no memory and a CLAUDE.md with the same facts?
// Manual and paid (about $1.50 at 5 reps on Sonnet): npm run bench:memory -- [--reps 5] [--model sonnet] [--long]
// Uses a disposable PostgreSQL cluster and API on random ports and clones of this checkout; nothing real is touched.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { hookSettings } from "../../services/mcp/src/setup";
import { createMcpServer, startupBriefing } from "../../services/mcp/src/server";

const arg = (name: string, fallback: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? fallback : process.argv[i + 1];
};
const REPS = Number(arg("reps", "5"));
const MODEL = arg("model", "sonnet");
const repo = path.resolve(import.meta.dirname, "../..");
const temp = realpathSync.native(mkdtempSync(path.join(tmpdir(), "chatledger-bench-"))); // long path: folder links must match
const out = path.join(temp, "out");
mkdirSync(out);

const TASKS = {
  resume: "I'm picking this repo back up after my last session. What was I in the middle of, what is blocked and why, and what exactly is the next step? Answer in under 120 words. Do not modify any files.",
  explore: "How are idempotency keys for the MCP write tools derived in this repo? Name the file and function and describe the exact inputs and encoding. Under 80 words. Do not modify any files.",
  trivial: "What command does npm run typecheck run in this repo? One line. Do not modify any files.",
};
// cl-stale: same memory, but the code a ref points at was edited after the note was saved.
const CONDITIONS = { base: ["resume", "explore", "trivial"], md: ["resume", "explore", "trivial"], cl: ["resume", "explore", "trivial"], "cl-stale": ["explore"] };

function run(cmd: string, args: string[], env = process.env) {
  const r = spawnSync(cmd, args, { encoding: "utf8", env, cwd: repo });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} failed: ${r.stderr || r.stdout}`);
  return r.stdout;
}
const freePort = () => new Promise<number>((resolve) => {
  const s = createServer().listen(0, "127.0.0.1", () => { const p = (s.address() as { port: number }).port; s.close(() => resolve(p)); });
});

async function seed(cfg: { origin: string; token: string; home: string }, folder: string, name = "ChatLedger") {
  const { callTool } = createMcpServer(cfg, undefined, { folder });
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await callTool(name, args);
    if ("isError" in r) throw new Error(`${name}: ${r.content[0].text}`);
    return JSON.parse(r.content[0].text);
  };
  await call("create_project", { name, description: "Conversation-linked project filesystem and task manager" });
  const npm = await call("create_task", { title: "Publish MCP server to npm", priority: "high" });
  await call("set_task_status", { task_id: npm.id, status: "Blocked", expected_version: npm.version });
  const flaky = await call("create_task", { title: "Fix flaky tests/test-live-context.ts on Windows", priority: "urgent" });
  await call("set_task_status", { task_id: flaky.id, status: "In Progress", expected_version: flaky.version });
  await call("create_task", { title: "Add DELETE /projects/:id endpoint", priority: "low" });
  await call("record_decision", { title: "Name the npm package @chatledger/mcp because the unscoped name 'chatledger' is taken", status: "proposed", task_id: npm.id,
    rationale: "The unscoped npm name is held by an unrelated squatter; alternative is 'chatledger-mcp'. Waiting on the owner to pick." });
  await call("record_decision", { title: "Use a per-project advisory lock (lockProjectGraph) for graph writes instead of SERIALIZABLE retries", status: "accepted",
    rationale: "SERIALIZABLE caused retry storms under concurrent MCP writes." });
  await call("save_chat_note", { task_id: flaky.id, note: "In progress: tests/test-live-context.ts fails about 1 run in 10 on Windows. Suspect the capturedAt comparison in services/api/src/live-context.ts (JS Date ms vs Postgres timestamptz µs). NEXT STEP: compare with date_trunc('milliseconds', ...) in the SQL, then rerun the test 50 times in a loop." });
  await call("save_chat_note", { task_id: npm.id, note: "npm publish is BLOCKED: 'chatledger' is taken on npm. Waiting on owner to choose @chatledger/mcp vs chatledger-mcp. Do not publish until decided." });
  const src = readFileSync(path.join(folder, "services/mcp/src/server.ts"), "utf8").split(/\r?\n/);
  const line = (needle: string) => src.findIndex((l) => l.includes(needle)) + 1;
  const key = line("export function idempotencyKey(");
  const use = line("idempotencyKey(name, {");
  await call("save_chat_note", {
    note: "MCP write tools are idempotent: idempotencyKey() hashes the tool name, a newline and canonical JSON (keys sorted) of the args plus project_id and session, SHA-256, base64url, first 43 chars; operation_key overrides it.",
    refs: `services/mcp/src/server.ts#L${key}-${key + 2}, services/mcp/src/server.ts#L${use - 2}-${use}`,
  });
  return { keyLine: key };
}

/** Runs one headless claude in fixture-<cond>, writes its stream to out/<file>, returns the result event. */
function claude(cond: string, prompt: string, mcpConfig: string, file: string, extra: string[] = [], extraEnv: Record<string, string> = {}) {
  const args = ["-p", prompt, ...extra, "--model", MODEL, "--output-format", "stream-json", "--verbose",
    "--strict-mcp-config", "--mcp-config", mcpConfig, "--setting-sources", "project",
    "--allowedTools", "Read", "Grep", "Glob", "Bash(git:*)", "Bash(ls:*)", "Bash(cat:*)", "mcp__chatledger",
    "--disallowedTools", "Edit", "Write", "NotebookEdit", "WebFetch", "WebSearch",
    ...["save_chat_note", "create_task", "set_task_status", "record_decision", "create_project", "link_folder"].map((t) => `mcp__chatledger__${t}`),
    "--max-budget-usd", "1.5"];
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(DATABASE_URL|PG|CHATLEDGER_)/i.test(k))), ...extraEnv };
  const quoted = process.platform === "win32" ? args.map((a) => (/[\s&|<>^()*']/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a)) : args;
  return new Promise<any>((resolve) => {
    const child = spawn("claude", quoted, { cwd: path.join(temp, `fixture-${cond}`), env, shell: process.platform === "win32", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.on("close", () => {
      writeFileSync(path.join(out, file), stdout);
      resolve(stdout.split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return {}; } }).filter((l) => l.type === "result").pop());
    });
  });
}

function summarize() {
  type Row = { tin: number; cost: number; turns: number; tools: string[] };
  const rows = new Map<string, Row[]>();
  for (const [cond, tasks] of Object.entries(CONDITIONS)) for (const task of tasks) for (let rep = 1; rep <= REPS; rep++) {
    const lines = readFileSync(path.join(out, `${cond}.${task}.${rep}.jsonl`), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const result = lines.filter((l: any) => l.type === "result").pop();
    if (!result) { console.log(`no result: ${cond} ${task} ${rep}`); continue; }
    const u = result.usage;
    const tools = lines.filter((l) => l.type === "assistant").flatMap((l) => l.message.content.filter((c: any) => c.type === "tool_use").map((c: any) => c.name));
    const key = `${task} ${cond}`;
    rows.set(key, [...(rows.get(key) ?? []), { tin: u.input_tokens + u.cache_creation_input_tokens + u.cache_read_input_tokens, cost: result.total_cost_usd, turns: result.num_turns, tools }]);
  }
  const med = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2; };
  console.log("\ntask     cond      n  input-tokens(median, range)   cost$   turns  ToolSearch  project_context");
  for (const task of Object.keys(TASKS)) {
    const base = med((rows.get(`${task} base`) ?? []).map((r) => r.tin));
    for (const cond of Object.keys(CONDITIONS)) {
      const rs = rows.get(`${task} ${cond}`);
      if (!rs?.length) continue;
      const tin = med(rs.map((r) => r.tin));
      const delta = cond === "base" ? "" : ` (${tin <= base ? "-" : "+"}${Math.abs(Math.round((1 - tin / base) * 100))}%)`;
      const count = (t: string) => `${rs.filter((r) => r.tools.includes(t)).length}/${rs.length}`;
      console.log(`${task.padEnd(8)} ${cond.padEnd(9)} ${rs.length}  ${(Math.round(tin) + delta).padEnd(14)} ${Math.min(...rs.map((r) => r.tin))}-${Math.max(...rs.map((r) => r.tin))}`.padEnd(60)
        + `${med(rs.map((r) => r.cost)).toFixed(4)}  ${med(rs.map((r) => r.turns))}      ${count("ToolSearch")}        ${count("mcp__chatledger__project_context")}`);
    }
  }
  console.log(`\nTranscripts: ${out}`);
}

// --long: does memory survive compaction? Study, compact, then ask about what was studied and decided.
const STUDY = "Study services/mcp/src/server.ts: find (a) where a working folder is mapped to its project and (b) where idempotency keys are derived. Then decide which of the two is riskier to change, and state it in one sentence starting with DECISION:. Do not modify any files.";
const RECALL = "Which line ranges hold (a) the folder-to-project lookup and (b) the idempotency key derivation, and what was our DECISION? Answer in under 80 words; read code only if you must. Do not modify any files.";

async function long(cfg: { origin: string; token: string; home: string }) {
  const loader = pathToFileURL(path.join(repo, "node_modules/tsx/dist/loader.mjs")).href;
  for (const cond of ["plain", "brain"]) run("git", ["clone", "-q", "--local", repo, path.join(temp, `fixture-${cond}`)]);
  // The brain folder starts with an empty linked project: everything it knows after compaction comes from the hooks.
  const created = await createMcpServer(cfg, undefined, { folder: path.join(temp, "fixture-brain") }).callTool("create_project", { name: "Long session" });
  if ("isError" in created) throw new Error(created.content[0].text);
  const plain = path.join(temp, "mcp-plain.json");
  writeFileSync(plain, JSON.stringify({ mcpServers: {} }));
  const brain = path.join(temp, "mcp-brain.json");
  writeFileSync(brain, JSON.stringify({ mcpServers: { chatledger: { command: "node", args: ["--import", loader, path.join(repo, "services/mcp/src/server.ts")],
    env: { CHATLEDGER_HOME: path.join(temp, "fixture-brain"), CHATLEDGER_ORIGIN: cfg.origin, CHATLEDGER_LOCAL_TOKEN: cfg.token } } } }));
  const settings = path.join(temp, "hooks.json");
  writeFileSync(settings, JSON.stringify(hookSettings(repo)));
  const setup: Record<string, [string, string[], Record<string, string>]> = {
    plain: [plain, [], {}],
    brain: [brain, ["--settings", settings], { CHATLEDGER_ORIGIN: cfg.origin, CHATLEDGER_LOCAL_TOKEN: cfg.token }],
  };
  const chains = Object.keys(setup).flatMap((cond) => Array.from({ length: REPS }, (_, i) => async () => {
    const [mcp, extra, env] = setup[cond];
    const first = await claude(cond, STUDY, mcp, `long.${cond}.${i + 1}.1.jsonl`, extra, env);
    if (!first?.session_id) return;
    const resume = ["--resume", first.session_id, ...extra];
    await claude(cond, "/compact", mcp, `long.${cond}.${i + 1}.2.jsonl`, resume, env);
    await claude(cond, RECALL, mcp, `long.${cond}.${i + 1}.3.jsonl`, resume, env);
  }));
  console.log(`Running ${chains.length} study → compact → recall chains (${MODEL}), 4 at a time...`);
  let next = 0;
  await Promise.all(Array.from({ length: 4 }, async () => { while (next < chains.length) await chains[next++](); }));

  console.log("\ncond   rep  recall-input-tokens  cost$   tools after compaction");
  for (const cond of Object.keys(setup)) for (let rep = 1; rep <= REPS; rep++) {
    const file = path.join(out, `long.${cond}.${rep}.3.jsonl`);
    const lines = readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return {}; } });
    const result = lines.filter((l: any) => l.type === "result").pop();
    if (!result) { console.log(`${cond} ${rep}: no result`); continue; }
    const u = result.usage;
    const tools = lines.filter((l: any) => l.type === "assistant").flatMap((l: any) => l.message.content.filter((c: any) => c.type === "tool_use").map((c: any) => c.name));
    console.log(`${cond.padEnd(6)} ${rep}    ${String(u.input_tokens + u.cache_creation_input_tokens + u.cache_read_input_tokens).padEnd(20)} ${result.total_cost_usd.toFixed(4)}  ${tools.join(",") || "-"}`);
    console.log(`  answer: ${String(result.result).replace(/\s+/g, " ").slice(0, 400)}`);
  }
  console.log(`\nTranscripts: ${out}`);
}

async function main() {
  const data = path.join(temp, "pg");
  const pgPort = await freePort();
  const apiPort = await freePort();
  const password = randomBytes(16).toString("hex");
  const token = randomBytes(36).toString("base64url");
  writeFileSync(path.join(temp, "pw"), password + "\n");
  run("initdb", ["-D", data, "-U", "bench", "-A", "scram-sha-256", `--pwfile=${path.join(temp, "pw")}`, "--encoding=UTF8", "--no-locale"]);
  // Not run(): postgres inherits piped stdio on Windows and spawnSync would wait on it forever.
  if (spawnSync("pg_ctl", ["-D", data, "-w", "-l", path.join(temp, "pg.log"), "-o", `-h 127.0.0.1 -p ${pgPort}`, "start"], { stdio: "ignore" }).status !== 0) {
    throw new Error("pg_ctl start failed; see pg.log");
  }
  let api: ChildProcess | undefined;
  try {
    const env = { ...process.env, DATABASE_URL: `postgresql://bench:${password}@127.0.0.1:${pgPort}/postgres`, CHATLEDGER_OWNER_EMAIL: "bench@example.invalid",
      CHATLEDGER_OWNER_NAME: "Bench", CHATLEDGER_LOCAL_TOKEN: token, PORT: String(apiPort), DOTENV_CONFIG_PATH: path.join(temp, "none.env") };
    run(process.execPath, ["--import", "tsx", "services/api/src/run-migration.ts"], env);
    api = spawn(process.execPath, ["--import", "tsx", "services/api/src/dev.ts"], { cwd: repo, env, stdio: "ignore", windowsHide: true });
    const origin = `http://127.0.0.1:${apiPort}`;
    for (let i = 0; i < 50 && !(await fetch(`${origin}/health`).then((r) => r.ok, () => false)); i++) await new Promise((r) => setTimeout(r, 200));

    const cfg = { origin, token, home: temp };
    if (process.argv.includes("--long")) return await long(cfg);
    for (const cond of Object.keys(CONDITIONS)) run("git", ["clone", "-q", "--local", repo, path.join(temp, `fixture-${cond}`)]);
    await seed(cfg, path.join(temp, "fixture-cl"));
    const { keyLine } = await seed(cfg, path.join(temp, "fixture-cl-stale"), "ChatLedger (stale copy)");
    const staleFile = path.join(temp, "fixture-cl-stale/services/mcp/src/server.ts");
    const lines = readFileSync(staleFile, "utf8").split("\n");
    lines[keyLine] = lines[keyLine].replace("sha256", "sha512"); // the change a stale ref should surface
    writeFileSync(staleFile, lines.join("\n"));
    // CLAUDE.md gets exactly the briefing ChatLedger would send, so the comparison is memory channel, not content.
    writeFileSync(path.join(temp, "fixture-md/CLAUDE.md"), `# Project notes from earlier sessions\n\n${await startupBriefing(cfg, undefined, path.join(temp, "fixture-cl"))}\n`);

    const loader = pathToFileURL(path.join(repo, "node_modules/tsx/dist/loader.mjs")).href;
    const configs: Record<string, string> = {};
    for (const cond of Object.keys(CONDITIONS)) {
      const servers = cond.startsWith("cl") ? { chatledger: { command: "node", args: ["--import", loader, path.join(repo, "services/mcp/src/server.ts")],
        env: { CHATLEDGER_HOME: path.join(temp, `fixture-${cond}`), CHATLEDGER_ORIGIN: origin, CHATLEDGER_LOCAL_TOKEN: token } } } : {};
      configs[cond] = path.join(temp, `mcp-${cond}.json`);
      writeFileSync(configs[cond], JSON.stringify({ mcpServers: servers }));
    }
    const jobs = Object.entries(CONDITIONS).flatMap(([cond, tasks]) => tasks.flatMap((task) =>
      Array.from({ length: REPS }, (_, i) => () => claude(cond, TASKS[task as keyof typeof TASKS], configs[cond], `${cond}.${task}.${i + 1}.jsonl`))));
    console.log(`Running ${jobs.length} headless claude sessions (${MODEL}), 5 at a time...`);
    let next = 0;
    await Promise.all(Array.from({ length: 5 }, async () => { while (next < jobs.length) await jobs[next++](); }));
    summarize();
  } finally {
    api?.kill();
    spawnSync("pg_ctl", ["-D", data, "-w", "stop"], { stdio: "ignore" });
    rmSync(data, { recursive: true, force: true });
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
