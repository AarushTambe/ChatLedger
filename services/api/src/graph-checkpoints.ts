import { pool } from "./db";
import { lockProjectGraph, readProjectGraph } from "./project-graph";

interface Checkpoint {
  revision: string;
  created_at: Date;
}

export async function createGraphCheckpoint(ownerId: string, projectId: string) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await lockProjectGraph(client, projectId);
    const graph = await readProjectGraph(ownerId, projectId, client);
    if (!graph) {
      await client.query("ROLLBACK");
      return undefined;
    }
    const serialized = JSON.stringify(graph);
    if (Buffer.byteLength(serialized) > 128 * 1024) {
      await client.query("ROLLBACK");
      return null;
    }
    const values = [ownerId, projectId, graph.revision];
    const inserted = await client.query<Checkpoint>(`
       INSERT INTO project_graph_checkpoints (user_id, project_id, revision, graph)
       SELECT p.user_id, p.id, $3, $4::jsonb FROM projects p
        WHERE p.user_id = $1 AND p.id = $2
       ON CONFLICT DO NOTHING RETURNING revision, created_at
    `, [...values, serialized]);
    let checkpoint = inserted.rows[0];
    if (checkpoint) {
      await client.query(`
        INSERT INTO activity_events (user_id, project_id, event_type, entity_type, entity_id, payload)
        VALUES ($1, $2, 'project.graph_checkpoint_created', 'project', $2, jsonb_build_object('revision', $3::text))
      `, values);
    } else {
      const existing = await client.query<Checkpoint>(`
        SELECT c.revision, c.created_at FROM project_graph_checkpoints c
         JOIN projects p ON p.id = c.project_id AND p.user_id = c.user_id
        WHERE c.user_id = $1 AND c.project_id = $2 AND c.revision = $3
      `, values);
      checkpoint = existing.rows[0];
    }
    await client.query("COMMIT");
    return checkpoint && { revision: checkpoint.revision, createdAt: checkpoint.created_at.toISOString() };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function listGraphCheckpoints(ownerId: string, projectId: string) {
  const result = await pool.query<{ checkpoints: { revision: string; createdAt: string }[] }>(`
    SELECT COALESCE((SELECT jsonb_agg(
      jsonb_build_object('revision', c.revision, 'createdAt',
        to_char(c.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
      ORDER BY c.created_at DESC, c.revision) FROM (
        SELECT revision, created_at FROM project_graph_checkpoints
         WHERE user_id = p.user_id AND project_id = p.id
         ORDER BY created_at DESC, revision LIMIT 20
      ) c), '[]') AS checkpoints
    FROM projects p WHERE p.user_id = $1 AND p.id = $2
  `, [ownerId, projectId]);
  return result.rows[0]?.checkpoints;
}

export async function readGraphCheckpoint(ownerId: string, projectId: string, revision: string) {
  const result = await pool.query<{ graph: unknown }>(`
    SELECT c.graph FROM project_graph_checkpoints c
      JOIN projects p ON p.id = c.project_id AND p.user_id = c.user_id
    WHERE c.user_id = $1 AND c.project_id = $2 AND c.revision = $3
  `, [ownerId, projectId, revision]);
  return result.rows[0]?.graph;
}
