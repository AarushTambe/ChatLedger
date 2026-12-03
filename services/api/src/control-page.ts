import { createHash } from "node:crypto";
import { evidenceUuid } from "./task-run-evidence-format";

type Boundary = { createdAt: string; id: string };
type PageOptions = { limit: number; boundary?: Boundary } | undefined;
const datePattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

export function controlScope(owner: string, path: string): string {
  return createHash("sha256").update(JSON.stringify([owner, path])).digest("base64url");
}

export function encodeControlCursor(scope: string, edge: Boundary): string {
  return Buffer.from(JSON.stringify([1, scope, edge.createdAt, edge.id])).toString("base64url");
}

export function parseControlPage(query: string, scope: string): PageOptions {
  if (query.length > 512) return;
  const entries = new URLSearchParams(query);
  const seen = new Set<string>();
  for (const key of entries.keys()) {
    if ((key !== "cursor" && key !== "limit") || seen.has(key)) return;
    seen.add(key);
  }

  const requestedLimit = entries.get("limit") ?? "20";
  if (!/^(?:[1-9]|[1-4][0-9]|50)$/.test(requestedLimit)) return;
  const limit = Number(requestedLimit);
  const cursor = entries.get("cursor");
  if (cursor === null) return { limit };
  if (!/^[\w-]{1,256}$/.test(cursor)) return;

  try {
    const input: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (!Array.isArray(input) || input.length !== 4 || input[0] !== 1 || input[1] !== scope) return;
    const [,, createdAt, id] = input;
    if (typeof createdAt !== "string" || !datePattern.test(createdAt) || createdAt.startsWith("0000") ||
        !id || evidenceUuid(id) !== id) return;
    const milliseconds = createdAt.slice(0, 23) + "Z";
    if (new Date(milliseconds).toISOString() !== milliseconds) return;
    const boundary = { createdAt, id };
    if (encodeControlCursor(scope, boundary) === cursor) return { limit, boundary };
  } catch {
    return;
  }
}

export function makeControlPage<T>(rows: T[], limit: number, scope: string, boundary: (row: T) => Boundary) {
  const items = rows.slice(0, limit);
  const nextCursor = rows.length > limit ? encodeControlCursor(scope, boundary(items[items.length - 1])) : null;
  return { items, nextCursor };
}
