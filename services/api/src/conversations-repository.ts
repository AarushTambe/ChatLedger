import { createHash } from "node:crypto";
import { pool } from "./db";

export type ConversationProvenance = "unknown" | "user-supplied" | "framer-supplied";
export type SummaryOrigin = "unknown" | "none" | "human-authored" | "ai-generated";

export interface ConversationRecord {
  id: string;
  user_id: string;
  title: string;
  source: string;
  external_ref: string | null;
  summary: string | null;
  summary_origin: SummaryOrigin;
  content_excerpt: string | null;
  excerpt_sha256: string | null;
  provenance: ConversationProvenance;
  started_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface ConversationView {
  id: string;
  projectId: string;
  title: string;
  source: string;
  externalRef: string | null;
  summary: string | null;
  summaryOrigin: SummaryOrigin;
  contentExcerpt: string | null;
  excerptSha256: string | null;
  provenance: ConversationProvenance;
  trustLevel: "untrusted_data";
  linkedTaskIds: string[];
  linkedDecisionIds: string[];
  linkedNodeIds: string[];
  startedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateConversationInput {
  title: string;
  source: string;
  externalRef: string | null;
  summary: string | null;
  summaryOrigin: Exclude<SummaryOrigin, "unknown">;
  contentExcerpt: string | null;
  excerptSha256: string | null;
  provenance: Exclude<ConversationProvenance, "unknown">;
  startedAt: Date | null;
  taskIds: string[];
}

export function sha256Utf8(text: string): string {
  return createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
}

function formatConversation(
  row: ConversationRecord,
  projectId: string,
  linkedTaskIds: string[],
  linkedDecisionIds: string[] = [],
  linkedNodeIds: string[] = [],
): ConversationView {
  return {
    id: row.id,
    projectId,
    title: row.title,
    source: row.source,
    externalRef: row.external_ref,
    summary: row.summary,
    summaryOrigin: row.summary_origin,
    contentExcerpt: row.content_excerpt,
    excerptSha256: row.excerpt_sha256,
    provenance: row.provenance,
    trustLevel: "untrusted_data",
    linkedTaskIds,
    linkedDecisionIds,
    linkedNodeIds,
    startedAt: row.started_at ? row.started_at.toISOString() : null,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

async function readConversationCrossLinks(
  client: { query: typeof pool.query },
  ownerId: string,
  projectId: string,
  conversationId: string,
) {
  const res = await client.query<{
    linked_task_ids: string[] | null;
    linked_decision_ids: string[] | null;
    linked_node_ids: string[] | null;
  }>(
    `SELECT
       COALESCE((SELECT array_agg(tc.task_id ORDER BY tc.task_id ASC)
                 FROM task_conversations tc
                 JOIN tasks t ON t.id = tc.task_id AND t.user_id = $1 AND t.project_id = $2
                 WHERE tc.conversation_id = $3), ARRAY[]::uuid[]) AS linked_task_ids,
       COALESCE((SELECT array_agg(d.id ORDER BY d.id ASC)
                 FROM decisions d
                 WHERE d.user_id = $1 AND d.project_id = $2 AND d.conversation_id = $3), ARRAY[]::uuid[]) AS linked_decision_ids,
       COALESCE((SELECT array_agg(pn.id ORDER BY pn.id ASC)
                 FROM project_nodes pn
                 WHERE pn.user_id = $1 AND pn.project_id = $2
                   AND pn.source_conversation_id = $3 AND pn.lifecycle_state <> 'archived'), ARRAY[]::uuid[]) AS linked_node_ids`,
    [ownerId, projectId, conversationId],
  );
  return {
    linkedTaskIds: res.rows[0]?.linked_task_ids ?? [],
    linkedDecisionIds: res.rows[0]?.linked_decision_ids ?? [],
    linkedNodeIds: res.rows[0]?.linked_node_ids ?? [],
  };
}

export async function listConversations(
  ownerId: string,
  projectId: string,
  options: { taskId?: string; limit: number; offset: number },
) {
  const exists = await pool.query(
    "SELECT 1 FROM projects WHERE user_id = $1 AND id = $2",
    [ownerId, projectId],
  );
  if (exists.rowCount === 0) return undefined;

  const result = await pool.query<
    ConversationRecord & {
      linked_task_ids: string[] | null;
      linked_decision_ids: string[] | null;
      linked_node_ids: string[] | null;
    }
  >(
    `SELECT c.*,
            COALESCE(
              (
                SELECT array_agg(tc2.task_id ORDER BY tc2.task_id ASC)
                FROM task_conversations tc2
                JOIN tasks t2 ON t2.id = tc2.task_id AND t2.user_id = $1 AND t2.project_id = $2
                WHERE tc2.conversation_id = c.id
              ),
              ARRAY[]::uuid[]
            ) AS linked_task_ids,
            COALESCE(
              (
                SELECT array_agg(d2.id ORDER BY d2.id ASC)
                FROM decisions d2
                WHERE d2.user_id = $1 AND d2.project_id = $2 AND d2.conversation_id = c.id
              ),
              ARRAY[]::uuid[]
            ) AS linked_decision_ids,
            COALESCE(
              (
                SELECT array_agg(pn2.id ORDER BY pn2.id ASC)
                FROM project_nodes pn2
                WHERE pn2.user_id = $1 AND pn2.project_id = $2
                  AND pn2.source_conversation_id = c.id AND pn2.lifecycle_state <> 'archived'
              ),
              ARRAY[]::uuid[]
            ) AS linked_node_ids
     FROM conversations c
     JOIN projects_conversations pc
       ON pc.conversation_id = c.id AND pc.user_id = c.user_id AND pc.project_id = $2
     WHERE c.user_id = $1
       AND ($3::uuid IS NULL OR EXISTS (
         SELECT 1 FROM task_conversations tc
         JOIN tasks t ON t.id = tc.task_id AND t.user_id = $1 AND t.project_id = $2
         WHERE tc.conversation_id = c.id AND tc.task_id = $3
       ))
     ORDER BY c.updated_at DESC, c.id ASC
     LIMIT $4 OFFSET $5`,
    [ownerId, projectId, options.taskId ?? null, options.limit + 1, options.offset],
  );

  const hasMore = result.rows.length > options.limit;
  const items = result.rows
    .slice(0, options.limit)
    .map((row) =>
      formatConversation(
        row,
        projectId,
        row.linked_task_ids ?? [],
        row.linked_decision_ids ?? [],
        row.linked_node_ids ?? [],
      ),
    );

  return {
    schemaVersion: 1 as const,
    projectId,
    items,
    hasMore,
    nextOffset: hasMore ? options.offset + items.length : null,
  };
}

export async function createOrReplayConversation(
  ownerId: string,
  projectId: string,
  input: CreateConversationInput,
  idempotencyKey?: string,
) {
  const cleanTitle = input.title.trim();
  const cleanSource = input.source.trim();
  if (!cleanTitle || !cleanSource) {
    throw new Error("Conversation title and source cannot be empty.");
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '1500ms'");

    if (idempotencyKey) {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `conv-create:${ownerId}:${projectId}:${idempotencyKey}`,
      ]);
      const priorEvent = await client.query<{
        entity_id: string;
        payload: {
          title?: string;
          source?: string;
          external_ref?: string | null;
          summary?: string | null;
          summary_origin?: string;
          excerpt_sha256?: string | null;
          provenance?: string;
          started_at?: string | null;
          task_ids?: string[];
          idempotency_v?: number;
        };
      }>(
        `SELECT entity_id, payload
         FROM activity_events
         WHERE user_id = $1 AND project_id = $2
           AND event_type = 'conversation.recorded'
           AND payload ->> 'idempotency_key' = $3
         LIMIT 1`,
        [ownerId, projectId, idempotencyKey],
      );
      const prev = priorEvent.rows[0];
      if (prev) {
        const reqStartedAt = input.startedAt ? input.startedAt.toISOString() : null;
        const reqTaskIds = [...new Set(input.taskIds)].sort();
        const prevTaskIds = Array.isArray(prev.payload.task_ids) ? [...prev.payload.task_ids].sort() : [];
        if (
          prev.payload.idempotency_v !== 2 ||
          prev.payload.title !== cleanTitle ||
          prev.payload.source !== cleanSource ||
          (prev.payload.external_ref ?? null) !== input.externalRef ||
          (prev.payload.summary ?? null) !== input.summary ||
          prev.payload.summary_origin !== input.summaryOrigin ||
          (prev.payload.excerpt_sha256 ?? null) !== input.excerptSha256 ||
          prev.payload.provenance !== input.provenance ||
          (prev.payload.started_at ?? null) !== reqStartedAt ||
          JSON.stringify(prevTaskIds) !== JSON.stringify(reqTaskIds)
        ) {
          await client.query("ROLLBACK");
          return { state: "conflict" as const, error: "Idempotency-Key conflict on conversation." };
        }
        const existingConv = await client.query<ConversationRecord>(
          `SELECT c.* FROM conversations c
           JOIN projects_conversations pc ON pc.conversation_id = c.id AND pc.user_id = c.user_id AND pc.project_id = $2
           WHERE c.user_id = $1 AND c.id = $3`,
          [ownerId, projectId, prev.entity_id],
        );
        if (!existingConv.rows[0]) {
          await client.query("ROLLBACK");
          return { state: "conflict" as const, error: "Conversation receipt target is missing." };
        }
        const links = await readConversationCrossLinks(client, ownerId, projectId, prev.entity_id);
        await client.query("COMMIT");
        return {
          state: "replayed" as const,
          conversation: formatConversation(
            existingConv.rows[0],
            projectId,
            links.linkedTaskIds,
            links.linkedDecisionIds,
            links.linkedNodeIds,
          ),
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

    const uniqueTaskIds = [...new Set(input.taskIds)];
    if (uniqueTaskIds.length > 0) {
      const taskCheck = await client.query<{ id: string }>(
        `SELECT id FROM tasks WHERE user_id = $1 AND project_id = $2 AND id = ANY($3::uuid[])`,
        [ownerId, projectId, uniqueTaskIds],
      );
      if (taskCheck.rowCount !== uniqueTaskIds.length) {
        await client.query("ROLLBACK");
        return { state: "missing" as const };
      }
    }

    if (input.externalRef !== null) {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `conv-ext:${ownerId}:${cleanSource}:${input.externalRef}`,
      ]);
      const existingByRef = await client.query<ConversationRecord>(
        `SELECT * FROM conversations
         WHERE user_id = $1 AND source = $2 AND external_ref = $3
         FOR UPDATE`,
        [ownerId, cleanSource, input.externalRef],
      );
      const existing = existingByRef.rows[0];
      if (existing) {
        const sameProject = await client.query(
          `SELECT 1 FROM projects_conversations WHERE user_id = $1 AND project_id = $2 AND conversation_id = $3`,
          [ownerId, projectId, existing.id],
        );
        if (sameProject.rowCount === 0) {
          await client.query("ROLLBACK");
          return {
            state: "conflict" as const,
            error: "externalRef is already bound to a different project scope.",
          };
        }
        if (
          existing.title !== cleanTitle ||
          existing.summary !== input.summary ||
          existing.summary_origin !== input.summaryOrigin ||
          existing.content_excerpt !== input.contentExcerpt ||
          existing.excerpt_sha256 !== input.excerptSha256 ||
          existing.provenance !== input.provenance
        ) {
          await client.query("ROLLBACK");
          return {
            state: "conflict" as const,
            error: "Conversation with this source and externalRef already exists with different content or provenance.",
          };
        }
        for (const taskId of uniqueTaskIds) {
          await client.query(
            `INSERT INTO task_conversations (task_id, conversation_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
            [taskId, existing.id],
          );
        }
        const links = await readConversationCrossLinks(client, ownerId, projectId, existing.id);
        await client.query("COMMIT");
        return {
          state: "replayed" as const,
          conversation: formatConversation(
            existing,
            projectId,
            links.linkedTaskIds,
            links.linkedDecisionIds,
            links.linkedNodeIds,
          ),
        };
      }
    }

    const inserted = await client.query<ConversationRecord>(
      `INSERT INTO conversations (
         user_id, title, source, external_ref, summary, summary_origin,
         content_excerpt, excerpt_sha256, provenance, started_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING *`,
      [
        ownerId,
        cleanTitle,
        cleanSource,
        input.externalRef,
        input.summary,
        input.summaryOrigin,
        input.contentExcerpt,
        input.excerptSha256,
        input.provenance,
        input.startedAt,
      ],
    );
    const conv = inserted.rows[0];

    await client.query(
      `INSERT INTO projects_conversations (project_id, conversation_id, user_id) VALUES ($1, $2, $3)`,
      [projectId, conv.id, ownerId],
    );
    for (const taskId of uniqueTaskIds) {
      await client.query(
        `INSERT INTO task_conversations (task_id, conversation_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [taskId, conv.id],
      );
    }

    await client.query(
      `INSERT INTO activity_events (user_id, project_id, task_id, conversation_id, event_type, entity_type, entity_id, payload)
       VALUES ($1, $2, $3, $4, 'conversation.recorded', 'conversation', $4, $5::jsonb)`,
      [
        ownerId,
        projectId,
        uniqueTaskIds[0] ?? null,
        conv.id,
        JSON.stringify({
          title: conv.title,
          source: conv.source,
          external_ref: conv.external_ref,
          summary: conv.summary,
          summary_origin: conv.summary_origin,
          excerpt_sha256: conv.excerpt_sha256,
          provenance: conv.provenance,
          started_at: conv.started_at ? conv.started_at.toISOString() : null,
          task_ids: [...uniqueTaskIds].sort(),
          ...(idempotencyKey ? { idempotency_v: 2, idempotency_key: idempotencyKey } : {}),
        }),
      ],
    );

    await client.query("COMMIT");
    return {
      state: "created" as const,
      conversation: formatConversation(conv, projectId, uniqueTaskIds.sort()),
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    const code = (error as { code?: string } | undefined)?.code;
    if (code === "23505") {
      return { state: "conflict" as const, error: "Duplicate externalRef conversation conflict." };
    }
    if (code === "55P03" || code === "40P01" || code === "57014") {
      return { state: "busy" as const };
    }
    throw error;
  } finally {
    client.release();
  }
}

export async function linkConversationToTask(
  ownerId: string,
  projectId: string,
  conversationId: string,
  taskId: string,
) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '1500ms'");
    const valid = await client.query(
      `SELECT 1
       FROM projects_conversations pc
       JOIN tasks t ON t.user_id = pc.user_id AND t.project_id = pc.project_id
       WHERE pc.user_id = $1 AND pc.project_id = $2 AND pc.conversation_id = $3 AND t.id = $4`,
      [ownerId, projectId, conversationId, taskId],
    );
    if (valid.rowCount === 0) {
      await client.query("ROLLBACK");
      return { state: "missing" as const };
    }
    const inserted = await client.query(
      `INSERT INTO task_conversations (task_id, conversation_id) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING task_id`,
      [taskId, conversationId],
    );
    if ((inserted.rowCount ?? 0) > 0) {
      await client.query(
        `INSERT INTO activity_events (user_id, project_id, task_id, conversation_id, event_type, entity_type, entity_id, payload)
         VALUES ($1, $2, $3, $4, 'conversation.task_linked', 'conversation', $4, $5::jsonb)`,
        [ownerId, projectId, taskId, conversationId, JSON.stringify({ task_id: taskId })],
      );
    }
    await client.query("COMMIT");
    return { state: "linked" as const };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    const code = (error as { code?: string } | undefined)?.code;
    if (code === "55P03" || code === "40P01" || code === "57014") {
      return { state: "busy" as const };
    }
    throw error;
  } finally {
    client.release();
  }
}
