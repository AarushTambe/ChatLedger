// Migration 014: folder ↔ project links and chat notes. Additive routes only; no
// existing route or response changes, and projects.updated_at is never written here.
import express, { type ErrorRequestHandler } from "express";
import { pool } from "./db";
import { findLocalOwnerId } from "./local-owner";
import { evidenceUuid } from "./task-run-evidence-format";

const idempotencyPattern = /^[A-Za-z0-9_-]{16,128}$/;
// Absolute POSIX or Windows drive path, bounded, no control characters.
const folderPattern = /^(?:\/|[A-Za-z]:[\\/])[^\u0000-\u001f\u007f]{0,1021}$/;

export function parseFolderPath(value: unknown) {
  return typeof value === "string" && value.length <= 1024 && folderPattern.test(value) ? value : undefined;
}

type ProjectRow = { id: string; name: string; description: string | null; folder_path: string | null };
const formatProject = (p: ProjectRow) => ({ id: p.id, name: p.name, description: p.description, folderPath: p.folder_path });

export async function findProjectByFolder(ownerId: string, folderPath: string) {
  const { rows } = await pool.query<ProjectRow>(
    "SELECT id, name, description, folder_path FROM projects WHERE user_id = $1 AND folder_path = $2",
    [ownerId, folderPath],
  );
  return rows[0] ? formatProject(rows[0]) : undefined;
}

export async function linkProjectFolder(ownerId: string, projectId: string, folderPath: string) {
  try {
    const { rows } = await pool.query<ProjectRow>(
      `UPDATE projects SET folder_path = $3 WHERE user_id = $1 AND id = $2
       RETURNING id, name, description, folder_path`,
      [ownerId, projectId, folderPath],
    );
    return rows[0] ? { state: "linked" as const, project: formatProject(rows[0]) } : { state: "missing" as const };
  } catch (error) {
    if ((error as { code?: string }).code === "23505") return { state: "conflict" as const };
    throw error;
  }
}

type NoteRow = { id: string; conversation_id: string; body: string; created_at: Date };
const formatNote = (n: NoteRow) => ({ id: n.id, conversationId: n.conversation_id, body: n.body, createdAt: n.created_at.toISOString() });

export async function addConversationNote(ownerId: string, projectId: string, conversationId: string, body: string, key: string) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '1500ms'");
    const inserted = await client.query<NoteRow>(
      `INSERT INTO conversation_notes (user_id, project_id, conversation_id, body, idempotency_key)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (user_id, project_id, idempotency_key) DO NOTHING
       RETURNING id, conversation_id, body, created_at`,
      [ownerId, projectId, conversationId, body, key],
    );
    let result;
    if (inserted.rows[0]) {
      // Active chats sort first in conversation lists. Conversations are not graph-digest inputs.
      await client.query("UPDATE conversations SET updated_at = NOW() WHERE id = $1 AND user_id = $2", [conversationId, ownerId]);
      result = { state: "created" as const, note: formatNote(inserted.rows[0]) };
    } else {
      const { rows } = await client.query<NoteRow>(
        `SELECT id, conversation_id, body, created_at FROM conversation_notes
          WHERE user_id = $1 AND project_id = $2 AND idempotency_key = $3`,
        [ownerId, projectId, key],
      );
      const previous = rows[0];
      result = previous && previous.conversation_id === conversationId && previous.body === body
        ? { state: "replayed" as const, note: formatNote(previous) }
        : { state: "conflict" as const };
    }
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    const code = (error as { code?: string }).code;
    if (code === "23503") return { state: "missing" as const };
    if (code === "55P03") return { state: "busy" as const };
    throw error;
  } finally {
    client.release();
  }
}

export async function listConversationNotes(
  ownerId: string, projectId: string, options: { conversationId?: string; q?: string; limit: number; offset: number },
) {
  const exists = await pool.query("SELECT 1 FROM projects WHERE user_id = $1 AND id = $2", [ownerId, projectId]);
  if (exists.rowCount === 0) return undefined;
  const { rows } = await pool.query<NoteRow>(
    `SELECT id, conversation_id, body, created_at FROM conversation_notes
      WHERE user_id = $1 AND project_id = $2 AND ($3::uuid IS NULL OR conversation_id = $3)
        AND ($6::text IS NULL
          OR to_tsvector('english', body) @@ websearch_to_tsquery('english', $6)
          OR body ILIKE $7 ESCAPE '\\')
      ORDER BY created_at DESC, id ASC
      LIMIT $4 OFFSET $5`,
    [ownerId, projectId, options.conversationId ?? null, options.limit + 1, options.offset, options.q ?? null,
     options.q === undefined ? null : `%${options.q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`],
  );
  const hasMore = rows.length > options.limit;
  const items = rows.slice(0, options.limit).map(formatNote);
  return { schemaVersion: 1 as const, projectId, items, hasMore, nextOffset: hasMore ? options.offset + items.length : null };
}

function queryParams(originalUrl: string) {
  const start = originalUrl.indexOf("?");
  return new URLSearchParams(start === -1 ? "" : originalUrl.slice(start + 1));
}

const invalidBody: ErrorRequestHandler = (error, _req, res, _next) => {
  const status = [400, 413, 415].includes(error.status) ? error.status : 503;
  res.status(status).json({ error: "Invalid request body." });
};

