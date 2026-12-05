import { pool } from "./db";
import { lockProjectGraph } from "./project-graph";

export type DecisionStatus = "unknown" | "proposed" | "accepted" | "superseded";

export interface DecisionRecord {
  id: string;
  user_id: string;
  project_id: string;
  task_id: string | null;
  conversation_id: string | null;
  title: string;
  rationale: string | null;
  details: string | null;
  status: DecisionStatus;
  superseded_by_decision_id: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface DecisionView {
  id: string;
  projectId: string;
  taskId: string | null;
  conversationId: string | null;
  title: string;
  rationale: string | null;
  details: string | null;
  status: DecisionStatus;
  supersededByDecisionId: string | null;
  nodeIds: string[];
  createdAt: string;
  updatedAt: string;
}

function formatDecision(d: DecisionRecord, nodeIds: string[] = []): DecisionView {
  return {
    id: d.id,
    projectId: d.project_id,
    taskId: d.task_id,
    conversationId: d.conversation_id,
    title: d.title,
    rationale: d.rationale,
    details: d.details,
    status: d.status,
    supersededByDecisionId: d.superseded_by_decision_id,
    nodeIds,
    createdAt: d.created_at.toISOString(),
    updatedAt: d.updated_at.toISOString(),
  };
}

function isBusyCode(error: unknown): boolean {
  const code = (error as { code?: string } | undefined)?.code;
  return code === "55P03" || code === "40P01" || code === "57014";
}

export async function listDecisions(
  ownerId: string,
  projectId: string,
  options: { taskId?: string; nodeId?: string; status?: DecisionStatus; limit: number; offset: number },
) {
  const exists = await pool.query(
    "SELECT 1 FROM projects WHERE user_id = $1 AND id = $2",
    [ownerId, projectId],
  );
  if (exists.rowCount === 0) return undefined;

  const result = await pool.query<DecisionRecord & { node_ids: string[] | null }>(
    `SELECT d.id, d.user_id, d.project_id, d.task_id, d.conversation_id, d.title,
            d.rationale, d.details, d.status, d.superseded_by_decision_id,
            d.created_at, d.updated_at,
            COALESCE(
              (SELECT array_agg(dn.node_id ORDER BY dn.node_id ASC)
               FROM decision_nodes dn
               WHERE dn.decision_id = d.id AND dn.user_id = d.user_id AND dn.project_id = d.project_id),
              ARRAY[]::uuid[]
            ) AS node_ids
     FROM decisions d
     WHERE d.user_id = $1 AND d.project_id = $2
       AND ($3::uuid IS NULL OR d.task_id = $3)
       AND ($4::text IS NULL OR d.status = $4)
       AND ($5::uuid IS NULL OR EXISTS (
         SELECT 1 FROM decision_nodes dn
         WHERE dn.decision_id = d.id AND dn.user_id = d.user_id
           AND dn.project_id = d.project_id AND dn.node_id = $5
       ))
     ORDER BY
       CASE d.status WHEN 'accepted' THEN 0 WHEN 'proposed' THEN 1 WHEN 'unknown' THEN 2 ELSE 3 END ASC,
       d.updated_at DESC, d.id ASC
     LIMIT $6 OFFSET $7`,
    [ownerId, projectId, options.taskId ?? null, options.status ?? null, options.nodeId ?? null, options.limit + 1, options.offset],
  );

  const hasMore = result.rows.length > options.limit;
  const items = result.rows
    .slice(0, options.limit)
    .map((d) => formatDecision(d, d.node_ids ?? []));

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
  input: {
    title: string;
    rationale?: string | null;
    details?: string | null;
    taskId?: string | null;
    conversationId?: string | null;
    status?: "proposed" | "accepted";
    nodeIds?: string[];
  },
  idempotencyKey?: string,
) {
  const cleanTitle = input.title.trim();
  if (!cleanTitle) throw new Error("Decision title cannot be empty.");
  const rationale = input.rationale ?? null;
  const details = input.details ?? null;
  const taskId = input.taskId ?? null;
  const conversationId = input.conversationId ?? null;
  const initialStatus = input.status ?? "accepted";
  const nodeIds = [...new Set(input.nodeIds ?? [])].sort();

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '1500ms'");

    if (idempotencyKey) {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `decision-create:${ownerId}:${projectId}:${idempotencyKey}`,
      ]);
      const prior = await client.query<{
        entity_id: string;
        payload: {
          title?: string;
          task_id?: string | null;
          conversation_id?: string | null;
          rationale?: string | null;
          details?: string | null;
          status?: string;
          node_ids?: string[];
          idempotency_v?: number;
        };
      }>(
        `SELECT entity_id, payload
         FROM activity_events
         WHERE user_id = $1 AND project_id = $2 AND event_type = 'decision.created'
           AND payload ->> 'idempotency_key' = $3
         LIMIT 1`,
        [ownerId, projectId, idempotencyKey],
      );
      const prev = prior.rows[0];
      if (prev) {
        const prevStatus = prev.payload.status ?? "accepted";
        const prevNodes = Array.isArray(prev.payload.node_ids) ? [...prev.payload.node_ids].sort() : [];
        if (
          prev.payload.title !== cleanTitle ||
          (prev.payload.task_id ?? null) !== taskId ||
          (prev.payload.conversation_id ?? null) !== conversationId ||
          (prev.payload.rationale ?? null) !== rationale ||
          (prev.payload.details ?? null) !== details ||
          prevStatus !== initialStatus ||
          JSON.stringify(prevNodes) !== JSON.stringify(nodeIds)
        ) {
          await client.query("ROLLBACK");
          return { state: "conflict" as const };
        }
        const existing = await client.query<DecisionRecord>(
          `SELECT id, user_id, project_id, task_id, conversation_id, title, rationale, details,
                  status, superseded_by_decision_id, created_at, updated_at
           FROM decisions WHERE user_id = $1 AND project_id = $2 AND id = $3`,
          [ownerId, projectId, prev.entity_id],
        );
        if (!existing.rows[0]) {
          await client.query("ROLLBACK");
          return { state: "conflict" as const };
        }
        const linkedNodes = await client.query<{ node_id: string }>(
          "SELECT node_id FROM decision_nodes WHERE decision_id = $1 AND user_id = $2 AND project_id = $3 ORDER BY node_id ASC",
          [prev.entity_id, ownerId, projectId],
        );
        await client.query("COMMIT");
        return {
          state: "replayed" as const,
          decision: formatDecision(existing.rows[0], linkedNodes.rows.map((r) => r.node_id)),
        };
      }
    }

    await lockProjectGraph(client, projectId);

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

    if (conversationId) {
      const convCheck = await client.query(
        "SELECT 1 FROM projects_conversations WHERE user_id = $1 AND project_id = $2 AND conversation_id = $3",
        [ownerId, projectId, conversationId],
      );
      if (convCheck.rowCount === 0) {
        await client.query("ROLLBACK");
        return { state: "missing" as const };
      }
    }

    if (nodeIds.length > 0) {
      const nodeCheck = await client.query<{ id: string }>(
        `SELECT id FROM project_nodes
         WHERE user_id = $1 AND project_id = $2 AND lifecycle_state <> 'archived' AND id = ANY($3::uuid[])`,
        [ownerId, projectId, nodeIds],
      );
      if (nodeCheck.rowCount !== nodeIds.length) {
        await client.query("ROLLBACK");
        return { state: "missing" as const };
      }
    }

    const inserted = await client.query<DecisionRecord>(
      `INSERT INTO decisions (user_id, project_id, task_id, conversation_id, title, rationale, details, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING id, user_id, project_id, task_id, conversation_id, title, rationale, details,
                 status, superseded_by_decision_id, created_at, updated_at`,
      [ownerId, projectId, taskId, conversationId, cleanTitle, rationale, details, initialStatus],
    );
    const d = inserted.rows[0];

    for (const nodeId of nodeIds) {
      await client.query(
        `INSERT INTO decision_nodes (decision_id, node_id, project_id, user_id) VALUES ($1, $2, $3, $4)`,
        [d.id, nodeId, projectId, ownerId],
      );
    }

    await client.query(
      `INSERT INTO activity_events (user_id, project_id, task_id, conversation_id, event_type, entity_type, entity_id, payload)
       VALUES ($1, $2, $3, $4, 'decision.created', 'decision', $5, $6::jsonb)`,
      [
        ownerId,
        projectId,
        taskId,
        conversationId,
        d.id,
        JSON.stringify({
          title: d.title,
          task_id: d.task_id,
          conversation_id: d.conversation_id,
          rationale: d.rationale,
          details: d.details,
          status: d.status,
          node_ids: nodeIds,
          ...(idempotencyKey ? { idempotency_v: 2, idempotency_key: idempotencyKey } : {}),
        }),
      ],
    );

    await client.query("COMMIT");
    return {
      state: "created" as const,
      decision: formatDecision(d, nodeIds),
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    if (isBusyCode(error)) return { state: "busy" as const };
    throw error;
  } finally {
    client.release();
  }
}

