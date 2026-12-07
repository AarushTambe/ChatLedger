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

Claude Code, run once:

  claude ${claudeAddArgs("user", launch).map(quote).join(" ")}

Cursor (.cursor/mcp.json), Gemini CLI (settings.json) or a project .mcp.json, add:

${json}

Codex CLI (~/.codex/config.toml), add:

${toml}

The server reads CHATLEDGER_LOCAL_TOKEN from ${path.join(home, ".env")}; no token is needed here.
Pin a client to one project by appending "--project <project-uuid>" to the args.
`);
}