/** Mounted at /framer/v1. */
export const foldersRouter = express.Router();

foldersRouter.get("/folder-project", async (req, res) => {
  const params = queryParams(req.originalUrl);
  const folderPath = [...params.keys()].every((k) => k === "path") && params.getAll("path").length === 1
    ? parseFolderPath(params.get("path")) : undefined;
  if (!folderPath) {
    res.status(400).json({ error: "A single absolute folder path (<= 1024 chars) is required." });
    return;
  }
  try {
    const ownerId = await findLocalOwnerId();
    const project = ownerId && await findProjectByFolder(ownerId, folderPath);
    if (!project) {
      res.status(404).json({ error: "No project is linked to this folder." });
      return;
    }
    res.json({ schemaVersion: 1, project });
  } catch {
    res.status(503).json({ error: "Folder lookup unavailable." });
  }
});

foldersRouter.put("/projects/:id/folder", express.json({ limit: "4kb", inflate: false }), async (req, res) => {
  const projectId = evidenceUuid(req.params.id);
  const body = req.body as Record<string, unknown> | undefined;
  const folderPath = body && typeof body === "object" && !Array.isArray(body) && Object.keys(body).length === 1
    ? parseFolderPath(body.path) : undefined;
  if (!projectId || !folderPath) {
    res.status(400).json({ error: "A project UUID and a body of exactly { path } (absolute, <= 1024 chars) are required." });
    return;
  }
  try {
    const ownerId = await findLocalOwnerId();
    const result = ownerId ? await linkProjectFolder(ownerId, projectId, folderPath) : { state: "missing" as const };
    if (result.state === "missing") res.status(404).json({ error: "Project not found." });
    else if (result.state === "conflict") res.status(409).json({ error: "This folder is already linked to another project." });
    else res.json({ schemaVersion: 1, project: result.project });
  } catch {
    res.status(503).json({ error: "Unable to link folder." });
  }
});
foldersRouter.use(invalidBody);

/** Mounted at /framer/v1/projects/:id/conversations, before conversationsRouter. */
export const conversationNotesRouter = express.Router({ mergeParams: true });

conversationNotesRouter.get("/notes", async (req, res) => {
  const projectId = evidenceUuid((req.params as Record<string, string>).id);
  const params = queryParams(req.originalUrl);
  if (!projectId || [...params.keys()].some((k) => !["conversationId", "q", "limit", "offset"].includes(k))) {
    res.status(400).json({ error: "A project UUID and only conversationId, q, limit and offset parameters are allowed." });
    return;
  }
  const rawConversation = params.get("conversationId");
  const conversationId = rawConversation === null ? undefined : evidenceUuid(rawConversation);
  const limit = params.get("limit") === null ? 25 : Number(params.get("limit"));
  const offset = params.get("offset") === null ? 0 : Number(params.get("offset"));
  const q = params.get("q")?.trim();
  if ((rawConversation !== null && !conversationId) || (params.get("q") !== null && (!q || [...q].length > 200)) ||
      !Number.isInteger(limit) || limit < 1 || limit > 50 || !Number.isInteger(offset) || offset < 0) {
    res.status(400).json({ error: "Invalid conversationId or pagination parameters." });
    return;
  }
  try {
    const ownerId = await findLocalOwnerId();
    const result = ownerId && await listConversationNotes(ownerId, projectId, { conversationId, q, limit, offset });
    if (!result) res.status(404).json({ error: "Project not found." });
    else res.json(result);
  } catch {
    res.status(503).json({ error: "Unable to list notes." });
  }
});

conversationNotesRouter.post("/:conversationId/notes", express.json({ limit: "12kb", inflate: false }), async (req, res) => {
  const projectId = evidenceUuid((req.params as Record<string, string>).id);
  const conversationId = evidenceUuid(req.params.conversationId);
  const keyHeaders = req.headersDistinct["idempotency-key"];
  const key = keyHeaders?.length === 1 ? keyHeaders[0] : undefined;
  const body = req.body as Record<string, unknown> | undefined;
  const text = body && typeof body === "object" && !Array.isArray(body) && Object.keys(body).length === 1 &&
    typeof body.body === "string" ? body.body.trim() : "";
  if (!projectId || !conversationId || !key || !idempotencyPattern.test(key) || !text || [...text].length > 2000) {
    res.status(400).json({ error: "Project and conversation UUIDs, an Idempotency-Key and a body of exactly { body } (1-2000 chars) are required." });
    return;
  }
  try {
    const ownerId = await findLocalOwnerId();
    const result = ownerId ? await addConversationNote(ownerId, projectId, conversationId, text, key) : { state: "missing" as const };
    if (result.state === "missing") res.status(404).json({ error: "Conversation not found in this project." });
    else if (result.state === "busy") res.status(503).json({ error: "Conversation storage is busy; retry shortly." });
    else if (result.state === "conflict") res.status(409).json({ error: "Idempotency-Key conflict on note." });
    else res.status(result.state === "created" ? 201 : 200).json({ schemaVersion: 1, note: result.note });
  } catch {
    res.status(503).json({ error: "Unable to record note." });
  }
});
conversationNotesRouter.use(invalidBody);
