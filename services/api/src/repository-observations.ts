import { pool } from "./db";
import type { parseRepositoryObservation } from "./repository-observation-format";

interface ReceiptRow {
  project_id: string;
  repository_id: string;
  selection_id: string;
  source_revision: string;
  captured_at: Date;
  stored_at: Date;
}
const receiptFields = "project_id, repository_id, selection_id, source_revision, captured_at, stored_at";
function receipt(row: ReceiptRow) {
  return {
    schemaVersion: 1, source: "framer", provenance: "observed",
    projectId: row.project_id, repositoryId: row.repository_id,
    selectionId: row.selection_id, sourceRevision: row.source_revision,
    capturedAt: row.captured_at.toISOString(), storedAt: row.stored_at.toISOString(),
  };
}
export async function storeObservation(ownerId: string, projectId: string, repositoryId: string,
  observation: ReturnType<typeof parseRepositoryObservation>) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { graph, selectionId } = observation;
    const scope = [ownerId, projectId, repositoryId, selectionId];
    const inserted = await client.query<ReceiptRow>(
      "INSERT INTO repository_graph_observations (user_id, project_id, repository_id, selection_id, source_revision, captured_at, graph) " +
      "SELECT p.user_id, p.id, $3, $4, $5, $6, $7::jsonb FROM projects p WHERE p.user_id=$1 AND p.id=$2 " +
      "ON CONFLICT DO NOTHING RETURNING " + receiptFields,
      [...scope, graph.revision, graph.capturedAt, JSON.stringify(graph)],
    );
    let row = inserted.rows[0];
    if (row) {
      await client.query(
        "INSERT INTO activity_events (user_id, project_id, event_type, entity_type, entity_id, payload) " +
        "VALUES ($1,$2,'repository.observation_recorded','repository',$3,jsonb_build_object('selection_id',$4::text,'source_revision',$5::text))",
        [...scope, graph.revision],
      );
    } else {
      const previous = await client.query<ReceiptRow>("SELECT " + receiptFields +
        " FROM repository_graph_observations WHERE user_id=$1 AND project_id=$2 AND repository_id=$3 AND selection_id=$4", scope);
      row = previous.rows[0];
    }
    await client.query("COMMIT");
    return row && receipt(row);
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
export async function listObservations(ownerId: string, projectId: string, repositoryId: string) {
  const result = await pool.query<ReceiptRow>("SELECT " + receiptFields +
    " FROM repository_graph_observations WHERE user_id=$1 AND project_id=$2 AND repository_id=$3 " +
    "ORDER BY stored_at DESC, selection_id LIMIT 20", [ownerId, projectId, repositoryId]);
  return result.rows.map(receipt);
}
export async function readObservation(ownerId: string, projectId: string, repositoryId: string, selectionId: string) {
  const result = await pool.query<ReceiptRow & { graph: unknown }>("SELECT " + receiptFields +
    ", graph FROM repository_graph_observations WHERE user_id=$1 AND project_id=$2 AND repository_id=$3 AND selection_id=$4",
    [ownerId, projectId, repositoryId, selectionId]);
  const row = result.rows[0];
  return row && { receipt: receipt(row), graph: row.graph };
}
