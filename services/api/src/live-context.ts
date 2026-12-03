import { createHash, timingSafeEqual } from "node:crypto";
import type { RequestHandler } from "express";
import { pool } from "./db";
import { createProjectContextSnapshot } from "./project-context-snapshot";

const digest = (token: string) => createHash("sha256").update(token).digest();
export class ProjectContextTooLarge extends Error {}

export const requireLocalToken: RequestHandler = (req, res, next) => {
  const expected = process.env.CHATLEDGER_LOCAL_TOKEN;
  res.set("Cache-Control", "no-store");
  if (!expected || !/^[A-Za-z0-9_-]{43,128}$/.test(expected)) {
    res.status(503).json({ error: "Authenticated local API is not configured." });
    return;
  }
  const headers = req.headersDistinct.authorization;
  const supplied = headers?.length === 1
    ? /^Bearer ([A-Za-z0-9_-]{43,128})$/.exec(headers[0])?.[1]
    : undefined;
  if (!supplied || !timingSafeEqual(digest(expected), digest(supplied))) {
    res.set("WWW-Authenticate", "Bearer");
    res.status(401).json({ error: "Authentication required." });
    return;
  }
  next();
};

export async function readProjectContext(ownerId: string, projectId: string) {
  const result = await pool.query<{
    project: Record<string, unknown>;
    tasks: { title: string }[];
    captured_at: Date;
  }>(`
    SELECT jsonb_build_object('id', p.id, 'user_id', p.user_id, 'name', left(p.name, 161),
             'updated_at', to_char(p.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) AS project,
           COALESCE(items.tasks, '[]'::jsonb) AS tasks,
           statement_timestamp() AS captured_at
      FROM projects p
      LEFT JOIN LATERAL (
        SELECT jsonb_agg(row_to_json(selected) ORDER BY selected.updated_at DESC, selected.id ASC) AS tasks
          FROM (
            SELECT t.id, t.user_id, t.project_id, left(t.title, 161) AS title, t.status, t.version,
                   to_char(t.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS updated_at
              FROM tasks t WHERE t.user_id = p.user_id AND t.project_id = p.id
              ORDER BY t.updated_at DESC, t.id ASC LIMIT 20
          ) selected
      ) items ON true
     WHERE p.user_id = $1 AND p.id = $2
  `, [ownerId, projectId]);
  const row = result.rows[0];
  if (!row) return undefined;
  if ((typeof row.project.name === "string" && row.project.name.length > 160) ||
      row.tasks.some(({ title }) => title.length > 160)) {
    throw new ProjectContextTooLarge();
  }
  return createProjectContextSnapshot({
    projectId, project: row.project, tasks: row.tasks, capturedAt: row.captured_at.toISOString(),
  });
}