export async function acceptDecision(
  ownerId: string,
  projectId: string,
  decisionId: string,
) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '1500ms'");
    await lockProjectGraph(client, projectId);

    const locked = await client.query<DecisionRecord>(
      `SELECT id, user_id, project_id, task_id, conversation_id, title, rationale, details,
              status, superseded_by_decision_id, created_at, updated_at
       FROM decisions
       WHERE user_id = $1 AND project_id = $2 AND id = $3
       FOR UPDATE`,
      [ownerId, projectId, decisionId],
    );
    const current = locked.rows[0];
    if (!current) {
      await client.query("ROLLBACK");
      return { state: "missing" as const };
    }
    if (current.status === "superseded") {
      await client.query("ROLLBACK");
      return { state: "conflict" as const, error: "Superseded decisions cannot transition back to accepted." };
    }
    let updated = current;
    if (current.status !== "accepted") {
      const res = await client.query<DecisionRecord>(
        `UPDATE decisions
         SET status = 'accepted', updated_at = NOW()
         WHERE user_id = $1 AND project_id = $2 AND id = $3
         RETURNING id, user_id, project_id, task_id, conversation_id, title, rationale, details,
                   status, superseded_by_decision_id, created_at, updated_at`,
        [ownerId, projectId, decisionId],
      );
      updated = res.rows[0];
      await client.query(
        `INSERT INTO activity_events (user_id, project_id, task_id, event_type, entity_type, entity_id, payload)
         VALUES ($1, $2, $3, 'decision.accepted', 'decision', $4, $5::jsonb)`,
        [
          ownerId,
          projectId,
          updated.task_id,
          updated.id,
          JSON.stringify({ previous_status: current.status, new_status: "accepted" }),
        ],
      );
    }
    const nodes = await client.query<{ node_id: string }>(
      "SELECT node_id FROM decision_nodes WHERE decision_id = $1 AND user_id = $2 AND project_id = $3 ORDER BY node_id ASC",
      [decisionId, ownerId, projectId],
    );
    await client.query("COMMIT");
    return { state: "accepted" as const, decision: formatDecision(updated, nodes.rows.map((r) => r.node_id)) };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    if (isBusyCode(error)) return { state: "busy" as const };
    throw error;
  } finally {
    client.release();
  }
}

