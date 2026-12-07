import type { ClientBase, PoolClient } from "pg";
import { pool } from "./db";

export async function lockProjectGraph(
  client: ClientBase,
  ...projectIds: (string | null | undefined)[]
): Promise<void> {
  const unique = [...new Set(projectIds.filter((id): id is string => Boolean(id)))];
  if (unique.length === 0) return;
  await client.query("SET LOCAL lock_timeout = '1500ms'");
  await client.query(
    `SELECT pg_advisory_xact_lock(hashtext('chatledger:project_graph'), h)
     FROM (
       SELECT DISTINCT hashtext(id) AS h
       FROM unnest($1::text[]) AS id
       ORDER BY h ASC
     ) sorted`,
    [unique],
  );
}

export async function readFullProjectRevision(ownerId: string, projectId: string, client?: PoolClient): Promise<string | undefined> {
  const result = await (client ?? pool).query<{ full_revision: string }>(`
    WITH project_scope AS (
      SELECT id, user_id, name, updated_at FROM projects WHERE user_id = $1 AND id = $2
    ), node_digests AS (
      SELECT string_agg(
        encode(sha256(convert_to(
          jsonb_build_array(
            'node', n.id, n.parent_id, n.name, n.node_type, n.lifecycle_state,
            n.relative_path, n.version, to_char(n.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
          )::text,
          'UTF8'
        )), 'hex'),
        '' ORDER BY n.id ASC
      ) AS digest
      FROM project_nodes n
      JOIN project_scope p ON n.project_id = p.id AND n.user_id = p.user_id
      WHERE n.lifecycle_state <> 'archived'
    ), task_digests AS (
      SELECT string_agg(
        encode(sha256(convert_to(
          jsonb_build_array(
            'task', t.id, t.parent_task_id, t.title, t.status, t.version,
            to_char(t.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
          )::text,
          'UTF8'
        )), 'hex'),
        '' ORDER BY t.id ASC
      ) AS digest
      FROM tasks t
      JOIN project_scope p ON t.project_id = p.id AND t.user_id = p.user_id
    ), dep_digests AS (
      SELECT string_agg(
        encode(sha256(convert_to(
          jsonb_build_array(
            'dep', d.task_id, d.depends_on_task_id,
            to_char(d.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
          )::text,
          'UTF8'
        )), 'hex'),
        '' ORDER BY d.task_id ASC, d.depends_on_task_id ASC
      ) AS digest
      FROM task_dependencies d
      JOIN tasks s ON s.id = d.task_id
      JOIN project_scope p ON s.project_id = p.id AND s.user_id = p.user_id
      JOIN tasks target ON target.id = d.depends_on_task_id AND target.user_id = p.user_id
    )
    SELECT encode(sha256(convert_to(
      'chatledger:project-graph:v2|' ||
      encode(sha256(convert_to(
        jsonb_build_array('project', p.id, p.name, to_char(p.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))::text,
        'UTF8'
      )), 'hex') || '|' ||
      COALESCE((SELECT digest FROM node_digests), '') || '|' ||
      COALESCE((SELECT digest FROM task_digests), '') || '|' ||
      COALESCE((SELECT digest FROM dep_digests), ''),
      'UTF8'
    )), 'hex') AS full_revision
    FROM project_scope p
  `, [ownerId, projectId]);
  return result.rows[0]?.full_revision;
}

export const REVIEW_CONTEXT_ALGORITHM = "review-context:v2" as const;

/**
 * Computes an authoritative SHA-256 digest (`chatledger:review-context:v2`) over every
 * semantic review input for a task (task criteria/status/version, parent, subtasks,
 * blockers/dependencies, task logical nodes + hierarchy descriptions, pinned repository
 * links, applicable project/subsystem/task decisions including lifecycle status & supersession,
 * and full-v2 graph digest), excluding volatile activity_events, task_run_evidence,
 * untrusted conversations, and unrelated tasks' or subsystems' decisions.
 */
