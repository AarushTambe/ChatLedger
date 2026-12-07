import express, { type ErrorRequestHandler } from "express";
import { controlScope, makeControlPage, parseControlPage } from "./control-page";
import { pool } from "./db";
import { findLocalOwnerId } from "./local-owner";
import { getProject } from "./projects-repository";
import { evidenceUuid } from "./task-run-evidence-format";

const timestamp = `to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const idempotencyPattern = /^[A-Za-z0-9_-]{16,128}$/;

interface ActivityRow {
  id: string;
  project_id: string | null;
  task_id: string | null;
  event_type: string;
  entity_type: string;
  entity_id: string;
  payload: Record<string, unknown>;
  occurredAt: string;
}

export const activityRouter = express.Router({ mergeParams: true });

activityRouter.get("/activity", async (req, res) => {
  const projectId = evidenceUuid((req.params as { id?: string }).id); // :id comes from the parent route via mergeParams
  if (!projectId) {
    res.status(400).json({ error: "Valid project UUID is required." });
    return;
  }
  const queryStart = req.originalUrl.indexOf("?");
  const rawQuery = queryStart === -1 ? "" : req.originalUrl.slice(queryStart + 1);
  const params = new URLSearchParams(rawQuery);
  for (const key of params.keys()) {
    if (key !== "taskId" && key !== "limit" && key !== "cursor") {
      res.status(400).json({ error: "Only taskId, limit, and cursor query parameters are supported." });
      return;
    }
  }
  const taskIdRaw = params.get("taskId");
  const taskId = taskIdRaw === null ? undefined : evidenceUuid(taskIdRaw);
  if (taskIdRaw !== null && !taskId) {
    res.status(400).json({ error: "taskId must be a valid UUID." });
    return;
  }
  const pageParams = new URLSearchParams(params);
  pageParams.delete("taskId");

  try {
    const ownerId = await findLocalOwnerId();
    const project = ownerId ? await getProject(ownerId, projectId) : null;
    if (!ownerId || !project) {
      res.status(404).json({ error: "Project not found." });
      return;
    }
    const scope = controlScope(ownerId, JSON.stringify(["activity", projectId, taskId ?? null]));
    const pageOpts = parseControlPage(pageParams.toString(), scope);
    if (!pageOpts) {
      res.status(400).json({ error: "Invalid activity page limit or cursor." });
      return;
    }
    const { limit, boundary } = pageOpts;
    const { rows } = await pool.query<ActivityRow>(
      `SELECT id, project_id, task_id, event_type, entity_type, entity_id, payload, ${timestamp} AS "occurredAt"
       FROM activity_events
       WHERE user_id = $1 AND project_id = $2
         AND ($3::uuid IS NULL OR task_id = $3)
         AND ($4::timestamptz IS NULL OR (occurred_at, id) < ($4::timestamptz, $5::uuid))
       ORDER BY occurred_at DESC, id DESC
       LIMIT $6`,
      [ownerId, projectId, taskId ?? null, boundary?.createdAt ?? null, boundary?.id ?? null, limit + 1],
    );
    const formatted = rows.map((r) => ({
      id: r.id,
      projectId: r.project_id,
      taskId: r.task_id,
      eventType: r.event_type,
      entityType: r.entity_type,
      entityId: r.entity_id,
      payload: r.payload,
      occurredAt: r.occurredAt,
    }));
    res.json(makeControlPage(formatted, limit, scope, (item) => ({ id: item.id, createdAt: item.occurredAt })));
  } catch {
    res.status(503).json({ error: "Activity history unavailable." });
  }
});

activityRouter.post("/tasks/:taskId/milestones", express.json({ limit: "2kb", inflate: false }), async (req, res) => {
  const projectId = evidenceUuid((req.params as { id?: string }).id); // :id comes from the parent route via mergeParams
  const taskId = evidenceUuid(req.params.taskId);
  const keyHeaders = req.headersDistinct["idempotency-key"];
  const key = keyHeaders?.length === 1 ? keyHeaders[0] : undefined;
  const { milestone, summary, kind } = req.body ?? {};
  if (!projectId || !taskId || !key || !idempotencyPattern.test(key) ||
      typeof milestone !== "string" || !milestone.trim() || milestone.trim().length > 160) {
    res.status(400).json({ error: "Valid projectId, taskId, Idempotency-Key (16–128 chars), and milestone (<=160 chars) are required." });
    return;
  }
  if (summary !== undefined && summary !== null && (typeof summary !== "string" || summary.length > 320)) {
    res.status(400).json({ error: "summary must be null or string <= 320 chars." });
    return;
  }
  if (kind !== undefined && (typeof kind !== "string" || !/^[a-z0-9_.-]{1,40}$/.test(kind))) {
    res.status(400).json({ error: "kind must match ^[a-z0-9_.-]{1,40}$." });
    return;
  }

  const cleanMilestone = milestone.trim();
  const cleanSummary = summary ?? null;
  const cleanKind = kind ?? "milestone";

  const client = await pool.connect();
  try {
    const ownerId = await findLocalOwnerId();
    if (!ownerId) {
      res.status(404).json({ error: "Task not found." });
      return;
    }
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '1500ms'");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
      `task-milestone:${ownerId}:${projectId}:${taskId}:${key}`,
    ]);
    const prior = await client.query<{
      id: string;
      payload: { milestone?: string; summary?: string | null; kind?: string };
      occurredAt: string;
    }>(
      `SELECT id, payload, ${timestamp} AS "occurredAt"
       FROM activity_events
       WHERE user_id = $1 AND project_id = $2 AND task_id = $3
         AND event_type = 'task.milestone_recorded'
         AND payload ->> 'idempotency_key' = $4
       LIMIT 1`,
      [ownerId, projectId, taskId, key],
    );
    const prev = prior.rows[0];
    if (prev) {
      if (prev.payload.milestone !== cleanMilestone || (prev.payload.summary ?? null) !== cleanSummary || prev.payload.kind !== cleanKind) {
        await client.query("ROLLBACK");
        res.status(409).json({ error: "Idempotency-Key conflict." });
        return;
      }
      await client.query("COMMIT");
      res.status(200).json({
        schemaVersion: 1,
        event: {
          id: prev.id,
          projectId,
          taskId,
          eventType: "task.milestone_recorded",
          milestone: cleanMilestone,
          summary: cleanSummary,
          kind: cleanKind,
          occurredAt: prev.occurredAt,
        },
      });
      return;
    }

    const taskCheck = await client.query(
      "SELECT 1 FROM tasks WHERE user_id = $1 AND project_id = $2 AND id = $3",
      [ownerId, projectId, taskId],
    );
    if (taskCheck.rowCount === 0) {
      await client.query("ROLLBACK");
      res.status(404).json({ error: "Task not found." });
      return;
    }

    const inserted = await client.query<{ id: string; occurredAt: string }>(
      `INSERT INTO activity_events (user_id, project_id, task_id, event_type, entity_type, entity_id, payload)
       VALUES ($1, $2, $3, 'task.milestone_recorded', 'task', $3, $4::jsonb)
       RETURNING id, ${timestamp} AS "occurredAt"`,
      [
        ownerId,
        projectId,
        taskId,
        JSON.stringify({
          milestone: cleanMilestone,
          summary: cleanSummary,
          kind: cleanKind,
          idempotency_key: key,
        }),
      ],
    );
    await client.query("COMMIT");
    res.status(201).json({
      schemaVersion: 1,
      event: {
        id: inserted.rows[0].id,
        projectId,
        taskId,
        eventType: "task.milestone_recorded",
        milestone: cleanMilestone,
        summary: cleanSummary,
        kind: cleanKind,
        occurredAt: inserted.rows[0].occurredAt,
      },
    });
  } catch {
    await client.query("ROLLBACK").catch(() => {});
    res.status(503).json({ error: "Unable to record milestone." });
  } finally {
    client.release();
  }
});

const invalidBody: ErrorRequestHandler = (error, _req, res, _next) => {
  const status = [400, 413, 415].includes(error.status) ? error.status : 503;
  res.status(status).json({ error: "Invalid milestone request." });
};
activityRouter.use(invalidBody);