export async function supersedeDecision(
  ownerId: string,
  projectId: string,
  decisionId: string,
  input: {
    supersededByDecisionId?: string;
    replacement?: {
      title: string;
      rationale?: string | null;
      details?: string | null;
      taskId?: string | null;
      conversationId?: string | null;
      status?: "proposed" | "accepted";
      nodeIds?: string[];
    };
  },
  idempotencyKey?: string,
) {
  if (input.supersededByDecisionId === decisionId) {
    return { state: "conflict" as const, error: "A decision cannot supersede itself." };
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '1500ms'");

    if (idempotencyKey) {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `decision-supersede:${ownerId}:${projectId}:${decisionId}:${idempotencyKey}`,
      ]);
      const prior = await client.query<{
        entity_id: string;
        payload: {
          idempotency_v?: number;
          superseded_by_decision_id?: string;
          mode?: string;
          replacement?: {
            title?: string;
            rationale?: string | null;
            details?: string | null;
            task_id?: string | null;
            conversation_id?: string | null;
            status?: string;
            node_ids?: string[];
          };
        };
      }>(
        `SELECT entity_id, payload
         FROM activity_events
         WHERE user_id = $1 AND project_id = $2 AND entity_id = $3
           AND event_type = 'decision.superseded'
           AND payload ->> 'idempotency_key' = $4
         LIMIT 1`,
        [ownerId, projectId, decisionId, idempotencyKey],
      );
      const prev = prior.rows[0];
      if (prev) {
        if (prev.payload.idempotency_v !== 2) {
          await client.query("ROLLBACK");
          return { state: "conflict" as const, error: "Legacy supersession receipt cannot prove payload equivalence." };
        }
        if (input.supersededByDecisionId) {
          if (prev.payload.mode !== "existing" || prev.payload.superseded_by_decision_id !== input.supersededByDecisionId) {
            await client.query("ROLLBACK");
            return { state: "conflict" as const, error: "Idempotency-Key conflict on supersession." };
          }
        } else if (input.replacement) {
          const rep = input.replacement;
          const prevRep = prev.payload.replacement;
          const reqNodes = [...new Set(rep.nodeIds ?? [])].sort();
          const prevNodes = Array.isArray(prevRep?.node_ids) ? [...prevRep.node_ids].sort() : [];
          if (
            prev.payload.mode !== "replacement" ||
            !prevRep ||
            prevRep.title !== rep.title.trim() ||
            (prevRep.rationale ?? null) !== (rep.rationale ?? null) ||
            (prevRep.details ?? null) !== (rep.details ?? null) ||
            (prevRep.task_id ?? null) !== (rep.taskId ?? null) ||
            (prevRep.conversation_id ?? null) !== (rep.conversationId ?? null) ||
            (prevRep.status ?? "accepted") !== (rep.status ?? "accepted") ||
            JSON.stringify(prevNodes) !== JSON.stringify(reqNodes)
          ) {
            await client.query("ROLLBACK");
            return { state: "conflict" as const, error: "Idempotency-Key conflict on supersession." };
          }
        }
        const cur = await client.query<DecisionRecord>(
          `SELECT id, user_id, project_id, task_id, conversation_id, title, rationale, details,
                  status, superseded_by_decision_id, created_at, updated_at
           FROM decisions WHERE user_id = $1 AND project_id = $2 AND id = $3`,
          [ownerId, projectId, decisionId],
        );
        if (!cur.rows[0] || !cur.rows[0].superseded_by_decision_id) {
          await client.query("ROLLBACK");
          return { state: "conflict" as const, error: "Superseded decision state missing." };
        }
        const rep = await client.query<DecisionRecord>(
          `SELECT id, user_id, project_id, task_id, conversation_id, title, rationale, details,
                  status, superseded_by_decision_id, created_at, updated_at
           FROM decisions WHERE user_id = $1 AND project_id = $2 AND id = $3`,
          [ownerId, projectId, cur.rows[0].superseded_by_decision_id],
        );
        const [sNodes, tNodes] = await Promise.all([
          client.query<{ node_id: string }>(
            "SELECT node_id FROM decision_nodes WHERE decision_id = $1 AND user_id = $2 AND project_id = $3 ORDER BY node_id ASC",
            [cur.rows[0].id, ownerId, projectId],
          ),
          client.query<{ node_id: string }>(
            "SELECT node_id FROM decision_nodes WHERE decision_id = $1 AND user_id = $2 AND project_id = $3 ORDER BY node_id ASC",
            [rep.rows[0].id, ownerId, projectId],
          ),
        ]);
        await client.query("COMMIT");
        return {
          state: "replayed" as const,
          decision: formatDecision(cur.rows[0], sNodes.rows.map((r) => r.node_id)),
          supersededBy: formatDecision(rep.rows[0], tNodes.rows.map((r) => r.node_id)),
        };
      }
    }

    await lockProjectGraph(client, projectId);

    const idsToLock = input.supersededByDecisionId
      ? [decisionId, input.supersededByDecisionId].sort()
      : [decisionId];
    const lockedRes = await client.query<DecisionRecord>(
      `SELECT id, user_id, project_id, task_id, conversation_id, title, rationale, details,
              status, superseded_by_decision_id, created_at, updated_at
       FROM decisions
       WHERE user_id = $1 AND project_id = $2 AND id = ANY($3::uuid[])
       ORDER BY id ASC
       FOR UPDATE`,
      [ownerId, projectId, idsToLock],
    );

    const source = lockedRes.rows.find((r) => r.id === decisionId);
    if (!source) {
      await client.query("ROLLBACK");
      return { state: "missing" as const };
    }
    if (source.status === "superseded") {
      await client.query("ROLLBACK");
      return { state: "conflict" as const, error: "Decision is already superseded." };
    }

    let target: DecisionRecord;
    let targetNodeIds: string[] = [];
    if (input.supersededByDecisionId) {
      const foundTarget = lockedRes.rows.find((r) => r.id === input.supersededByDecisionId);
      if (!foundTarget) {
        await client.query("ROLLBACK");
        return { state: "missing" as const };
      }
      if (foundTarget.status !== "proposed" && foundTarget.status !== "accepted") {
        await client.query("ROLLBACK");
        return {
          state: "conflict" as const,
          error: `Replacement decision must have status 'proposed' or 'accepted' (got '${foundTarget.status}').`,
        };
      }
      const cycleCheck = await client.query<{ cycle: boolean }>(
        `WITH RECURSIVE chain AS (
           SELECT $1::uuid AS id
           UNION ALL
           SELECT d.superseded_by_decision_id
           FROM decisions d
           JOIN chain c ON d.id = c.id
           WHERE d.user_id = $2 AND d.project_id = $3 AND d.superseded_by_decision_id IS NOT NULL
         )
         SELECT EXISTS (SELECT 1 FROM chain WHERE id = $4) AS cycle`,
        [foundTarget.id, ownerId, projectId, source.id],
      );
      if (cycleCheck.rows[0]?.cycle) {
        await client.query("ROLLBACK");
        return { state: "conflict" as const, error: "Circular decision supersession chain detected." };
      }
      target = foundTarget;
      const tNodes = await client.query<{ node_id: string }>(
        "SELECT node_id FROM decision_nodes WHERE decision_id = $1 AND user_id = $2 AND project_id = $3 ORDER BY node_id ASC",
        [target.id, ownerId, projectId],
      );
      targetNodeIds = tNodes.rows.map((r) => r.node_id);
    } else if (input.replacement) {
      const rep = input.replacement;
      const cleanTitle = rep.title.trim();
      if (!cleanTitle) {
        await client.query("ROLLBACK");
        return { state: "conflict" as const, error: "Replacement decision title cannot be empty." };
      }
      const repTaskId = rep.taskId ?? null;
      const repConversationId = rep.conversationId ?? null;
      if (repTaskId) {
        const tCheck = await client.query(
          "SELECT 1 FROM tasks WHERE user_id = $1 AND project_id = $2 AND id = $3",
          [ownerId, projectId, repTaskId],
        );
        if (tCheck.rowCount === 0) {
          await client.query("ROLLBACK");
          return { state: "missing" as const };
        }
      }
      if (repConversationId) {
        const cCheck = await client.query(
          "SELECT 1 FROM projects_conversations WHERE user_id = $1 AND project_id = $2 AND conversation_id = $3",
          [ownerId, projectId, repConversationId],
        );
        if (cCheck.rowCount === 0) {
          await client.query("ROLLBACK");
          return { state: "missing" as const };
        }
      }
      const repNodeIds = [...new Set(rep.nodeIds ?? [])].sort();
      if (repNodeIds.length > 0) {
        const nCheck = await client.query<{ id: string }>(
          `SELECT id FROM project_nodes
           WHERE user_id = $1 AND project_id = $2 AND lifecycle_state <> 'archived' AND id = ANY($3::uuid[])`,
          [ownerId, projectId, repNodeIds],
        );
        if (nCheck.rowCount !== repNodeIds.length) {
          await client.query("ROLLBACK");
          return { state: "missing" as const };
        }
      }
      const inserted = await client.query<DecisionRecord>(
        `INSERT INTO decisions (user_id, project_id, task_id, conversation_id, title, rationale, details, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING id, user_id, project_id, task_id, conversation_id, title, rationale, details,
                   status, superseded_by_decision_id, created_at, updated_at`,
        [ownerId, projectId, repTaskId, repConversationId, cleanTitle, rep.rationale ?? null, rep.details ?? null, rep.status ?? "accepted"],
      );
      target = inserted.rows[0];
      targetNodeIds = repNodeIds;
      for (const nid of targetNodeIds) {
        await client.query(
          "INSERT INTO decision_nodes (decision_id, node_id, project_id, user_id) VALUES ($1, $2, $3, $4)",
          [target.id, nid, projectId, ownerId],
        );
      }
      await client.query(
        `INSERT INTO activity_events (user_id, project_id, task_id, conversation_id, event_type, entity_type, entity_id, payload)
         VALUES ($1, $2, $3, $4, 'decision.created', 'decision', $5, $6::jsonb)`,
        [
          ownerId,
          projectId,
          target.task_id,
          target.conversation_id,
          target.id,
          JSON.stringify({
            title: target.title,
            task_id: target.task_id,
            conversation_id: target.conversation_id,
            rationale: target.rationale,
            details: target.details,
            status: target.status,
            node_ids: targetNodeIds,
          }),
        ],
      );
    } else {
      await client.query("ROLLBACK");
      return { state: "conflict" as const, error: "Provide supersededByDecisionId or replacement." };
    }

    const updatedRes = await client.query<DecisionRecord>(
      `UPDATE decisions
       SET status = 'superseded', superseded_by_decision_id = $1, updated_at = NOW()
       WHERE user_id = $2 AND project_id = $3 AND id = $4
       RETURNING id, user_id, project_id, task_id, conversation_id, title, rationale, details,
                 status, superseded_by_decision_id, created_at, updated_at`,
      [target.id, ownerId, projectId, source.id],
    );
    const updatedSource = updatedRes.rows[0];
    const sourceNodes = await client.query<{ node_id: string }>(
      "SELECT node_id FROM decision_nodes WHERE decision_id = $1 AND user_id = $2 AND project_id = $3 ORDER BY node_id ASC",
      [source.id, ownerId, projectId],
    );

    await client.query(
      `INSERT INTO activity_events (user_id, project_id, task_id, event_type, entity_type, entity_id, payload)
       VALUES ($1, $2, $3, 'decision.superseded', 'decision', $4, $5::jsonb)`,
      [
        ownerId,
        projectId,
        updatedSource.task_id,
        updatedSource.id,
        JSON.stringify({
          previous_status: source.status,
          superseded_by_decision_id: target.id,
          replacement_title: target.title,
          ...(idempotencyKey
            ? {
                idempotency_v: 2,
                idempotency_key: idempotencyKey,
                mode: input.supersededByDecisionId ? "existing" : "replacement",
                ...(input.replacement
                  ? {
                      replacement: {
                        title: target.title,
                        rationale: target.rationale,
                        details: target.details,
                        task_id: target.task_id,
                        conversation_id: target.conversation_id,
                        status: target.status,
                        node_ids: targetNodeIds,
                      },
                    }
                  : {}),
              }
            : {}),
        }),
      ],
    );

    await client.query("COMMIT");
    return {
      state: "superseded" as const,
      decision: formatDecision(updatedSource, sourceNodes.rows.map((r) => r.node_id)),
      supersededBy: formatDecision(target, targetNodeIds),
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    if (isBusyCode(error)) return { state: "busy" as const };
    throw error;
  } finally {
    client.release();
  }
}

