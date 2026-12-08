// Prints (never runs) the commands that register the ChatLedger MCP server with coding agents.
// Output never contains the token: the server reads it from <checkout>/.env at launch.
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const home = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

/** The launch command. `--import tsx` alone resolves from the client's cwd, so the loader is absolute. */
export function launchCommand(checkout = home, extraEnv: Record<string, string> = {}) {
  return {
    command: "node",
    args: [
      "--import", pathToFileURL(path.join(checkout, "node_modules/tsx/dist/loader.mjs")).href,
      path.join(checkout, "services/mcp/src/server.ts"),
    ],
    env: { CHATLEDGER_HOME: checkout, ...extraEnv },
  };
}

/** Claude Code hooks settings: checkpoint before compaction and at session end, re-brief after compaction. They cost no model tokens. */
export function hookSettings(checkout = home) {
  const launch = launchCommand(checkout);
  // Forward slashes keep the command free of shell escapes on every platform.
  const command = ["node", ...launch.args.slice(0, 2), path.join(checkout, "services/mcp/src/hook.ts").replace(/\\/g, "/")].map((a) => `"${a}"`).join(" ");
  const hook = [{ type: "command", command }];
  return { hooks: { PreCompact: [{ hooks: hook }], SessionEnd: [{ hooks: hook }], SessionStart: [{ matcher: "compact|clear|resume", hooks: hook }] } };
}

const quote = (value: string) => (/\s/.test(value) ? `"${value}"` : value);

export function claudeAddArgs(scope: "user" | "project", launch = launchCommand()) {
  return [
    "mcp", "add", "chatledger", "--scope", scope,
    ...Object.entries(launch.env).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
    "--", launch.command, ...launch.args,
  ];
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const launch = launchCommand();
  const json = JSON.stringify({ mcpServers: { chatledger: launch } }, null, 2);
  const toml = [
    "[mcp_servers.chatledger]",
    `command = ${JSON.stringify(launch.command)}`,
    `args = ${JSON.stringify(launch.args)}`,
    `env = { CHATLEDGER_HOME = ${JSON.stringify(home)} }`,
  ].join("\n");
  process.stdout.write(`ChatLedger MCP setup (nothing below has been run)

Claude Code, run once (user scope: every folder gets its memory):

  claude ${claudeAddArgs("user", launch).map(quote).join(" ")}

Cursor (~/.cursor/mcp.json), Gemini CLI (~/.gemini/settings.json) or a project .mcp.json, add
(the global files give every folder its memory):

${json}

Claude Code hooks, merged into "hooks" in ~/.claude/settings.json (memory survives compaction):

${JSON.stringify(hookSettings(), null, 2)}

Codex CLI (~/.codex/config.toml), add:

${toml}

The server reads CHATLEDGER_LOCAL_TOKEN from ${path.join(home, ".env")}; no token is needed here.
Pin a client to one project by appending "--project <project-uuid>" to the args.
`);
}
