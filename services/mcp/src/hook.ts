// Claude Code hook; costs no model tokens. PreCompact and SessionEnd save a checkpoint note to this session's chat;
// SessionStart (compact|clear|resume) puts the fresh briefing back into context. Never fails Claude: errors exit 0 silently.
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./client";
import { createMcpServer, hashRange, normalizeFolder, startupBriefing } from "./server";

const EDIT_TOOLS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);
const MAX_REFS = 8;

const clip = (s: string, max: number) => ([...s].length > max ? [...s].slice(0, max).join("") + "…" : s);

/** What the session was doing, from its transcript JSONL: recent asks, changed files, and ranged reads as refs. */
export async function checkpointFrom(transcript: string, folder: string, when = "before compaction") {
  const prompts: string[] = [];
  const edited = new Set<string>();
  const ranges: string[] = [];
  let conclusion = "";
  const rel = (file: unknown) => {
    if (typeof file !== "string") return undefined;
    const r = path.relative(folder, file);
    return r && !r.startsWith("..") && !path.isAbsolute(r) ? r.replace(/\\/g, "/") : undefined;
  };
  for (const line of transcript.split(/\r?\n/)) {
    let entry: any;
    try { entry = JSON.parse(line); } catch { continue; }
    const content = entry?.message?.content;
    if (entry?.type === "user" && !entry.isMeta) {
      const text = typeof content === "string" ? content
        : Array.isArray(content) ? content.filter((b: any) => b?.type === "text").map((b: any) => b.text).join(" ") : "";
      // Tool results and slash-command echoes are not asks.
      if (text.trim() && !text.trimStart().startsWith("<")) prompts.push(text.trim());
    }
    if (entry?.type !== "assistant" || !Array.isArray(content)) continue;
    const said = content.filter((b: any) => b?.type === "text").map((b: any) => b.text).join(" ").trim();
    if (said) conclusion = said; // the summary may lose what the agent concluded; keep the latest
    for (const block of content) {
      if (block?.type !== "tool_use") continue;
      const file = rel(block.input?.file_path ?? block.input?.notebook_path);
      if (!file) continue;
      if (EDIT_TOOLS.has(block.name)) edited.add(file);
      const { offset, limit } = block.input ?? {};
      if (block.name === "Read" && Number.isInteger(limit) && limit > 0 && limit <= 500) {
        ranges.push(`${file}#L${Math.max(1, offset ?? 1)}-${Math.max(1, offset ?? 1) + limit - 1}`);
      }
    }
  }
  // Newest reads first, one per range, and only ranges that still exist, so the save never fails on refs.
  const refs: string[] = [];
  for (const ref of [...new Set(ranges.reverse())]) {
    if (refs.length === MAX_REFS) break;
    const m = /^(.+)#L(\d+)-(\d+)$/.exec(ref)!;
    if (await hashRange(folder, m[1], Number(m[2]), Number(m[3]))) refs.push(ref);
  }
  const asks = prompts.slice(-2).map((p) => `"${clip(p.replace(/\s+/g, " "), 300)}"`).join(" then ");
  const files = [...edited].slice(-15).join(", ");
  const last = conclusion ? ` Last conclusion: "${clip(conclusion.replace(/\s+/g, " "), 600)}".` : "";
  const note = clip(`Checkpoint ${when}. Recent asks: ${asks || "none"}.${last} Files changed: ${files || "none"}.`, 1500);
  return { note, refs: refs.join(", ") };
}

async function main() {
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;
  const input = JSON.parse(raw) as { session_id?: string; transcript_path?: string; cwd?: string; hook_event_name?: string };
  const cfg = loadConfig();
  if (cfg.error || !input.cwd) return;
  const end = input.hook_event_name === "SessionEnd";
  if ((end || input.hook_event_name === "PreCompact") && input.transcript_path && input.session_id) {
    const folder = normalizeFolder(input.cwd);
    const transcript = await readFile(input.transcript_path, "utf8");
    // A session that ends without a single ask (opened and closed) leaves nothing worth a note.
    if (end && !transcript.includes('"type":"user"')) return;
    const { note, refs } = await checkpointFrom(transcript, folder, end ? "at session end" : "before compaction");
    // Every hook run is a new process; the session's start time must be the same in each, so take it from the transcript.
    const first = /"timestamp":"([^"]+)"/.exec(transcript)?.[1];
    const startedAt = first && !Number.isNaN(Date.parse(first)) ? new Date(first).toISOString() : (await stat(input.transcript_path)).birthtime.toISOString();
    const { callTool } = createMcpServer(cfg, undefined, { folder: input.cwd, sessionId: input.session_id, startedAt });
    await callTool("save_chat_note", refs ? { note, refs } : { note });
  } else if (input.hook_event_name === "SessionStart") {
    const briefing = await startupBriefing(cfg, undefined, input.cwd);
    if (briefing) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: briefing } }));
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  setTimeout(() => process.exit(0), 3000).unref(); // a slow API must never stall Claude
  main().catch(() => {});
}
