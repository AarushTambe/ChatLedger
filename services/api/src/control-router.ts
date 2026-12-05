import express, { type RequestHandler } from "express";
import { controlScope, makeControlPage, parseControlPage } from "./control-page";
import { pool } from "./db";
import { findLocalOwnerId } from "./local-owner";
import { evidenceUuid } from "./task-run-evidence-format";

const timestamp = `to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
type Project = { id: string; name: string; createdAt: string };
type Task = { id: string; title: string; status: string; priority: string; version: number; createdAt: string };
type Run = {
  runId: string;
  mode: string;
  outcome: string;
  checkpointRevision: string;
  artifactSha256: string;
  sourceSha256?: string | null;
  candidateSha256?: string | null;
  testSha256?: string | null;
  reviewContextRevision?: string | null;
  reviewContextAlgorithm?: string | null;
  createdAt: string;
};

export const controlRouter = express.Router();

const listPage = (resource: "projects" | "tasks" | "runs"): RequestHandler => async (req, res) => {
  const projectId = evidenceUuid(req.params.projectId);
  const taskId = evidenceUuid(req.params.taskId);
  if ((resource !== "projects" && !projectId) || (resource === "runs" && !taskId)) {
    res.status(400).json({ error: "Valid project and task scope required." });
    return;
  }
  try {
    const owner = await findLocalOwnerId();
    const scope = controlScope(owner ?? "", JSON.stringify([resource, projectId, taskId]));
    const offset = req.originalUrl.indexOf("?");
    const options = parseControlPage(offset < 0 ? "" : req.originalUrl.slice(offset + 1), scope);
    if (!options) {
      res.status(400).json({ error: "Invalid control page limit or cursor." });
      return;
    }
    if (!owner) {
      if (resource === "projects") res.json({ items: [], nextCursor: null });
      else res.status(404).json({ error: "Project or task not found." });
      return;
    }
    const { limit, boundary } = options;
    const page = [boundary?.createdAt ?? null, boundary?.id ?? null, limit + 1];
    if (resource === "projects") {
      const { rows } = await pool.query<Project>(`
        SELECT id, left(name, 256) AS name, ${timestamp} AS "createdAt"
        FROM projects
        WHERE user_id=$1 AND ($2::timestamptz IS NULL OR (created_at,id) < ($2::timestamptz,$3::uuid))
        ORDER BY created_at DESC,id DESC LIMIT $4
      `, [owner, ...page]);
      res.json(makeControlPage(rows, limit, scope, row => row));
    } else if (resource === "tasks") {
      const { rows } = await pool.query<Task>(`
        SELECT t.id, t.title, t.status, t.priority, t.version, t."createdAt"
        FROM projects p LEFT JOIN LATERAL (
          SELECT id, left(title, 256) AS title, status, priority, version, created_at, ${timestamp} AS "createdAt"
          FROM tasks
          WHERE user_id=p.user_id AND project_id=p.id
            AND ($3::timestamptz IS NULL OR (created_at,id) < ($3::timestamptz,$4::uuid))
          ORDER BY created_at DESC,id DESC LIMIT $5
        ) t ON true WHERE p.user_id=$1 AND p.id=$2
        ORDER BY t.created_at DESC,t.id DESC
      `, [owner, projectId, ...page]);
      if (!rows.length) res.status(404).json({ error: "Project or task not found." });
      else res.json(makeControlPage(rows.filter(row => row.id !== null), limit, scope, row => row));
    } else {
      const { rows } = await pool.query<Run>(`
        SELECT r."runId", r.mode, r.outcome, r."checkpointRevision", r."artifactSha256",
          r."sourceSha256", r."candidateSha256", r."testSha256",
          r."reviewContextRevision", r."reviewContextAlgorithm", r."createdAt"
        FROM tasks t LEFT JOIN LATERAL (
          SELECT run_id AS "runId", mode, outcome, checkpoint_revision AS "checkpointRevision",
            artifact_sha256 AS "artifactSha256", source_sha256 AS "sourceSha256",
            candidate_sha256 AS "candidateSha256", test_sha256 AS "testSha256",
            review_context_revision AS "reviewContextRevision",
            review_context_algorithm AS "reviewContextAlgorithm",
            created_at, ${timestamp} AS "createdAt"
          FROM task_run_evidence
          WHERE user_id=t.user_id AND project_id=t.project_id AND task_id=t.id
            AND ($4::timestamptz IS NULL OR (created_at,run_id) < ($4::timestamptz,$5::uuid))
          ORDER BY created_at DESC,run_id DESC LIMIT $6
        ) r ON true WHERE t.user_id=$1 AND t.project_id=$2 AND t.id=$3
        ORDER BY r.created_at DESC,r."runId" DESC
      `, [owner, projectId, taskId, ...page]);
      if (!rows.length) res.status(404).json({ error: "Project or task not found." });
      else {
        const items = rows.filter(row => row.runId !== null).map((row) => {
          if (row.mode === "managed-local-verified") {
            if (row.reviewContextRevision !== null) return row;
            const { reviewContextRevision: _rcr, reviewContextAlgorithm: _rca, ...managedLegacy } = row;
            return managedLegacy;
          }
          const {
            sourceSha256: _s, candidateSha256: _c, testSha256: _t,
            reviewContextRevision: _rcr, reviewContextAlgorithm: _rca, ...rest
          } = row;
          return rest;
        });
        res.json(makeControlPage(items, limit, scope, row => ({ id: row.runId, createdAt: row.createdAt })));
      }
    }
  } catch {
    res.status(503).json({ error: "Control data unavailable." });
  }
};

controlRouter.get("/projects", listPage("projects"));
controlRouter.get("/projects/:projectId/tasks", listPage("tasks"));
controlRouter.get("/projects/:projectId/tasks/:taskId/runs", listPage("runs"));
