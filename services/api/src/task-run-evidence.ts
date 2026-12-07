import { pool } from "./db";
import { lockProjectGraph, readFullProjectRevision, readReviewContextRevision, REVIEW_CONTEXT_ALGORITHM } from "./project-graph";
import type { RunEvidenceInput as Input } from "./task-run-evidence-format";

interface EvidenceRow {
  run_id: string;
  mode: Input["mode"];
  outcome: Input["outcome"];
  checkpoint_revision: string;
  artifact_sha256: string;
  source_sha256: string | null;
  candidate_sha256: string | null;
  test_sha256: string | null;
  review_context_revision: string | null;
  review_context_algorithm: string | null;
  created_at: Date;
}

const fields = "run_id, mode, outcome, checkpoint_revision, artifact_sha256, source_sha256, candidate_sha256, test_sha256, review_context_revision, review_context_algorithm, created_at";

function receipt(row: EvidenceRow) {
  const base = { runId: row.run_id, mode: row.mode, outcome: row.outcome, checkpointRevision: row.checkpoint_revision,
    artifactSha256: row.artifact_sha256, createdAt: row.created_at.toISOString() };
  return row.mode === "managed-local-verified" ? {
    ...base,
    sourceSha256: row.source_sha256,
    candidateSha256: row.candidate_sha256,
    testSha256: row.test_sha256,
    ...(row.review_context_revision !== null ? {
      reviewContextRevision: row.review_context_revision,
      reviewContextAlgorithm: row.review_context_algorithm,
    } : {}),
  } : base;
}

