// Thin HTTP client for the ChatLedger /framer/v1 API. Never opens a database
// connection and never prints, stores or returns the bearer token.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_ORIGIN = "http://127.0.0.1:3002";
const TIMEOUT_MS = 5000;
const RESPONSE_CAP = 256 * 1024;
const RETRY_DELAY_MS = 300;

export type Config = { origin: string; token?: string; home: string; error?: string };

/** The checkout this file lives in, or CHATLEDGER_HOME. */
export function checkoutHome(env: NodeJS.ProcessEnv = process.env) {
  return env.CHATLEDGER_HOME
    ? path.resolve(env.CHATLEDGER_HOME)
    : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
}

// Reads only the origin, token and API port; the rest of .env (DATABASE_URL etc.) is never kept.
function readEnvFile(home: string) {
  let text = "";
  try {
    text = readFileSync(path.join(home, ".env"), "utf8");
  } catch {
    return {};
  }
  const found: { CHATLEDGER_ORIGIN?: string; CHATLEDGER_LOCAL_TOKEN?: string; PORT?: string } = {};
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?(CHATLEDGER_ORIGIN|CHATLEDGER_LOCAL_TOKEN|PORT)\s*=\s*(.*?)\s*$/.exec(line);
    if (match) found[match[1] as keyof typeof found] = match[2].replace(/^(['"])(.*)\1$/, "$2");
  }
  return found;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const home = checkoutHome(env);
  const file = env.CHATLEDGER_ORIGIN && env.CHATLEDGER_LOCAL_TOKEN ? {} : readEnvFile(home);
  // The API listens on PORT from the same .env, so follow it when no origin is given.
  const fromPort = file.PORT ? `http://127.0.0.1:${file.PORT}` : undefined;
  const origin = (env.CHATLEDGER_ORIGIN || file.CHATLEDGER_ORIGIN || fromPort || DEFAULT_ORIGIN).replace(/\/$/, "");
  const token = env.CHATLEDGER_LOCAL_TOKEN || file.CHATLEDGER_LOCAL_TOKEN || undefined;
  const port = /^http:\/\/127\.0\.0\.1:(\d{1,5})$/.exec(origin)?.[1];
  if (!port || Number(port) < 1 || Number(port) > 65535) {
    return { origin: DEFAULT_ORIGIN, home, error: "CHATLEDGER_ORIGIN must be http://127.0.0.1:<port>; ChatLedger only accepts direct loopback calls." };
  }
  if (!token) {
    return { origin, home, error: `ChatLedger token not found. Set CHATLEDGER_LOCAL_TOKEN or add it to ${path.join(home, ".env")}.` };
  }
  return { origin, token, home };
}

/** An error whose message is the one line shown to the agent. */
export class ToolError extends Error {}

export type ApiResponse = { status: number; body: any };

function unreachable(cfg: Config) {
  return new ToolError(`ChatLedger API not reachable at ${cfg.origin}. Start it with: npm run dev:api`);
}

async function readCapped(response: Response) {
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (reader) {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > RESPONSE_CAP) {
        await reader.cancel();
        throw new ToolError("ChatLedger API response exceeded 256 KiB; narrow the request.");
      }
      chunks.push(value);
    }
  }
  const text = Buffer.concat(chunks).toString("utf8");
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    return {};
  }
}

const isReset = (error: unknown) => {
  const code = (error as { cause?: { code?: string } })?.cause?.code;
  return code === "ECONNRESET" || code === "UND_ERR_SOCKET" || code === "EPIPE";
};

export async function request(
  cfg: Config,
  method: "GET" | "POST" | "PATCH" | "PUT",
  apiPath: string,
  options: { body?: unknown; key?: string } = {},
): Promise<ApiResponse> {
  if (cfg.error) throw new ToolError(cfg.error);
  const retryable = method === "GET" || Boolean(options.key);
  const headers: Record<string, string> = { Authorization: `Bearer ${cfg.token}` };
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  if (options.key) headers["Idempotency-Key"] = options.key;

  for (let attempt = 0; ; attempt++) {
    let response: Response;
    try {
      response = await fetch(cfg.origin + "/framer/v1" + apiPath, {
        method,
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      if (retryable && attempt === 0 && isReset(error)) {
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
        continue;
      }
      if ((error as Error)?.name === "TimeoutError") {
        throw new ToolError(`ChatLedger API at ${cfg.origin} did not answer within 5 s; check that npm run dev:api is healthy.`);
      }
      throw unreachable(cfg);
    }
    if (response.status === 503 && retryable && attempt === 0) {
      await response.body?.cancel();
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
      continue;
    }
    return { status: response.status, body: await readCapped(response) };
  }
}

const readinessMessages: Record<string, (cfg: Config, missing: string[]) => string> = {
  MIGRATIONS_MISSING: (_cfg, missing) => `ChatLedger database is missing migrations: ${missing.join(", ")}. Run: npm run db:migrate`,
  SCHEMA_MISMATCH: () => "ChatLedger database schema does not match this checkout. Run: npm run db:migrate",
  OWNER_MISSING: (cfg) => `ChatLedger has no owner record yet. Check CHATLEDGER_OWNER_EMAIL and CHATLEDGER_OWNER_NAME in ${path.join(cfg.home, ".env")}, then run: npm run db:migrate`,
  UNAVAILABLE: (cfg) => `ChatLedger API cannot reach its database. Check that PostgreSQL is running and DATABASE_URL in ${path.join(cfg.home, ".env")} is right.`,
};

/** Maps any non-2xx response to its one actionable line. */
export function errorFor(cfg: Config, response: ApiResponse, notFound = "Project"): ToolError {
  const { status, body } = response;
  const message = typeof body?.error === "string" ? body.error : "";
  const port = new URL(cfg.origin).port;
  if (body?.ready === false) {
    const text = readinessMessages[body.code] ?? readinessMessages.UNAVAILABLE;
    return new ToolError(text(cfg, Array.isArray(body.missingMigrations) ? body.missingMigrations : []));
  }
  if (status === 401) {
    return new ToolError(`ChatLedger rejected the token. Set CHATLEDGER_LOCAL_TOKEN to the value in ${path.join(cfg.home, ".env")}.`);
  }
  if (status === 403) return new ToolError(`ChatLedger only accepts direct loopback calls; use http://127.0.0.1:${port}.`);
  if (status === 404) {
    if (/^Project not found/.test(message) || notFound === "Project") return new ToolError("Project not found.");
    if (/^Parent task/.test(message)) return new ToolError("Parent task not found in this project.");
    return new ToolError(`${notFound} not found in this project.`);
  }
  if (status === 409) {
    if (/idempotency/i.test(message)) return new ToolError("This operation_key was already used with different arguments.");
    return new ToolError(`Conflict: ${message || "the request conflicts with current project state."}`);
  }
  if (status === 400) return new ToolError(`Invalid input: request: ${message || "rejected by ChatLedger."}`);
  if (status === 413) return new ToolError("Result is too large for ChatLedger to return; use list_tasks or search for a narrower view.");
  if (status === 503 && message === "Authenticated local API is not configured.") {
    return new ToolError(`ChatLedger API has no CHATLEDGER_LOCAL_TOKEN configured. Add it to ${path.join(cfg.home, ".env")} and restart npm run dev:api.`);
  }
  if (status === 503) return new ToolError("ChatLedger is busy; retry shortly.");
  return new ToolError(`ChatLedger API returned HTTP ${status}; check the API terminal for details.`);
}