export async function readReviewContextRevision(
  ownerId: string,
  projectId: string,
  taskId: string,
  client?: PoolClient,
  knownFullRevision?: string,
): Promise<string | undefined> {
  const db = client ?? pool;
  const fullRevision = knownFullRevision ?? await readFullProjectRevision(ownerId, projectId, client);
  if (!fullRevision) return undefined;

  const result = await db.query<{ review_revision: string }>(`
    WITH target_scope AS (
      SELECT p.id AS project_id, p.user_id, p.name AS project_name, p.description AS project_description, p.updated_at AS project_updated_at,
             t.id AS task_id, t.parent_task_id, t.title, t.description, t.acceptance_criteria, t.status, t.priority, t.version, t.updated_at
      FROM projects p
      JOIN tasks t ON t.project_id = p.id AND t.user_id = p.user_id
      WHERE p.user_id = $1 AND p.id = $2 AND t.id = $3
    ), parent_digest AS (
      SELECT encode(sha256(convert_to(
        jsonb_build_array(
          'parent', pt.id, pt.title, pt.status, pt.version,
          to_char(pt.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
        )::text,
        'UTF8'
      )), 'hex') AS digest
      FROM target_scope s
      JOIN tasks pt ON pt.id = s.parent_task_id AND pt.user_id = s.user_id AND pt.project_id = s.project_id
    ), subtask_digests AS (
      SELECT string_agg(
        encode(sha256(convert_to(
          jsonb_build_array(
            'subtask', st.id, st.title, st.status, st.version,
            to_char(st.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
          )::text,
          'UTF8'
        )), 'hex'),
        '' ORDER BY st.id ASC
      ) AS digest
      FROM tasks st
      JOIN target_scope s ON st.user_id = s.user_id AND st.project_id = s.project_id AND st.parent_task_id = s.task_id
    ), prereq_digests AS (
      SELECT string_agg(
        encode(sha256(convert_to(
          jsonb_build_array(
            'prereq', pr.id, pr.title, pr.status, pr.version,
            to_char(pr.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
            to_char(td.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
          )::text,
          'UTF8'
        )), 'hex'),
        '' ORDER BY pr.id ASC
      ) AS digest
      FROM task_dependencies td
      JOIN target_scope s ON td.task_id = s.task_id
      JOIN tasks pr ON pr.id = td.depends_on_task_id AND pr.user_id = s.user_id AND pr.project_id = s.project_id
    ), dependent_digests AS (
      SELECT string_agg(
        encode(sha256(convert_to(
          jsonb_build_array(
            'dependent', dt.id, dt.title, dt.status, dt.version,
            to_char(dt.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
            to_char(td.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
          )::text,
          'UTF8'
        )), 'hex'),
        '' ORDER BY dt.id ASC
      ) AS digest
      FROM task_dependencies td
      JOIN target_scope s ON td.depends_on_task_id = s.task_id
      JOIN tasks dt ON dt.id = td.task_id AND dt.user_id = s.user_id AND dt.project_id = s.project_id
    ), logical_node_digests AS (
      SELECT string_agg(
        encode(sha256(convert_to(
          jsonb_build_array(
            'task_node', tn.node_id, tn.relationship,
            to_char(tn.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
            pn.parent_id, pn.name, pn.node_type, pn.lifecycle_state, pn.relative_path,
            pn.description, pn.metadata, pn.version,
            to_char(pn.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
          )::text,
          'UTF8'
        )), 'hex'),
        '' ORDER BY tn.node_id ASC
      ) AS digest
      FROM task_nodes tn
      JOIN target_scope s ON tn.task_id = s.task_id AND tn.user_id = s.user_id
      JOIN project_nodes pn ON pn.id = tn.node_id AND pn.user_id = s.user_id AND pn.project_id = s.project_id
    ), node_semantic_digests AS (
      SELECT string_agg(
        encode(sha256(convert_to(
          jsonb_build_array(
            'node_sem', pn.id, pn.description, pn.metadata, pn.version,
            to_char(pn.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
          )::text,
          'UTF8'
        )), 'hex'),
        '' ORDER BY pn.id ASC
      ) AS digest
      FROM project_nodes pn
      JOIN target_scope s ON pn.project_id = s.project_id AND pn.user_id = s.user_id
      WHERE pn.lifecycle_state <> 'archived'
    ), repo_link_digests AS (
      SELECT string_agg(
        encode(sha256(convert_to(
          jsonb_build_array(
            'repo_link', l.id, l.repository_id, l.selection_id, l.node_id, l.evidence_note,
            o.source_revision,
            to_char(l.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
          )::text,
          'UTF8'
        )), 'hex'),
        '' ORDER BY l.id ASC
      ) AS digest
      FROM task_repository_links l
      JOIN target_scope s ON l.user_id = s.user_id AND l.project_id = s.project_id AND l.task_id = s.task_id
      JOIN repository_graph_observations o
        ON o.user_id = l.user_id AND o.project_id = l.project_id
       AND o.repository_id = l.repository_id AND o.selection_id = l.selection_id
    ), decision_digests AS (
      SELECT string_agg(
        encode(sha256(convert_to(
          jsonb_build_array(
            'decision', d.id, d.task_id, d.status, d.superseded_by_decision_id,
            d.title, d.rationale, d.details,
            to_char(d.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
            COALESCE(
              (
                SELECT array_agg(dn.node_id ORDER BY dn.node_id ASC)
                FROM decision_nodes dn
                WHERE dn.decision_id = d.id AND dn.user_id = s.user_id AND dn.project_id = s.project_id
              ),
              ARRAY[]::uuid[]
            )
          )::text,
          'UTF8'
        )), 'hex'),
        '' ORDER BY d.id ASC
      ) AS digest
      FROM decisions d
      JOIN target_scope s ON d.user_id = s.user_id AND d.project_id = s.project_id
      WHERE d.task_id = s.task_id
         OR (
           d.task_id IS NULL
           AND (
             NOT EXISTS (
               SELECT 1 FROM decision_nodes dn
               WHERE dn.decision_id = d.id AND dn.user_id = s.user_id AND dn.project_id = s.project_id
             )
             OR EXISTS (
               SELECT 1
               FROM decision_nodes dn
               JOIN task_nodes tn
                 ON tn.node_id = dn.node_id AND tn.user_id = s.user_id AND tn.task_id = s.task_id
               WHERE dn.decision_id = d.id AND dn.user_id = s.user_id AND dn.project_id = s.project_id
             )
           )
         )
    )
    SELECT encode(sha256(convert_to(
      'chatledger:review-context:v2|' ||
      $4 || '|' ||
      encode(sha256(convert_to(
        jsonb_build_array(
          'scope', s.project_id, s.project_name, s.project_description,
          to_char(s.project_updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
          s.task_id, s.parent_task_id, s.title, s.description, s.acceptance_criteria,
          s.status, s.priority, s.version,
          to_char(s.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
        )::text,
        'UTF8'
      )), 'hex') || '|' ||
      COALESCE((SELECT digest FROM parent_digest), '') || '|' ||
      COALESCE((SELECT digest FROM subtask_digests), '') || '|' ||
      COALESCE((SELECT digest FROM prereq_digests), '') || '|' ||
      COALESCE((SELECT digest FROM dependent_digests), '') || '|' ||
      COALESCE((SELECT digest FROM logical_node_digests), '') || '|' ||
      COALESCE((SELECT digest FROM node_semantic_digests), '') || '|' ||
      COALESCE((SELECT digest FROM repo_link_digests), '') || '|' ||
      COALESCE((SELECT digest FROM decision_digests), ''),
      'UTF8'
    )), 'hex') AS review_revision
    FROM target_scope s
  `, [ownerId, projectId, taskId, fullRevision]);
  return result.rows[0]?.review_revision;
}

