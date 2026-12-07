import { pool } from "./db";
import { readProjectGraph, readReviewContextRevision, REVIEW_CONTEXT_ALGORITHM } from "./project-graph";

const MAX_BYTES = 16 * 1024;

function clip(value: string | null | undefined, max: number): { text: string | null; truncated: boolean } {
  if (value === null || value === undefined) return { text: null, truncated: false };
  if (value.length <= max) return { text: value, truncated: false };
  return { text: value.slice(0, max), truncated: true };
}

export async function readTaskContext(ownerId: string, projectId: string, taskId: string) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");

    const core = await client.query<{
      project_name: string;
      project_updated_at: Date;
      id: string;
      parent_task_id: string | null;
      title: string;
      description: string | null;
      acceptance_criteria: string | null;
      status: string;
      priority: string;
      version: number;
      updated_at: Date;
      captured_at: Date;
    }>(
      `SELECT p.name AS project_name, p.updated_at AS project_updated_at,
              t.id, t.parent_task_id, t.title, t.description, t.acceptance_criteria,
              t.status, t.priority, t.version, t.updated_at, statement_timestamp() AS captured_at
         FROM tasks t
         JOIN projects p ON p.id = t.project_id AND p.user_id = t.user_id
        WHERE t.user_id = $1 AND t.project_id = $2 AND t.id = $3`,
      [ownerId, projectId, taskId],
    );
    const row = core.rows[0];
    if (!row) {
      await client.query("ROLLBACK");
      return undefined;
    }

    const graph = await readProjectGraph(ownerId, projectId, client);
    const reviewContextRevision = graph
      ? await readReviewContextRevision(ownerId, projectId, taskId, client, graph.revision)
      : undefined;

    const parentRes = row.parent_task_id
      ? await client.query<{ id: string; title: string; status: string; version: number }>(
          "SELECT id, left(title, 160) AS title, status, version FROM tasks WHERE user_id = $1 AND project_id = $2 AND id = $3",
          [ownerId, projectId, row.parent_task_id],
        )
      : { rows: [] as { id: string; title: string; status: string; version: number }[] };
    const subtasksRes = await client.query<{ id: string; title: string; status: string; version: number }>(
      `SELECT id, left(title, 160) AS title, status, version
         FROM tasks WHERE user_id = $1 AND project_id = $2 AND parent_task_id = $3
        ORDER BY updated_at DESC, id ASC LIMIT 11`,
      [ownerId, projectId, taskId],
    );
    const prereqRes = await client.query<{ id: string; title: string; status: string; version: number }>(
      `SELECT t.id, left(t.title, 160) AS title, t.status, t.version
         FROM task_dependencies td
         JOIN tasks t ON t.id = td.depends_on_task_id AND t.user_id = $1
        WHERE td.task_id = $2
        ORDER BY td.created_at ASC, t.id ASC LIMIT 11`,
      [ownerId, taskId],
    );
    const depRes = await client.query<{ id: string; title: string; status: string; version: number }>(
      `SELECT t.id, left(t.title, 160) AS title, t.status, t.version
         FROM task_dependencies td
         JOIN tasks t ON t.id = td.task_id AND t.user_id = $1
        WHERE td.depends_on_task_id = $2
        ORDER BY td.created_at ASC, t.id ASC LIMIT 11`,
      [ownerId, taskId],
    );
    const nodesRes = await client.query<{
      id: string;
      name: string;
      node_type: string;
      lifecycle_state: string;
      relative_path: string | null;
      relationship: string;
    }>(
      `SELECT pn.id, left(pn.name, 160) AS name, pn.node_type, pn.lifecycle_state,
              left(pn.relative_path, 240) AS relative_path, tn.relationship
         FROM task_nodes tn
         JOIN project_nodes pn ON pn.id = tn.node_id AND pn.user_id = tn.user_id
        WHERE tn.user_id = $1 AND tn.task_id = $2 AND pn.project_id = $3
        ORDER BY tn.created_at ASC, pn.id ASC LIMIT 11`,
      [ownerId, taskId, projectId],
    );
    const repoLinksRes = await client.query<{
      id: string;
      repository_id: string;
      selection_id: string;
      node_id: string;
      evidence_note: string;
      source_revision: string;
      created_at: Date;
    }>(
      `SELECT l.id, l.repository_id, l.selection_id, l.node_id, left(l.evidence_note, 160) AS evidence_note,
              o.source_revision, l.created_at
         FROM task_repository_links l
         JOIN repository_graph_observations o
           ON o.user_id = l.user_id AND o.project_id = l.project_id
          AND o.repository_id = l.repository_id AND o.selection_id = l.selection_id
        WHERE l.user_id = $1 AND l.project_id = $2 AND l.task_id = $3
        ORDER BY l.created_at DESC, l.id ASC LIMIT 11`,
      [ownerId, projectId, taskId],
    );
    const decisionsRes = await client.query<{
      id: string;
      title: string;
      rationale: string | null;
      details: string | null;
      task_id: string | null;
      conversation_id: string | null;
      status: string;
      superseded_by_decision_id: string | null;
      node_ids: string[] | null;
      scope_kind: string;
      updated_at: Date;
    }>(
      `SELECT d.id, left(d.title, 160) AS title, left(d.rationale, 200) AS rationale,
              left(d.details, 200) AS details, d.task_id, d.conversation_id, d.status, d.superseded_by_decision_id,
              COALESCE(
                (SELECT array_agg(dn.node_id ORDER BY dn.node_id ASC)
                 FROM decision_nodes dn
                 WHERE dn.decision_id = d.id AND dn.user_id = $1 AND dn.project_id = $2),
                ARRAY[]::uuid[]
              ) AS node_ids,
              CASE
                WHEN d.task_id = $3 THEN 'task'
                WHEN EXISTS (
                  SELECT 1 FROM decision_nodes dn
                  WHERE dn.decision_id = d.id AND dn.user_id = $1 AND dn.project_id = $2
                ) THEN 'subsystem'
                ELSE 'project'
              END AS scope_kind,
              d.updated_at
         FROM decisions d
        WHERE d.user_id = $1 AND d.project_id = $2
          AND (
            d.task_id = $3
            OR (
              d.task_id IS NULL
              AND (
                NOT EXISTS (
                  SELECT 1 FROM decision_nodes dn
                  WHERE dn.decision_id = d.id AND dn.user_id = $1 AND dn.project_id = $2
                )
                OR EXISTS (
                  SELECT 1 FROM decision_nodes dn
                  JOIN task_nodes tn ON tn.node_id = dn.node_id AND tn.user_id = $1 AND tn.task_id = $3
                  WHERE dn.decision_id = d.id AND dn.user_id = $1 AND dn.project_id = $2
                )
              )
            )
          )
        ORDER BY
          CASE d.status WHEN 'accepted' THEN 0 WHEN 'proposed' THEN 1 WHEN 'unknown' THEN 2 ELSE 3 END ASC,
          CASE WHEN d.task_id = $3 THEN 0 ELSE 1 END ASC,
          d.updated_at DESC, d.id ASC
        LIMIT 11`,
      [ownerId, projectId, taskId],
    );
    const conversationsRes = await client.query<{
      id: string;
      title: string;
      source: string;
      external_ref: string | null;
      summary: string | null;
      summary_origin: string;
      content_excerpt: string | null;
      excerpt_sha256: string | null;
      provenance: string;
      link_scope: string;
      updated_at: Date;
    }>(
      `SELECT c.id, left(c.title, 160) AS title, c.source, left(c.external_ref, 128) AS external_ref,
              left(c.summary, 320) AS summary, c.summary_origin,
              left(c.content_excerpt, 320) AS content_excerpt, c.excerpt_sha256, c.provenance,
              CASE WHEN tc.task_id IS NOT NULL THEN 'task' ELSE 'project' END AS link_scope,
              c.updated_at
         FROM conversations c
         JOIN projects_conversations pc
           ON pc.conversation_id = c.id AND pc.user_id = c.user_id AND pc.project_id = $2
         LEFT JOIN task_conversations tc
           ON tc.conversation_id = c.id AND tc.task_id = $3
        WHERE c.user_id = $1
        ORDER BY CASE WHEN tc.task_id IS NOT NULL THEN 0 ELSE 1 END ASC, c.updated_at DESC, c.id ASC
        LIMIT 6`,
      [ownerId, projectId, taskId],
    );
    const evidenceRes = await client.query<{
      run_id: string;
      mode: string;
      outcome: string;
      checkpoint_revision: string;
      artifact_sha256: string;
      source_sha256: string | null;
      candidate_sha256: string | null;
      test_sha256: string | null;
      review_context_revision: string | null;
      review_context_algorithm: string | null;
      created_at: Date;
    }>(
      `SELECT run_id, mode, outcome, checkpoint_revision, artifact_sha256,
              source_sha256, candidate_sha256, test_sha256,
              review_context_revision, review_context_algorithm, created_at
         FROM task_run_evidence
        WHERE user_id = $1 AND project_id = $2 AND task_id = $3
        ORDER BY created_at DESC, run_id ASC LIMIT 11`,
      [ownerId, projectId, taskId],
    );
    const attemptsRes = await client.query<{
      attempt_id: string;
      role: string;
      state: string;
      attempt_number: number;
      retry_of_attempt_id: string | null;
      reason_code: string | null;
      updated_at: Date;
    }>(
      `SELECT attempt_id, role, state, attempt_number, retry_of_attempt_id, reason_code, updated_at
         FROM execution_attempts
        WHERE user_id = $1 AND project_id = $2 AND task_id = $3
        ORDER BY created_at DESC, attempt_id DESC LIMIT 6`,
      [ownerId, projectId, taskId],
    );
    const activityRes = await client.query<{ event_type: string; occurred_at: Date; payload: Record<string, unknown> }>(
      `SELECT event_type, occurred_at, payload
         FROM activity_events
        WHERE user_id = $1 AND project_id = $2 AND task_id = $3
        ORDER BY occurred_at DESC, id ASC LIMIT 11`,
      [ownerId, projectId, taskId],
    );

    await client.query("COMMIT");

    const titleClip = clip(row.title, 200);
    const descClip = clip(row.description, 600);
    const accClip = clip(row.acceptance_criteria, 600);
    const projectNameClip = clip(row.project_name, 160);

    const prerequisites = prereqRes.rows.slice(0, 10);
    const blockers: { kind: string; taskId?: string; message: string }[] = [];
    if (row.status === "Blocked") {
      blockers.push({ kind: "task_status", taskId: row.id, message: "Task canonical status is Blocked." });
    }
    for (const prereq of prerequisites) {
      if (prereq.status !== "Done") {
        blockers.push({
          kind: "unfinished_prerequisite",
          taskId: prereq.id,
          message: `Prerequisite ${prereq.id} is ${prereq.status}.`,
        });
      }
    }

    const payload = {
      schemaVersion: 1 as const,
      source: "chatledger" as const,
      provenance: "canonical" as const,
      capturedAt: row.captured_at.toISOString(),
      project: {
        id: projectId,
        name: projectNameClip.text,
        updatedAt: row.project_updated_at.toISOString(),
      },
      graph: graph ? {
        revision: graph.revision,
        ...(reviewContextRevision ? {
          reviewContextRevision,
          reviewContextAlgorithm: REVIEW_CONTEXT_ALGORITHM,
        } : {}),
        partial: graph.partial,
      } : null,
      task: {
        id: row.id,
        parentTaskId: row.parent_task_id,
        title: titleClip.text,
        description: descClip.text,
        acceptanceCriteria: accClip.text,
        status: row.status,
        priority: row.priority,
        version: row.version,
        updatedAt: row.updated_at.toISOString(),
      },
      parentTask: parentRes.rows[0] ?? null,
      subtasks: subtasksRes.rows.slice(0, 10),
      dependencies: {
        prerequisites,
        dependents: depRes.rows.slice(0, 10),
      },
      logicalNodes: nodesRes.rows.slice(0, 10).map((n) => ({
        id: n.id,
        name: n.name,
        nodeType: n.node_type,
        lifecycleState: n.lifecycle_state,
        relativePath: n.relative_path,
        relationship: n.relationship,
        provenance: "declared" as const,
      })),
      repositoryLinks: repoLinksRes.rows.slice(0, 10).map((l) => ({
        id: l.id,
        repositoryId: l.repository_id,
        selectionId: l.selection_id,
        nodeId: l.node_id,
        evidenceNote: l.evidence_note,
        sourceRevision: l.source_revision,
        createdAt: l.created_at.toISOString(),
        provenance: "observed" as const,
      })),
      decisions: decisionsRes.rows.slice(0, 10).map((d) => ({
        id: d.id,
        title: d.title,
        rationale: d.rationale,
        details: d.details,
        taskId: d.task_id,
        conversationId: d.conversation_id,
        status: d.status,
        supersededByDecisionId: d.superseded_by_decision_id,
        nodeIds: d.node_ids ?? [],
        scope: d.scope_kind,
        updatedAt: d.updated_at.toISOString(),
      })),
      recentConversations: conversationsRes.rows.slice(0, 5).map((c) => ({
        id: c.id,
        title: c.title,
        source: c.source,
        externalRef: c.external_ref,
        summary: c.summary,
        summaryOrigin: c.summary_origin,
        contentExcerpt: c.content_excerpt,
        excerptSha256: c.excerpt_sha256,
        provenance: c.provenance,
        linkScope: c.link_scope,
        trustLevel: "untrusted_data" as const,
        updatedAt: c.updated_at.toISOString(),
      })),
      recentEvidence: evidenceRes.rows.slice(0, 10).map((e) => ({
        runId: e.run_id,
        mode: e.mode,
        outcome: e.outcome,
        checkpointRevision: e.checkpoint_revision,
        artifactSha256: e.artifact_sha256,
        ...(e.mode === "managed-local-verified"
          ? {
              sourceSha256: e.source_sha256,
              candidateSha256: e.candidate_sha256,
              testSha256: e.test_sha256,
              ...(e.review_context_revision !== null ? {
                reviewContextRevision: e.review_context_revision,
                reviewContextAlgorithm: e.review_context_algorithm,
              } : {}),
            }
          : {}),
        createdAt: e.created_at.toISOString(),
      })),
      recentAttempts: attemptsRes.rows.slice(0, 5).map((a) => ({
        attemptId: a.attempt_id,
        role: a.role,
        state: a.state,
        attemptNumber: a.attempt_number,
        retryOfAttemptId: a.retry_of_attempt_id,
        reasonCode: a.reason_code,
        updatedAt: a.updated_at.toISOString(),
      })),
      recentActivity: activityRes.rows.slice(0, 10).map((a) => ({
        eventType: a.event_type,
        occurredAt: a.occurred_at.toISOString(),
        payload: a.payload,
      })),
      blockers,
      omissions: {
        textTruncated: titleClip.truncated || descClip.truncated || accClip.truncated || projectNameClip.truncated,
        subtasksTruncated: subtasksRes.rows.length > 10,
        prerequisitesTruncated: prereqRes.rows.length > 10,
        dependentsTruncated: depRes.rows.length > 10,
        logicalNodesTruncated: nodesRes.rows.length > 10,
        repositoryLinksTruncated: repoLinksRes.rows.length > 10,
        decisionsTruncated: decisionsRes.rows.length > 10,
        conversationsTruncated: conversationsRes.rows.length > 5,
        evidenceTruncated: evidenceRes.rows.length > 10,
        attemptsTruncated: attemptsRes.rows.length > 5,
        activityTruncated: activityRes.rows.length > 10,
      },
    };

    const fits = () => Buffer.byteLength(JSON.stringify(payload), "utf8") <= MAX_BYTES;
    if (!fits() && payload.recentConversations.length > 0) {
      payload.recentConversations = payload.recentConversations.map((c) => ({ ...c, contentExcerpt: null }));
      payload.omissions.conversationsTruncated = true;
    }
    if (!fits() && payload.recentConversations.length > 0) {
      payload.recentConversations = [];
      payload.omissions.conversationsTruncated = true;
    }
    if (!fits()) {
      payload.recentActivity = payload.recentActivity.slice(0, 3);
      payload.omissions.activityTruncated = true;
    }
    if (!fits()) {
      payload.decisions = payload.decisions.slice(0, 3);
      payload.repositoryLinks = payload.repositoryLinks.slice(0, 3);
      payload.logicalNodes = payload.logicalNodes.slice(0, 3);
      payload.omissions.decisionsTruncated = true;
      payload.omissions.repositoryLinksTruncated = true;
      payload.omissions.logicalNodesTruncated = true;
      payload.recentAttempts = payload.recentAttempts.slice(0, 2);
      payload.omissions.attemptsTruncated = true;
    }
    if (!fits()) {
      payload.task.description = clip(payload.task.description, 120).text;
      payload.task.acceptanceCriteria = clip(payload.task.acceptanceCriteria, 120).text;
      payload.omissions.textTruncated = true;
    }
    if (!fits()) {
      payload.recentActivity = [];
      payload.decisions = [];
      payload.recentAttempts = [];
      payload.omissions.attemptsTruncated = true;
      payload.omissions.activityTruncated = true;
      payload.omissions.decisionsTruncated = true;
    }

    return payload;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