export async function recordRunEvidence(ownerId: string, projectId: string, taskId: string, input: Input) {
  const scope = [ownerId, projectId, taskId, input.runId];
  const managed = input.mode === "managed-local-verified" ? input : undefined;
  const sourceSha256 = managed?.sourceSha256 ?? null;
  const candidateSha256 = managed?.candidateSha256 ?? null;
  const testSha256 = managed?.testSha256 ?? null;
  const reviewContextRevision = managed?.reviewContextRevision ?? null;
  const reviewContextAlgorithm = managed?.reviewContextAlgorithm ?? null;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '1500ms'");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
      `run-evidence:${ownerId}:${projectId}:${taskId}:${input.runId}`,
    ]);

    const existing = await client.query<EvidenceRow>(`
      SELECT ${fields} FROM task_run_evidence
      WHERE user_id=$1 AND project_id=$2 AND task_id=$3 AND run_id=$4
    `, scope);
    const prior = existing.rows[0];
    if (prior) {
      if (prior.mode !== input.mode || prior.outcome !== input.outcome ||
          prior.checkpoint_revision !== input.checkpointRevision || prior.artifact_sha256 !== input.artifactSha256 ||
          prior.source_sha256 !== sourceSha256 || prior.candidate_sha256 !== candidateSha256 ||
          prior.test_sha256 !== testSha256 ||
          prior.review_context_revision !== reviewContextRevision ||
          prior.review_context_algorithm !== reviewContextAlgorithm) {
        await client.query("ROLLBACK");
        return { state: "conflict" } as const;
      }
      await client.query("COMMIT");
      return { state: "saved", receipt: receipt(prior) } as const;
    }

    if (input.mode === "managed-local-verified") {
      if (!reviewContextRevision || !reviewContextAlgorithm) {
        await client.query("ROLLBACK");
        return { state: "review_context_required" } as const;
      }
      if (reviewContextAlgorithm !== REVIEW_CONTEXT_ALGORITHM) {
        await client.query("ROLLBACK");
        return { state: "unsupported_review_algorithm" } as const;
      }
      await lockProjectGraph(client, projectId);
      const validScope = await client.query(`
        SELECT 1 FROM tasks t
        JOIN project_graph_checkpoints c ON c.user_id=t.user_id AND c.project_id=t.project_id
        WHERE t.user_id=$1 AND t.project_id=$2 AND t.id=$3 AND c.revision=$4
      `, [ownerId, projectId, taskId, input.checkpointRevision]);
      if (validScope.rowCount === 0) {
        await client.query("ROLLBACK");
        return { state: "missing" } as const;
      }
      // A recorded attempt that is no longer running cannot publish late managed verification.
      // FOR SHARE serializes against a concurrent attempt transition (which holds FOR UPDATE).
      const attempt = await client.query<{ state: string }>(`
        SELECT state FROM execution_attempts
        WHERE user_id=$1 AND project_id=$2 AND task_id=$3 AND attempt_id=$4 FOR SHARE
      `, scope);
      if (attempt.rows[0] && attempt.rows[0].state !== "running" && attempt.rows[0].state !== "verified") {
        await client.query("ROLLBACK");
        return { state: "attempt_not_running" } as const;
      }
      await client.query("SET LOCAL statement_timeout = '1500ms'");
      const currentRevision = await readFullProjectRevision(ownerId, projectId, client);
      if (!currentRevision) {
        await client.query("ROLLBACK");
        return { state: "missing" } as const;
      }
      if (currentRevision !== input.checkpointRevision) {
        await client.query("ROLLBACK");
        return { state: "stale" } as const;
      }
      const currentReviewContext = await readReviewContextRevision(ownerId, projectId, taskId, client, currentRevision);
      if (!currentReviewContext) {
        await client.query("ROLLBACK");
        return { state: "missing" } as const;
      }
      if (currentReviewContext !== reviewContextRevision) {
        await client.query("ROLLBACK");
        return { state: "stale_review_context" } as const;
      }
    }

    // The insert and its audit event succeed or roll back together.
    const inserted = await client.query<EvidenceRow>(`
      WITH saved AS (
        INSERT INTO task_run_evidence (user_id, project_id, task_id, run_id, mode, outcome, checkpoint_revision,
          artifact_sha256, source_sha256, candidate_sha256, test_sha256, review_context_revision, review_context_algorithm)
        SELECT t.user_id, t.project_id, t.id, $4, $5, $6, c.revision, $8, $9, $10, $11, $12, $13
        FROM tasks t JOIN project_graph_checkpoints c ON c.user_id=t.user_id AND c.project_id=t.project_id
        WHERE t.user_id=$1 AND t.project_id=$2 AND t.id=$3 AND c.revision=$7
        RETURNING user_id, project_id, task_id, ${fields}
      ), audited AS (
        INSERT INTO activity_events (user_id, project_id, task_id, event_type, entity_type, entity_id, payload)
        SELECT user_id, project_id, task_id, 'task.run_evidence_recorded', 'task_run_evidence', run_id,
          jsonb_build_object('mode', mode, 'outcome', outcome, 'checkpoint_revision', checkpoint_revision, 'artifact_sha256', artifact_sha256)
          || CASE WHEN mode = 'managed-local-verified' THEN
            jsonb_build_object(
              'source_sha256', source_sha256,
              'candidate_sha256', candidate_sha256,
              'test_sha256', test_sha256,
              'review_context_revision', review_context_revision,
              'review_context_algorithm', review_context_algorithm
            )
            ELSE '{}'::jsonb END
        FROM saved
      )
      SELECT ${fields} FROM saved
    `, [
      ...scope, input.mode, input.outcome, input.checkpointRevision, input.artifactSha256,
      sourceSha256, candidateSha256, testSha256, reviewContextRevision, reviewContextAlgorithm,
    ]);
    const saved = inserted.rows[0];
    if (!saved) {
      await client.query("ROLLBACK");
      return { state: "missing" } as const;
    }
    await client.query("COMMIT");
    return { state: "saved", receipt: receipt(saved) } as const;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    const code = (error as { code?: string } | undefined)?.code;
    if (code === "55P03" || code === "40P01" || code === "57014") {
      return { state: "busy" } as const;
    }
    throw error;
  } finally {
    client.release();
  }
}

export async function listRunEvidence(ownerId: string, projectId: string, taskId: string) {
  const result = await pool.query<EvidenceRow>(`
    SELECT e.* FROM tasks t
    LEFT JOIN LATERAL (
      SELECT ${fields} FROM task_run_evidence
      WHERE user_id=t.user_id AND project_id=t.project_id AND task_id=t.id
      ORDER BY created_at DESC, run_id LIMIT 20
    ) e ON TRUE
    WHERE t.user_id=$1 AND t.project_id=$2 AND t.id=$3
    ORDER BY e.created_at DESC, e.run_id
  `, [ownerId, projectId, taskId]);
  if (!result.rows.length) return;
  return { evidence: result.rows.filter((row) => row.run_id !== null).map(receipt) };
}
