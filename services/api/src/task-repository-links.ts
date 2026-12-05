import { pool } from "./db";
import { lockProjectGraph } from "./project-graph";
import { linkStatus, type ObservedLinkSource, type parseLinkBody } from "./task-repository-link-format";

type LinkInput = NonNullable<ReturnType<typeof parseLinkBody>>;
interface LinkRow { id: string; evidence_note: string; created_at: Date }

export async function createTaskRepositoryLink(ownerId: string, projectId: string, repositoryId: string, link: LinkInput) {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await lockProjectGraph(db, projectId);
    const scope = [ownerId, projectId, repositoryId, link.taskId, link.selectionId, link.nodeId];
    const inserted = await db.query<LinkRow>(`
      INSERT INTO task_repository_links (user_id, project_id, repository_id, task_id, selection_id, node_id, evidence_note)
      SELECT t.user_id, t.project_id, o.repository_id, t.id, o.selection_id, $6, $7
      FROM tasks t JOIN repository_graph_observations o
        ON o.user_id=t.user_id AND o.project_id=t.project_id
      WHERE t.user_id=$1 AND t.project_id=$2 AND o.repository_id=$3 AND t.id=$4 AND o.selection_id=$5
        AND EXISTS (
          SELECT 1 FROM jsonb_array_elements(o.graph->'nodes') n
          WHERE n->>'id'=$6 AND n->>'kind' IN ('file', 'symbol')
        )
      ON CONFLICT (user_id, project_id, repository_id, task_id, selection_id, node_id) DO NOTHING
      RETURNING id, evidence_note, created_at`, [...scope, link.note]);
    let row = inserted.rows[0];
    if (row) {
      await db.query(`
        INSERT INTO activity_events (user_id, project_id, task_id, event_type, entity_type, entity_id, payload)
        VALUES ($1,$2,$4,'task.repository_link_created','task_repository_link',$7,
          jsonb_build_object('repository_id',$3::uuid,'selection_id',$5::text,'node_id',$6::text))
      `, [...scope, row.id]);
    } else {
      const existing = await db.query<LinkRow>(`
        SELECT id, evidence_note, created_at FROM task_repository_links
        WHERE user_id=$1 AND project_id=$2 AND repository_id=$3 AND task_id=$4 AND selection_id=$5 AND node_id=$6
      `, scope);
      row = existing.rows[0];
    }
    await db.query("COMMIT");
    if (!row) return { state: "missing" } as const;
    if (row.evidence_note !== link.note) return { state: "conflict" } as const;
    return { state: "saved", receipt: { schemaVersion: 1, id: row.id, projectId, repositoryId,
      taskId: link.taskId, selectionId: link.selectionId, nodeId: link.nodeId, relation: "affects",
      evidence: { kind: "explicit", note: row.evidence_note }, createdAt: row.created_at.toISOString() } } as const;
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  } finally {
    db.release();
  }
}

interface LinkProjection {
  id: string | null;
  node_id: string;
  evidence_note: string;
  selection_id: string;
  source_revision: string;
  pinned_revision: string;
  pinned_source: ObservedLinkSource;
  observed_source: ObservedLinkSource | null;
}

export async function readTaskRepositoryLinks(ownerId: string, projectId: string, repositoryId: string, taskId: string, selectionId: string) {
  const result = await pool.query<LinkProjection>(`
      SELECT l.id, l.node_id, l.evidence_note, l.selection_id, selected.source_revision,
             pinned.source_revision AS pinned_revision, prior.source AS pinned_source, comparison.source AS observed_source
      FROM tasks t JOIN repository_graph_observations selected
        ON selected.user_id=t.user_id AND selected.project_id=t.project_id
      LEFT JOIN LATERAL (
        SELECT id, selection_id, node_id, evidence_note, created_at
        FROM task_repository_links
        WHERE user_id=t.user_id AND project_id=t.project_id AND repository_id=selected.repository_id AND task_id=t.id
        ORDER BY created_at DESC, id LIMIT 21
      ) l ON TRUE
      LEFT JOIN repository_graph_observations pinned
        ON pinned.user_id=t.user_id AND pinned.project_id=t.project_id
        AND pinned.repository_id=selected.repository_id AND pinned.selection_id=l.selection_id
      LEFT JOIN LATERAL (
        SELECT n->'source' AS source FROM jsonb_array_elements(pinned.graph->'nodes') n WHERE n->>'id'=l.node_id
      ) prior ON TRUE
      LEFT JOIN LATERAL (
        SELECT n->'source' AS source FROM jsonb_array_elements(selected.graph->'nodes') n WHERE n->>'id'=l.node_id
      ) comparison ON TRUE
      WHERE t.user_id=$1 AND t.project_id=$2 AND selected.repository_id=$3 AND t.id=$4 AND selected.selection_id=$5
      ORDER BY l.created_at DESC, l.id
  `, [ownerId, projectId, repositoryId, taskId, selectionId]);
  if (!result.rows.length) return;
  const links = result.rows.filter((row) => row.id !== null).slice(0, 20).map((row) => {
    const status = linkStatus(row.pinned_source, row.observed_source ?? undefined);
    return {
      id: row.id, nodeId: row.node_id, relation: "affects", evidence: { kind: "explicit", note: row.evidence_note },
      pinned: { selectionId: row.selection_id, sourceRevision: row.pinned_revision, source: row.pinned_source },
      status, ...(row.observed_source && { comparison: { source: row.observed_source } }),
    };
  });
  return { schemaVersion: 1, projectId, repositoryId, taskId, selectionId, sourceRevision: result.rows[0].source_revision,
    links, partial: result.rows.length > 20 };
}
