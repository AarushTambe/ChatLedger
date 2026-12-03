import { pool } from "./db";

export type ReconciliationStatus = "observed_match" | "planned_missing" | "unobserved" | "ambiguous";

export interface ReconciliationEntry {
  status: ReconciliationStatus;
  relativePath: string;
  logicalNodeId?: string;
  lifecycleState?: string;
  observedNodeId?: string;
  note: string;
}

function normalizePath(raw: string): string {
  return raw.trim().replaceAll("\\", "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

export function parseReconciliationQuery(searchParams: URLSearchParams): {
  selectionId?: string;
  limit: number;
  offset: number;
} | undefined {
  for (const key of searchParams.keys()) {
    if (key !== "selectionId" && key !== "limit" && key !== "offset") return undefined;
  }
  const selectionValues = searchParams.getAll("selectionId");
  const limitValues = searchParams.getAll("limit");
  const offsetValues = searchParams.getAll("offset");
  if (selectionValues.length > 1 || limitValues.length > 1 || offsetValues.length > 1) return undefined;

  const selectionId = selectionValues[0];
  if (selectionId !== undefined && !/^[0-9a-f]{64}$/.test(selectionId)) return undefined;

  const limitRaw = limitValues[0];
  const limit = limitRaw === undefined ? 25 : Number(limitRaw);
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) return undefined;

  const offsetRaw = offsetValues[0];
  const offset = offsetRaw === undefined ? 0 : Number(offsetRaw);
  if (!Number.isInteger(offset) || offset < 0 || offset > 10_000) return undefined;

  return { selectionId, limit, offset };
}

export async function readRepositoryReconciliation(
  ownerId: string,
  projectId: string,
  repositoryId: string,
  options: { selectionId?: string; limit: number; offset: number },
) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");

    const obsResult = await client.query<{
      selection_id: string;
      source_revision: string;
      captured_at: Date;
      graph: { nodes?: Array<{ id?: string; kind?: string; label?: string; source?: { path?: string } }> };
    }>(
      `SELECT o.selection_id, o.source_revision, o.captured_at, o.graph
         FROM repository_graph_observations o
         JOIN projects p ON p.id = o.project_id AND p.user_id = o.user_id
        WHERE o.user_id = $1 AND o.project_id = $2 AND o.repository_id = $3
          AND ($4::text IS NULL OR o.selection_id = $4)
        ORDER BY o.stored_at DESC, o.selection_id ASC
        LIMIT 1`,
      [ownerId, projectId, repositoryId, options.selectionId ?? null],
    );

    const obs = obsResult.rows[0];
    if (!obs) {
      await client.query("ROLLBACK");
      return undefined;
    }

    const nodesResult = await client.query<{
      id: string;
      name: string;
      node_type: string;
      lifecycle_state: string;
      relative_path: string | null;
    }>(
      `SELECT id, name, node_type, lifecycle_state, relative_path
         FROM project_nodes
        WHERE user_id = $1 AND project_id = $2 AND parent_id IS NOT NULL
          AND lifecycle_state <> 'archived'
          AND (node_type = 'file' OR relative_path IS NOT NULL)
        ORDER BY id ASC`,
      [ownerId, projectId],
    );

    await client.query("COMMIT");

    const logicalByPath = new Map<string, typeof nodesResult.rows>();
    for (const node of nodesResult.rows) {
      const path = normalizePath(node.relative_path ?? node.name);
      if (!path) continue;
      const list = logicalByPath.get(path) ?? [];
      list.push(node);
      logicalByPath.set(path, list);
    }

    const observedNodes = Array.isArray(obs.graph?.nodes) ? obs.graph.nodes : [];
    const observedByPath = new Map<string, Array<{ id: string; path: string }>>();
    for (const node of observedNodes) {
      if (node.kind !== "file" || typeof node.id !== "string") continue;
      const rawPath = typeof node.source?.path === "string" ? node.source.path : node.label;
      if (typeof rawPath !== "string") continue;
      const path = normalizePath(rawPath);
      if (!path) continue;
      const list = observedByPath.get(path) ?? [];
      list.push({ id: node.id, path });
      observedByPath.set(path, list);
    }

    const allPaths = new Set([...logicalByPath.keys(), ...observedByPath.keys()]);
    const entries: ReconciliationEntry[] = [];

    for (const path of [...allPaths].sort()) {
      const logical = logicalByPath.get(path) ?? [];
      const observed = observedByPath.get(path) ?? [];

      if (logical.length > 1 || observed.length > 1) {
        entries.push({
          status: "ambiguous",
          relativePath: path,
          logicalNodeId: logical[0]?.id,
          lifecycleState: logical[0]?.lifecycle_state,
          observedNodeId: observed[0]?.id,
          note: `Multiple records (${logical.length} logical, ${observed.length} observed) share this path.`,
        });
      } else if (logical.length === 1 && observed.length === 1) {
        entries.push({
          status: "observed_match",
          relativePath: path,
          logicalNodeId: logical[0].id,
          lifecycleState: logical[0].lifecycle_state,
          observedNodeId: observed[0].id,
          note: "Observed in recorded repository snapshot (not live disk proof).",
        });
      } else if (logical.length === 1) {
        entries.push({
          status: "planned_missing",
          relativePath: path,
          logicalNodeId: logical[0].id,
          lifecycleState: logical[0].lifecycle_state,
          note: "Declared logical node absent from recorded repository observation.",
        });
      } else {
        entries.push({
          status: "unobserved",
          relativePath: path,
          observedNodeId: observed[0].id,
          note: "Observed in repository snapshot without a matching logical node.",
        });
      }
    }

    const summary = {
      observedMatch: entries.filter((e) => e.status === "observed_match").length,
      plannedMissing: entries.filter((e) => e.status === "planned_missing").length,
      unobserved: entries.filter((e) => e.status === "unobserved").length,
      ambiguous: entries.filter((e) => e.status === "ambiguous").length,
    };

    const items = entries.slice(options.offset, options.offset + options.limit);
    const nextOffset = options.offset + items.length < entries.length ? options.offset + items.length : null;

    return {
      schemaVersion: 1 as const,
      source: "chatledger" as const,
      provenance: "observed" as const,
      projectId,
      repositoryId,
      selectionId: obs.selection_id,
      sourceRevision: obs.source_revision,
      capturedAt: obs.captured_at.toISOString(),
      total: entries.length,
      offset: options.offset,
      limit: options.limit,
      nextOffset,
      hasMore: nextOffset !== null,
      summary,
      items,
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