export async function readProjectGraph(ownerId: string, projectId: string, client?: PoolClient) {
  const ownClient = client ? undefined : await pool.connect();
  const db = client ?? ownClient!;
  try {
    if (ownClient) {
      await ownClient.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      await ownClient.query("SET LOCAL statement_timeout = '1500ms'");
    } else {
      await db.query("SET LOCAL statement_timeout = '1500ms'");
    }
    const result = await db.query<{
    name: string;
    updated_at: Date;
    captured_at: Date;
    hierarchy: { id: string; parent_id: string | null; name: string; node_type: string; updated_at: string }[];
    tasks: { id: string; parent_task_id: string | null; title: string; status: string; version: number; updated_at: string }[];
    dependencies: { task_id: string; depends_on_task_id: string; created_at: string }[];
  }>(`
    WITH project_scope AS (
      SELECT id, user_id, name, updated_at FROM projects WHERE user_id = $1 AND id = $2
    ), hierarchy AS (
      SELECT n.id, n.parent_id, left(n.name, 160) AS name, n.node_type, n.updated_at
        FROM project_nodes n JOIN project_scope p ON n.project_id = p.id AND n.user_id = p.user_id
       WHERE n.lifecycle_state <> 'archived'
       ORDER BY n.parent_id NULLS FIRST, n.id LIMIT 81
    ), visible_tasks AS (
      SELECT t.id, t.parent_task_id, left(t.title, 160) AS title, t.status, t.version, t.updated_at
        FROM tasks t JOIN project_scope p ON t.project_id = p.id AND t.user_id = p.user_id
       ORDER BY t.updated_at DESC, t.id LIMIT 41
    ), dependencies AS (
      SELECT d.task_id, d.depends_on_task_id, d.created_at FROM task_dependencies d
        JOIN visible_tasks source ON source.id = d.task_id
        JOIN visible_tasks target ON target.id = d.depends_on_task_id
       ORDER BY d.task_id, d.depends_on_task_id LIMIT 161
    )
    SELECT left(p.name, 160) AS name, p.updated_at, statement_timestamp() AS captured_at,
           COALESCE((SELECT jsonb_agg(h ORDER BY h.parent_id NULLS FIRST, h.id) FROM hierarchy h), '[]') AS hierarchy,
           COALESCE((SELECT jsonb_agg(t ORDER BY t.updated_at DESC, t.id) FROM visible_tasks t), '[]') AS tasks,
           COALESCE((SELECT jsonb_agg(d ORDER BY d.task_id, d.depends_on_task_id) FROM dependencies d), '[]') AS dependencies
      FROM project_scope p
  `, [ownerId, projectId]);
  const row = result.rows[0];
  if (!row) return undefined;
  const root = `project:${projectId}`;
  const hierarchy = row.hierarchy.slice(0, 80);
  const tasks = row.tasks.slice(0, 40);
  const nodes = [
    { id: root, kind: "project", label: row.name, source: { table: "projects", id: projectId, updatedAt: row.updated_at.toISOString() } },
    ...hierarchy.map((node) => ({
      id: `node:${node.id}`, kind: node.node_type, label: node.name,
      source: { table: "project_nodes", id: node.id, updatedAt: new Date(node.updated_at).toISOString() },
    })),
    ...tasks.map((task) => ({
      id: `task:${task.id}`, kind: "task", label: task.title, status: task.status,
      source: { table: "tasks", id: task.id, updatedAt: new Date(task.updated_at).toISOString(), version: task.version },
    })),
  ];
  const nodeIds = new Set(nodes.map(({ id }) => id));
  const edges = [
    ...hierarchy.map((node) => ({
      from: node.parent_id ? `node:${node.parent_id}` : root, to: `node:${node.id}`,
      relation: "contains", provenance: "declared",
      source: { table: "project_nodes", id: node.id },
    })),
    ...tasks.map((task) => ({
      from: task.parent_task_id ? `task:${task.parent_task_id}` : root, to: `task:${task.id}`,
      relation: "contains", provenance: "declared",
      source: { table: "tasks", id: task.id },
    })),
    ...row.dependencies.slice(0, 160).map((dependency) => ({
      from: `task:${dependency.task_id}`, to: `task:${dependency.depends_on_task_id}`,
      relation: "depends_on", provenance: "declared",
      source: { table: "task_dependencies", id: `${dependency.task_id}/${dependency.depends_on_task_id}`, createdAt: new Date(dependency.created_at).toISOString() },
    })),
  ].filter(({ from, to }) => nodeIds.has(from) && nodeIds.has(to));
  const schemaVersion = 1;
  const partial = row.hierarchy.length > 80 || row.tasks.length > 40 || row.dependencies.length > 160;
  const revision = await readFullProjectRevision(ownerId, projectId, db);
  if (!revision) {
    if (ownClient) await ownClient.query("ROLLBACK");
    return undefined;
  }
  if (ownClient) await ownClient.query("COMMIT");
  return {
    schemaVersion, revisionAlgorithm: "full-v2" as const, source: "chatledger", projectId, root,
    revision, capturedAt: row.captured_at.toISOString(),
    partial,
    nodes,
    edges,
  };
  } catch (error) {
    if (ownClient) await ownClient.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    ownClient?.release();
  }
}
