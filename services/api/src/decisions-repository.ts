import { pool } from "./db";

export interface DecisionRecord {
  id: string;
  user_id: string;
  project_id: string;
  task_id: string | null;
  conversation_id: string | null;
  title: string;
  rationale: string | null;
  details: string | null;
  created_at: Date;
  updated_at: Date;
}

export async function listDecisions(
  ownerId: string,
  projectId: string,
  options: { taskId?: string; limit: number; offset: number },
) {
  const exists = await pool.query(
    "SELECT 1 FROM projects WHERE user_id = $1 AND id = $2",
    [ownerId, projectId],
  );
  if (exists.rowCount === 0) return undefined;

  const result = await pool.query<DecisionRecord>(
    `SELECT id, user_id, project_id, task_id, conversation_id, title, rationale, details, created_at, updated_at
     FROM decisions
     WHERE user_id = $1 AND project_id = $2
       AND ($3::uuid IS NULL OR task_id = $3)
     ORDER BY updated_at DESC, id ASC
     LIMIT $4 OFFSET $5`,
    [ownerId, projectId, options.taskId ?? null, options.limit + 1, options.offset],
  );

  const hasMore = result.rows.length > options.limit;
  const items = result.rows.slice(0, options.limit).map((d) => ({
    id: d.id,
    projectId: d.project_id,
    taskId: d.task_id,
    title: d.title,
    rationale: d.rationale,
    details: d.details,
    createdAt: d.created_at.toISOString(),
    updatedAt: d.updated_at.toISOString(),
  }));

  return {
    schemaVersion: 1 as const,
    projectId,
    items,
    hasMore,
    nextOffset: hasMore ? options.offset + items.length : null,
  };
}

export async function createDecision(
  ownerId: string,
  projectId: string,
  input: { title: string; rationale?: string | null; details?: string | null; taskId?: string | null },
  idempotencyKey?: string,
) {
  const cleanTitle = input.title.trim();
  if (!cleanTitle) throw new Error("Decision title cannot be empty.");
  const rationale = input.rationale ?? null;
  const details = input.details ?? null;
  const taskId = input.taskId ?? null;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '1500ms'");

    if (idempotencyKey) {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `decision-create:${ownerId}:${projectId}:${idempotencyKey}`,
      ]);
      const prior = await client.query<{ entity_id: string; payload: { title?: string; task_id?: string | null; rationale?: string | null; details?: string | null } }>(
        `SELECT entity_id, payload
         FROM activity_events
         WHERE user_id = $1 AND project_id = $2 AND event_type = 'decision.created'
           AND payload ->> 'idempotency_key' = $3
         LIMIT 1`,
        [ownerId, projectId, idempotencyKey],
      );
      const prev = prior.rows[0];
      if (prev) {
        if (
          prev.payload.title !== cleanTitle ||
          (prev.payload.task_id ?? null) !== taskId ||
          (prev.payload.rationale ?? null) !== rationale ||
          (prev.payload.details ?? null) !== details
        ) {
          await client.query("ROLLBACK");
          return { state: "conflict" as const };
        }
        const existing = await client.query<DecisionRecord>(
          `SELECT id, user_id, project_id, task_id, conversation_id, title, rationale, details, created_at, updated_at
           FROM decisions WHERE user_id = $1 AND project_id = $2 AND id = $3`,
          [ownerId, projectId, prev.entity_id],
        );
        if (!existing.rows[0]) {
          await client.query("ROLLBACK");
          return { state: "conflict" as const };
        }
        const d = existing.rows[0];
        await client.query("COMMIT");
        return {
          state: "replayed" as const,
          decision: {
            id: d.id,
            projectId: d.project_id,
            taskId: d.task_id,
            title: d.title,
            rationale: d.rationale,
            details: d.details,
            createdAt: d.created_at.toISOString(),
            updatedAt: d.updated_at.toISOString(),
          },
        };
      }
    }

    const projectCheck = await client.query(
      "SELECT 1 FROM projects WHERE user_id = $1 AND id = $2",
      [ownerId, projectId],
    );
    if (projectCheck.rowCount === 0) {
      await client.query("ROLLBACK");
      return { state: "missing" as const };
    }

    if (taskId) {
      const taskCheck = await client.query(
        "SELECT 1 FROM tasks WHERE user_id = $1 AND project_id = $2 AND id = $3",
        [ownerId, projectId, taskId],
      );
      if (taskCheck.rowCount === 0) {
        await client.query("ROLLBACK");
        return { state: "missing" as const };
      }
    }

    const inserted = await client.query<DecisionRecord>(
      `INSERT INTO decisions (user_id, project_id, task_id, title, rationale, details)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, user_id, project_id, task_id, conversation_id, title, rationale, details, created_at, updated_at`,
      [ownerId, projectId, taskId, cleanTitle, rationale, details],
    );
    const d = inserted.rows[0];

    await client.query(
      `INSERT INTO activity_events (user_id, project_id, task_id, event_type, entity_type, entity_id, payload)
       VALUES ($1, $2, $3, 'decision.created', 'decision', $4, $5::jsonb)`,
      [
        ownerId,
        projectId,
        taskId,
        d.id,
        JSON.stringify({
          title: d.title,
          task_id: d.task_id,
          rationale: d.rationale,
          details: d.details,
          ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
        }),
      ],
    );

    await client.query("COMMIT");
    return {
      state: "created" as const,
      decision: {
        id: d.id,
        projectId: d.project_id,
        taskId: d.task_id,
        title: d.title,
        rationale: d.rationale,
        details: d.details,
        createdAt: d.created_at.toISOString(),
        updatedAt: d.updated_at.toISOString(),
      },
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
