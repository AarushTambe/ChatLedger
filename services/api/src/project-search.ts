import { pool } from "./db";

export type SearchEntityKind = "decision" | "task" | "node" | "conversation" | "evidence";

export interface ProjectSearchOptions {
  query: string;
  types: SearchEntityKind[];
  includeSuperseded: boolean;
  includeArchived: boolean;
  limit: number;
  offset: number;
}

export interface ProjectSearchItem {
  kind: SearchEntityKind;
  id: string;
  title: string;
  snippet: string | null;
  status: string | null;
  trustLevel: "canonical" | "untrusted_data";
  score: number;
  updatedAt: string;
  followUpPath: string;
  metadata: Record<string, unknown>;
}

const VALID_TYPES = new Set<SearchEntityKind>(["decision", "task", "node", "conversation", "evidence"]);
const MAX_BYTES = 16 * 1024;

function hasLoneSurrogates(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i += 1;
      else return true;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

export function parseProjectSearchQuery(params: URLSearchParams): ProjectSearchOptions | undefined {
  for (const key of params.keys()) {
    if (!["q", "types", "includeSuperseded", "includeArchived", "limit", "offset"].includes(key)) {
      return undefined;
    }
  }
  if (params.getAll("q").length > 1) return undefined;
  const rawQuery = params.get("q");
  if (typeof rawQuery !== "string") return undefined;
  const query = rawQuery.trim();
  if (!query || [...query].length > 200 || Buffer.byteLength(query, "utf8") > 800 || hasLoneSurrogates(query)) {
    return undefined;
  }

  let types: SearchEntityKind[] = ["decision", "task", "node", "conversation", "evidence"];
  const rawTypes = params.get("types");
  if (rawTypes !== null) {
    const split = rawTypes.split(",").map((s) => s.trim()).filter(Boolean);
    if (split.length === 0 || split.length > 5 || split.some((t) => !VALID_TYPES.has(t as SearchEntityKind))) {
      return undefined;
    }
    types = [...new Set(split as SearchEntityKind[])];
  }

  const rawSup = params.get("includeSuperseded");
  if (rawSup !== null && rawSup !== "true" && rawSup !== "false") return undefined;
  const includeSuperseded = rawSup !== "false";

  const rawArch = params.get("includeArchived");
  if (rawArch !== null && rawArch !== "true" && rawArch !== "false") return undefined;
  const includeArchived = rawArch === "true";

  const limitRaw = params.get("limit");
  const offsetRaw = params.get("offset");
  const limit = limitRaw === null ? 15 : Number(limitRaw);
  const offset = offsetRaw === null ? 0 : Number(offsetRaw);
  if (!Number.isInteger(limit) || limit < 1 || limit > 25 || !Number.isInteger(offset) || offset < 0 || offset > 500) {
    return undefined;
  }

  return { query, types, includeSuperseded, includeArchived, limit, offset };
}

export async function searchProjectKnowledge(
  ownerId: string,
  projectId: string,
  options: ProjectSearchOptions,
) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await client.query("SET LOCAL statement_timeout = '1500ms'");

    const projCheck = await client.query<{ id: string; name: string }>(
      "SELECT id, left(name, 160) AS name FROM projects WHERE user_id = $1 AND id = $2",
      [ownerId, projectId],
    );
    if (projCheck.rowCount === 0) {
      await client.query("ROLLBACK");
      return undefined;
    }

    const likeTerm = `%${escapeLikePattern(options.query)}%`;
    const result = await client.query<{
      kind: SearchEntityKind;
      id: string;
      title: string;
      snippet: string | null;
      status: string | null;
      trust_level: "canonical" | "untrusted_data";
      score: number;
      authority_tier: number;
      updated_at: Date;
      follow_up_path: string;
      metadata: Record<string, unknown>;
      total_matches: string;
      superseded_excluded: string;
      archived_excluded: string;
    }>(
      `WITH search_params AS (
         SELECT
           $1::uuid AS owner_id,
           $2::uuid AS project_id,
           $2::uuid::text AS project_id_text,
           $3::text AS raw_q,
           websearch_to_tsquery('english', $3::text) AS tsq,
           $4::text AS like_q,
           $5::text[] AS types,
           $6::boolean AS include_superseded,
           $7::boolean AS include_archived
       ),
       decision_hits AS (
         SELECT
           'decision'::text AS kind,
           d.id::text AS id,
           left(d.title, 160) AS title,
           NULLIF(left(COALESCE(d.rationale, d.details, ''), 220), '') AS snippet,
           d.status::text AS status,
           'canonical'::text AS trust_level,
           GREATEST(
             ts_rank_cd(
               to_tsvector('english', coalesce(d.title, '') || ' ' || coalesce(d.rationale, '') || ' ' || coalesce(d.details, '')),
               sp.tsq
             )::float8,
             CASE WHEN d.id::text ILIKE sp.like_q ESCAPE '\\' OR d.title ILIKE sp.like_q ESCAPE '\\' OR coalesce(d.rationale, '') ILIKE sp.like_q ESCAPE '\\' OR coalesce(d.details, '') ILIKE sp.like_q ESCAPE '\\' THEN 0.05::float8 ELSE 0.0::float8 END
           ) AS score,
           CASE d.status
             WHEN 'accepted' THEN 1
             WHEN 'proposed' THEN 2
             WHEN 'unknown' THEN 3
             ELSE 4
           END AS authority_tier,
           d.updated_at,
           ('/framer/v1/projects/' || sp.project_id_text || '/decisions?limit=25' || COALESCE('&taskId=' || d.task_id::text, '')) AS follow_up_path,
           jsonb_strip_nulls(jsonb_build_object(
             'taskId', d.task_id,
             'conversationId', d.conversation_id,
             'supersededByDecisionId', d.superseded_by_decision_id,
             'nodeIds', COALESCE((
               SELECT jsonb_agg(dn.node_id ORDER BY dn.node_id ASC)
               FROM decision_nodes dn
               WHERE dn.decision_id = d.id AND dn.user_id = d.user_id AND dn.project_id = d.project_id
             ), '[]'::jsonb)
           )) AS metadata,
           (d.status = 'superseded' AND NOT sp.include_superseded) AS is_excluded_superseded,
           false AS is_excluded_archived
         FROM decisions d
         CROSS JOIN search_params sp
         WHERE d.user_id = sp.owner_id AND d.project_id = sp.project_id
           AND 'decision' = ANY(sp.types)
           AND (
             to_tsvector('english', coalesce(d.title, '') || ' ' || coalesce(d.rationale, '') || ' ' || coalesce(d.details, '')) @@ sp.tsq
             OR d.id::text ILIKE sp.like_q ESCAPE '\\'
             OR d.title ILIKE sp.like_q ESCAPE '\\'
             OR coalesce(d.rationale, '') ILIKE sp.like_q ESCAPE '\\'
             OR coalesce(d.details, '') ILIKE sp.like_q ESCAPE '\\'
           )
       ),
       task_hits AS (
         SELECT
           'task'::text AS kind,
           t.id::text AS id,
           left(t.title, 160) AS title,
           NULLIF(left(COALESCE(t.acceptance_criteria, t.description, ''), 220), '') AS snippet,
           t.status::text AS status,
           'canonical'::text AS trust_level,
           GREATEST(
             ts_rank_cd(
               to_tsvector('english', coalesce(t.title, '') || ' ' || coalesce(t.description, '') || ' ' || coalesce(t.acceptance_criteria, '')),
               sp.tsq
             )::float8,
             CASE WHEN t.id::text ILIKE sp.like_q ESCAPE '\\' OR t.title ILIKE sp.like_q ESCAPE '\\' OR coalesce(t.description, '') ILIKE sp.like_q ESCAPE '\\' OR coalesce(t.acceptance_criteria, '') ILIKE sp.like_q ESCAPE '\\' THEN 0.05::float8 ELSE 0.0::float8 END
           ) AS score,
           2 AS authority_tier,
           t.updated_at,
           ('/framer/v1/projects/' || sp.project_id_text || '/tasks/' || t.id::text || '/context') AS follow_up_path,
           jsonb_strip_nulls(jsonb_build_object(
             'priority', t.priority,
             'version', t.version,
             'parentTaskId', t.parent_task_id
           )) AS metadata,
           false AS is_excluded_superseded,
           false AS is_excluded_archived
         FROM tasks t
         CROSS JOIN search_params sp
         WHERE t.user_id = sp.owner_id AND t.project_id = sp.project_id
           AND 'task' = ANY(sp.types)
           AND (
             to_tsvector('english', coalesce(t.title, '') || ' ' || coalesce(t.description, '') || ' ' || coalesce(t.acceptance_criteria, '')) @@ sp.tsq
             OR t.id::text ILIKE sp.like_q ESCAPE '\\'
             OR t.title ILIKE sp.like_q ESCAPE '\\'
             OR coalesce(t.description, '') ILIKE sp.like_q ESCAPE '\\'
             OR coalesce(t.acceptance_criteria, '') ILIKE sp.like_q ESCAPE '\\'
           )
       ),
       node_hits AS (
         SELECT
           'node'::text AS kind,
           n.id::text AS id,
           left(n.name, 160) AS title,
           NULLIF(left(COALESCE(n.relative_path, n.description, ''), 220), '') AS snippet,
           n.lifecycle_state::text AS status,
           'canonical'::text AS trust_level,
           GREATEST(
             ts_rank_cd(
               to_tsvector('english', coalesce(n.name, '') || ' ' || coalesce(n.relative_path, '') || ' ' || coalesce(n.description, '')),
               sp.tsq
             )::float8,
             CASE WHEN n.id::text ILIKE sp.like_q ESCAPE '\\' OR n.name ILIKE sp.like_q ESCAPE '\\' OR coalesce(n.relative_path, '') ILIKE sp.like_q ESCAPE '\\' OR coalesce(n.description, '') ILIKE sp.like_q ESCAPE '\\' THEN 0.05::float8 ELSE 0.0::float8 END
           ) AS score,
           2 AS authority_tier,
           n.updated_at,
           ('/framer/v1/projects/' || sp.project_id_text || '/nodes/' || n.id::text) AS follow_up_path,
           jsonb_strip_nulls(jsonb_build_object(
             'nodeType', n.node_type,
             'relativePath', n.relative_path,
             'version', n.version,
             'sourceConversationId', n.source_conversation_id
           )) AS metadata,
           false AS is_excluded_superseded,
           (n.lifecycle_state = 'archived' AND NOT sp.include_archived) AS is_excluded_archived
         FROM project_nodes n
         CROSS JOIN search_params sp
         WHERE n.user_id = sp.owner_id AND n.project_id = sp.project_id
           AND 'node' = ANY(sp.types)
           AND (
             to_tsvector('english', coalesce(n.name, '') || ' ' || coalesce(n.relative_path, '') || ' ' || coalesce(n.description, '')) @@ sp.tsq
             OR n.id::text ILIKE sp.like_q ESCAPE '\\'
             OR n.name ILIKE sp.like_q ESCAPE '\\'
             OR coalesce(n.relative_path, '') ILIKE sp.like_q ESCAPE '\\'
             OR coalesce(n.description, '') ILIKE sp.like_q ESCAPE '\\'
           )
       ),
       conversation_hits AS (
         SELECT
           'conversation'::text AS kind,
           c.id::text AS id,
           left(c.title, 160) AS title,
           NULLIF(left(COALESCE(c.summary, c.content_excerpt, ''), 220), '') AS snippet,
           c.provenance::text AS status,
           'untrusted_data'::text AS trust_level,
           GREATEST(
             ts_rank_cd(
               to_tsvector('english', coalesce(c.title, '') || ' ' || coalesce(c.summary, '') || ' ' || coalesce(c.content_excerpt, '')),
               sp.tsq
             )::float8,
             CASE WHEN c.id::text ILIKE sp.like_q ESCAPE '\\' OR c.title ILIKE sp.like_q ESCAPE '\\' OR coalesce(c.external_ref, '') ILIKE sp.like_q ESCAPE '\\' OR coalesce(c.summary, '') ILIKE sp.like_q ESCAPE '\\' OR coalesce(c.content_excerpt, '') ILIKE sp.like_q ESCAPE '\\' THEN 0.05::float8 ELSE 0.0::float8 END
           ) AS score,
           5 AS authority_tier,
           c.updated_at,
           ('/framer/v1/projects/' || sp.project_id_text || '/conversations?limit=25') AS follow_up_path,
           jsonb_strip_nulls(jsonb_build_object(
             'source', c.source,
             'externalRef', c.external_ref,
             'summaryOrigin', c.summary_origin,
             'excerptSha256', c.excerpt_sha256,
             'linkedTaskIds', COALESCE((
               SELECT jsonb_agg(tc.task_id ORDER BY tc.task_id ASC)
               FROM task_conversations tc
               JOIN tasks t ON t.id = tc.task_id AND t.user_id = sp.owner_id AND t.project_id = sp.project_id
               WHERE tc.conversation_id = c.id
             ), '[]'::jsonb),
             'linkedDecisionIds', COALESCE((
               SELECT jsonb_agg(d.id ORDER BY d.id ASC)
               FROM decisions d
               WHERE d.user_id = sp.owner_id AND d.project_id = sp.project_id AND d.conversation_id = c.id
             ), '[]'::jsonb),
             'linkedNodeIds', COALESCE((
               SELECT jsonb_agg(pn.id ORDER BY pn.id ASC)
               FROM project_nodes pn
               WHERE pn.user_id = sp.owner_id AND pn.project_id = sp.project_id
                 AND pn.source_conversation_id = c.id AND pn.lifecycle_state <> 'archived'
             ), '[]'::jsonb)
           )) AS metadata,
           false AS is_excluded_superseded,
           false AS is_excluded_archived
         FROM conversations c
         CROSS JOIN search_params sp
         JOIN projects_conversations pc
           ON pc.conversation_id = c.id AND pc.user_id = c.user_id AND pc.project_id = sp.project_id
         WHERE c.user_id = sp.owner_id
           AND 'conversation' = ANY(sp.types)
           AND (
             to_tsvector('english', coalesce(c.title, '') || ' ' || coalesce(c.summary, '') || ' ' || coalesce(c.content_excerpt, '')) @@ sp.tsq
             OR c.id::text ILIKE sp.like_q ESCAPE '\\'
             OR c.title ILIKE sp.like_q ESCAPE '\\'
             OR coalesce(c.external_ref, '') ILIKE sp.like_q ESCAPE '\\'
             OR coalesce(c.summary, '') ILIKE sp.like_q ESCAPE '\\'
             OR coalesce(c.content_excerpt, '') ILIKE sp.like_q ESCAPE '\\'
           )
       ),
       evidence_hits AS (
         SELECT
           'evidence'::text AS kind,
           e.run_id::text AS id,
           left(e.mode || ' (' || e.outcome || ') · ' || t.title, 160) AS title,
           left('checkpoint ' || e.checkpoint_revision || ' · artifact ' || e.artifact_sha256, 220) AS snippet,
           e.outcome::text AS status,
           'canonical'::text AS trust_level,
           0.05::float8 AS score,
           3 AS authority_tier,
           e.created_at AS updated_at,
           ('/framer/v1/projects/' || sp.project_id_text || '/tasks/' || e.task_id::text || '/run-evidence') AS follow_up_path,
           jsonb_strip_nulls(jsonb_build_object(
             'taskId', e.task_id,
             'mode', e.mode,
             'checkpointRevision', e.checkpoint_revision,
             'artifactSha256', e.artifact_sha256,
             'reviewContextRevision', e.review_context_revision,
             'reviewContextAlgorithm', e.review_context_algorithm
           )) AS metadata,
           false AS is_excluded_superseded,
           false AS is_excluded_archived
         FROM task_run_evidence e
         CROSS JOIN search_params sp
         JOIN tasks t ON t.id = e.task_id AND t.user_id = e.user_id AND t.project_id = e.project_id
         WHERE e.user_id = sp.owner_id AND e.project_id = sp.project_id
           AND 'evidence' = ANY(sp.types)
           AND (
             e.run_id::text ILIKE sp.like_q ESCAPE '\\'
             OR e.mode ILIKE sp.like_q ESCAPE '\\'
             OR e.outcome ILIKE sp.like_q ESCAPE '\\'
             OR e.checkpoint_revision ILIKE sp.like_q ESCAPE '\\'
             OR e.artifact_sha256 ILIKE sp.like_q ESCAPE '\\'
             OR coalesce(e.review_context_algorithm, '') ILIKE sp.like_q ESCAPE '\\'
           )
       ),
       all_hits AS (
         SELECT * FROM decision_hits
         UNION ALL
         SELECT * FROM task_hits
         UNION ALL
         SELECT * FROM node_hits
         UNION ALL
         SELECT * FROM conversation_hits
         UNION ALL
         SELECT * FROM evidence_hits
       ),
       visible_hits AS (
         SELECT * FROM all_hits
         WHERE NOT is_excluded_superseded AND NOT is_excluded_archived
       ),
       counts AS (
         SELECT
           (SELECT count(*) FROM visible_hits) AS total_matches,
           (SELECT count(*) FROM all_hits WHERE is_excluded_superseded) AS superseded_excluded,
           (SELECT count(*) FROM all_hits WHERE is_excluded_archived) AS archived_excluded
       )
       SELECT
         v.kind, v.id, v.title, v.snippet, v.status, v.trust_level, v.score, v.authority_tier,
         v.updated_at, v.follow_up_path, v.metadata,
         c.total_matches::text, c.superseded_excluded::text, c.archived_excluded::text
       FROM visible_hits v
       CROSS JOIN counts c
       ORDER BY v.authority_tier ASC, v.score DESC, v.updated_at DESC, v.id ASC
       LIMIT $8 OFFSET $9`,
      [
        ownerId,
        projectId,
        options.query,
        likeTerm,
        options.types,
        options.includeSuperseded,
        options.includeArchived,
        options.limit,
        options.offset,
      ],
    );

    let totalMatches = 0;
    let supersededExcluded = 0;
    let archivedExcluded = 0;
    if (result.rows[0]) {
      totalMatches = Number(result.rows[0].total_matches);
      supersededExcluded = Number(result.rows[0].superseded_excluded);
      archivedExcluded = Number(result.rows[0].archived_excluded);
    } else {
      const exclRes = await client.query<{ total_cnt: string; sup_cnt: string; arch_cnt: string }>(
        `WITH sp AS (
           SELECT
             $1::uuid AS owner_id,
             $2::uuid AS project_id,
             websearch_to_tsquery('english', $3::text) AS tsq,
             $4::text AS like_q,
             $5::text[] AS types,
             $6::boolean AS include_superseded,
             $7::boolean AS include_archived
         )
         SELECT
           (
             COALESCE((
               SELECT count(*) FROM decisions d CROSS JOIN sp
               WHERE d.user_id = sp.owner_id AND d.project_id = sp.project_id AND 'decision' = ANY(sp.types)
                 AND (sp.include_superseded OR d.status <> 'superseded')
                 AND (to_tsvector('english', coalesce(d.title, '') || ' ' || coalesce(d.rationale, '') || ' ' || coalesce(d.details, '')) @@ sp.tsq
                   OR d.id::text ILIKE sp.like_q ESCAPE '\\' OR d.title ILIKE sp.like_q ESCAPE '\\'
                   OR coalesce(d.rationale, '') ILIKE sp.like_q ESCAPE '\\' OR coalesce(d.details, '') ILIKE sp.like_q ESCAPE '\\')
             ), 0) +
             COALESCE((
               SELECT count(*) FROM tasks t CROSS JOIN sp
               WHERE t.user_id = sp.owner_id AND t.project_id = sp.project_id AND 'task' = ANY(sp.types)
                 AND (to_tsvector('english', coalesce(t.title, '') || ' ' || coalesce(t.description, '') || ' ' || coalesce(t.acceptance_criteria, '')) @@ sp.tsq
                   OR t.id::text ILIKE sp.like_q ESCAPE '\\' OR t.title ILIKE sp.like_q ESCAPE '\\'
                   OR coalesce(t.description, '') ILIKE sp.like_q ESCAPE '\\' OR coalesce(t.acceptance_criteria, '') ILIKE sp.like_q ESCAPE '\\')
             ), 0) +
             COALESCE((
               SELECT count(*) FROM project_nodes n CROSS JOIN sp
               WHERE n.user_id = sp.owner_id AND n.project_id = sp.project_id AND 'node' = ANY(sp.types)
                 AND (sp.include_archived OR n.lifecycle_state <> 'archived')
                 AND (to_tsvector('english', coalesce(n.name, '') || ' ' || coalesce(n.relative_path, '') || ' ' || coalesce(n.description, '')) @@ sp.tsq
                   OR n.id::text ILIKE sp.like_q ESCAPE '\\' OR n.name ILIKE sp.like_q ESCAPE '\\'
                   OR coalesce(n.relative_path, '') ILIKE sp.like_q ESCAPE '\\' OR coalesce(n.description, '') ILIKE sp.like_q ESCAPE '\\')
             ), 0) +
             COALESCE((
               SELECT count(*) FROM conversations c
               CROSS JOIN sp
               JOIN projects_conversations pc ON pc.conversation_id = c.id AND pc.user_id = c.user_id AND pc.project_id = sp.project_id
               WHERE c.user_id = sp.owner_id AND 'conversation' = ANY(sp.types)
                 AND (to_tsvector('english', coalesce(c.title, '') || ' ' || coalesce(c.summary, '') || ' ' || coalesce(c.content_excerpt, '')) @@ sp.tsq
                   OR c.id::text ILIKE sp.like_q ESCAPE '\\' OR c.title ILIKE sp.like_q ESCAPE '\\'
                   OR coalesce(c.external_ref, '') ILIKE sp.like_q ESCAPE '\\' OR coalesce(c.summary, '') ILIKE sp.like_q ESCAPE '\\'
                   OR coalesce(c.content_excerpt, '') ILIKE sp.like_q ESCAPE '\\')
             ), 0) +
             COALESCE((
               SELECT count(*) FROM task_run_evidence e CROSS JOIN sp
               WHERE e.user_id = sp.owner_id AND e.project_id = sp.project_id AND 'evidence' = ANY(sp.types)
                 AND (e.run_id::text ILIKE sp.like_q ESCAPE '\\' OR e.mode ILIKE sp.like_q ESCAPE '\\'
                   OR e.outcome ILIKE sp.like_q ESCAPE '\\' OR e.checkpoint_revision ILIKE sp.like_q ESCAPE '\\'
                   OR e.artifact_sha256 ILIKE sp.like_q ESCAPE '\\' OR coalesce(e.review_context_algorithm, '') ILIKE sp.like_q ESCAPE '\\')
             ), 0)
           )::text AS total_cnt,
           COALESCE((
             SELECT count(*) FROM decisions d CROSS JOIN sp
             WHERE d.user_id = sp.owner_id AND d.project_id = sp.project_id
               AND 'decision' = ANY(sp.types) AND d.status = 'superseded' AND NOT sp.include_superseded
               AND (
                 to_tsvector('english', coalesce(d.title, '') || ' ' || coalesce(d.rationale, '') || ' ' || coalesce(d.details, '')) @@ sp.tsq
                 OR d.id::text ILIKE sp.like_q ESCAPE '\\' OR d.title ILIKE sp.like_q ESCAPE '\\'
                 OR coalesce(d.rationale, '') ILIKE sp.like_q ESCAPE '\\' OR coalesce(d.details, '') ILIKE sp.like_q ESCAPE '\\'
               )
           ), 0)::text AS sup_cnt,
           COALESCE((
             SELECT count(*) FROM project_nodes n CROSS JOIN sp
             WHERE n.user_id = sp.owner_id AND n.project_id = sp.project_id
               AND 'node' = ANY(sp.types) AND n.lifecycle_state = 'archived' AND NOT sp.include_archived
               AND (
                 to_tsvector('english', coalesce(n.name, '') || ' ' || coalesce(n.relative_path, '') || ' ' || coalesce(n.description, '')) @@ sp.tsq
                 OR n.id::text ILIKE sp.like_q ESCAPE '\\' OR n.name ILIKE sp.like_q ESCAPE '\\'
                 OR coalesce(n.relative_path, '') ILIKE sp.like_q ESCAPE '\\' OR coalesce(n.description, '') ILIKE sp.like_q ESCAPE '\\'
               )
           ), 0)::text AS arch_cnt`,
        [ownerId, projectId, options.query, likeTerm, options.types, options.includeSuperseded, options.includeArchived],
      );
      totalMatches = Number(exclRes.rows[0]?.total_cnt ?? 0);
      supersededExcluded = Number(exclRes.rows[0]?.sup_cnt ?? 0);
      archivedExcluded = Number(exclRes.rows[0]?.arch_cnt ?? 0);
    }

    await client.query("COMMIT");

    const items: ProjectSearchItem[] = result.rows.map((r) => ({
      kind: r.kind,
      id: r.id,
      title: r.title,
      snippet: r.snippet,
      status: r.status,
      trustLevel: r.trust_level,
      score: Number(r.score.toFixed(6)),
      updatedAt: r.updated_at.toISOString(),
      followUpPath: r.follow_up_path,
      metadata: r.metadata ?? {},
    }));

    let truncatedByByteBudget = false;
    const makeEnvelope = (slice: ProjectSearchItem[]) => {
      const nextOffset = options.offset + slice.length;
      const hasMore = nextOffset < totalMatches;
      return {
        schemaVersion: 1 as const,
        source: "chatledger" as const,
        projectId,
        query: options.query,
        limit: options.limit,
        offset: options.offset,
        totalMatches,
        hasMore,
        nextOffset: hasMore ? nextOffset : null,
        items: slice,
        omissions: {
          supersededExcluded,
          archivedExcluded,
          truncatedByByteBudget,
          untrustedDataIncluded: slice.some((i) => i.trustLevel === "untrusted_data"),
        },
      };
    };

    while (items.length > 0 && Buffer.byteLength(JSON.stringify(makeEnvelope(items)), "utf8") > MAX_BYTES) {
      truncatedByByteBudget = true;
      items.pop();
    }

    return makeEnvelope(items);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