export async function linkDecisionNode(
  ownerId: string,
  projectId: string,
  decisionId: string,
  nodeId: string,
) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '1500ms'");
    await lockProjectGraph(client, projectId);

    const decRes = await client.query<{ status: DecisionStatus; task_id: string | null }>(
      "SELECT status, task_id FROM decisions WHERE user_id = $1 AND project_id = $2 AND id = $3 FOR UPDATE",
      [ownerId, projectId, decisionId],
    );
    const dec = decRes.rows[0];
    const nodeRes = await client.query(
      "SELECT 1 FROM project_nodes WHERE user_id = $1 AND project_id = $2 AND id = $3 AND lifecycle_state <> 'archived'",
      [ownerId, projectId, nodeId],
    );
    if (!dec || nodeRes.rowCount === 0) {
      await client.query("ROLLBACK");
      return { state: "missing" as const };
    }
    if (dec.status === "superseded") {
      await client.query("ROLLBACK");
      return { state: "conflict" as const, error: "Superseded decisions cannot modify subsystem node links." };
    }

    const inserted = await client.query(
      `INSERT INTO decision_nodes (decision_id, node_id, project_id, user_id)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (decision_id, node_id) DO NOTHING
       RETURNING node_id`,
      [decisionId, nodeId, projectId, ownerId],
    );
    if ((inserted.rowCount ?? 0) > 0) {
      await client.query(
        `INSERT INTO activity_events (user_id, project_id, task_id, event_type, entity_type, entity_id, payload)
         VALUES ($1, $2, $3, 'decision.node_linked', 'decision', $4, $5::jsonb)`,
        [ownerId, projectId, dec.task_id, decisionId, JSON.stringify({ node_id: nodeId })],
      );
    }
    await client.query("COMMIT");
    return { state: "linked" as const };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    if (isBusyCode(error)) return { state: "busy" as const };
    throw error;
  } finally {
    client.release();
  }
}

