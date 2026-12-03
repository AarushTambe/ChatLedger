import type { PoolClient } from "pg";
import { pool } from "./db";

export async function lockProjectGraph(
  client: PoolClient,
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