export async function unlinkDecisionNode(
  ownerId: string,
  projectId: string,
  decisionId: string,
  nodeId: string,
) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '1500ms'");
    await lockProjectGraph(client, projectId);

    const decRes = await client.query<{ status: DecisionStatus; task_id: string | null }>(
      "SELECT status, task_id FROM decisions WHERE user_id = $1 AND project_id = $2 AND id = $3 FOR UPDATE",
      [ownerId, projectId, decisionId],
    );
    const dec = decRes.rows[0];
    if (!dec) {
      await client.query("ROLLBACK");
      return { state: "missing" as const };
    }
    if (dec.status === "superseded") {
      await client.query("ROLLBACK");
      return { state: "conflict" as const, error: "Superseded decisions cannot modify subsystem node links." };
    }
    const del = await client.query(
      `DELETE FROM decision_nodes
       WHERE decision_id = $1 AND node_id = $2 AND project_id = $3 AND user_id = $4`,
      [decisionId, nodeId, projectId, ownerId],
    );
    if ((del.rowCount ?? 0) === 0) {
      await client.query("ROLLBACK");
      return { state: "missing" as const };
    }
    await client.query(
      `INSERT INTO activity_events (user_id, project_id, task_id, event_type, entity_type, entity_id, payload)
       VALUES ($1, $2, $3, 'decision.node_unlinked', 'decision', $4, $5::jsonb)`,
      [ownerId, projectId, dec.task_id, decisionId, JSON.stringify({ node_id: nodeId })],
    );
    await client.query("COMMIT");
    return { state: "unlinked" as const };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    if (isBusyCode(error)) return { state: "busy" as const };
    throw error;
  } finally {
    client.release();
  }
}
