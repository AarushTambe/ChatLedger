import type { PoolClient } from "pg";
import { pool } from "./db";
import type { AttemptAdmission, AttemptState, AttemptTransition } from "./execution-attempts-format";

interface AttemptRow {
  task_id: string;
  attempt_id: string;
  repository_id: string;
  admission_key: string;
  workflow_id: string | null;
  workflow_task_id: string | null;
  retry_of_attempt_id: string | null;
  chain_root_attempt_id: string;
  attempt_number: number;
  role: AttemptAdmission["role"];
  source_revision: string;
  profile_sha256: string;
  protected_inputs_sha256: string;
  approval_sha256: string;
  state: AttemptState;
  version: number;
  reason_code: string | null;
  evidence_sha256: string | null;
  created_at: string;
  updated_at: string;
}

interface TransitionRow {
  task_id: string;
  attempt_id: string;
  from_state: AttemptState;
  to_state: AttemptState;
  version: number;
  reason_code: string | null;
  evidence_sha256: string | null;
  created_at: string;
}

const iso = (column: string) => `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ${column}`;
const attemptFields = `task_id, attempt_id, repository_id, admission_key, workflow_id, workflow_task_id, retry_of_attempt_id,
  chain_root_attempt_id, attempt_number, role, source_revision, profile_sha256, protected_inputs_sha256, approval_sha256,
  state, version, reason_code, evidence_sha256, ${iso("created_at")}, ${iso("updated_at")}`;
const transitionFields = `task_id, attempt_id, from_state, to_state, version, reason_code, evidence_sha256, ${iso("created_at")}`;

// Fenced: no transition leaves a terminal state, so a late `verified` after cancel/failure is rejected.
const allowedTransitions: Record<AttemptState, readonly AttemptState[]> = {
  running: ["verified", "failed", "cleanup-required", "cancelled"],
  "cleanup-required": ["failed", "cancelled"],
  verified: [],
  failed: [],
  cancelled: [],
};

type Prerequisite = AttemptAdmission["prerequisites"][number];

// Immutable: built only from fields fixed at admission, so replays match after later transitions.
function admissionReceipt(row: AttemptRow, prerequisites: Prerequisite[]) {
  return {
    attemptId: row.attempt_id,
    taskId: row.task_id,
    repositoryId: row.repository_id,
    role: row.role,
    workflowId: row.workflow_id,
    workflowTaskId: row.workflow_task_id,
    retryOfAttemptId: row.retry_of_attempt_id,
    chainRootAttemptId: row.chain_root_attempt_id,
    attemptNumber: row.attempt_number,
    sourceRevision: row.source_revision,
    profileSha256: row.profile_sha256,
    protectedInputsSha256: row.protected_inputs_sha256,
    approvalSha256: row.approval_sha256,
    prerequisites,
    state: "running" as const,
    version: 1,
    createdAt: row.created_at,
  };
}

function attemptView(row: AttemptRow, prerequisites: Prerequisite[]) {
  return {
    ...admissionReceipt(row, prerequisites),
    state: row.state,
    version: row.version,
    reasonCode: row.reason_code,
    evidenceSha256: row.evidence_sha256,
    updatedAt: row.updated_at,
  };
}

function transitionReceipt(row: TransitionRow) {
  return {
    attemptId: row.attempt_id,
    taskId: row.task_id,
    previousState: row.from_state,
    state: row.to_state,
    version: row.version,
    reasonCode: row.reason_code,
    evidenceSha256: row.evidence_sha256,
    createdAt: row.created_at,
  };
}

async function readPrerequisites(client: PoolClient, ownerId: string, projectId: string, taskId: string, attemptId: string) {
  const { rows } = await client.query<{ task_id: string; attempt_id: string }>(`
    SELECT depends_on_task_id AS task_id, depends_on_attempt_id AS attempt_id FROM execution_attempt_dependencies
    WHERE user_id=$1 AND project_id=$2 AND task_id=$3 AND attempt_id=$4
    ORDER BY depends_on_task_id, depends_on_attempt_id
  `, [ownerId, projectId, taskId, attemptId]);
  return rows.map((row) => ({ taskId: row.task_id, attemptId: row.attempt_id }));
}

function sameAdmission(row: AttemptRow, rowPrerequisites: Prerequisite[], taskId: string, input: AttemptAdmission) {
  return row.task_id === taskId && row.attempt_id === input.attemptId && row.repository_id === input.repositoryId &&
    row.role === input.role && row.workflow_id === input.workflowId && row.workflow_task_id === input.workflowTaskId &&
    row.retry_of_attempt_id === input.retryOfAttemptId && row.source_revision === input.sourceRevision &&
    row.profile_sha256 === input.profileSha256 && row.protected_inputs_sha256 === input.protectedInputsSha256 &&
    row.approval_sha256 === input.approvalSha256 &&
    JSON.stringify(rowPrerequisites) === JSON.stringify(input.prerequisites);
}

const committed = new Set(["created", "saved", "replayed"]);

// Commits only successful outcomes; every rejection rolls back without writes.
async function inTransaction<T extends { state: string }>(lockKey: string, work: (client: PoolClient) => Promise<T>) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '1500ms'");
    await client.query("SET LOCAL statement_timeout = '3000ms'");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [lockKey]);
    const result = await work(client);
    await client.query(committed.has(result.state) ? "COMMIT" : "ROLLBACK");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    const code = (error as { code?: string } | undefined)?.code;
    if (code === "55P03" || code === "40P01" || code === "57014") return { state: "busy" } as const;
    // A concurrent admission with a different key claimed this attempt ID or retry parent first.
    if (code === "23505") return { state: "conflict" } as const;
    throw error;
  } finally {
    client.release();
  }
}

export async function admitAttempt(ownerId: string, projectId: string, taskId: string, key: string, input: AttemptAdmission) {
  return inTransaction(`execution-admission:${ownerId}:${projectId}:${key}`, async (client) => {
    // Exact authorized replay precedes every other check.
    const prior = (await client.query<AttemptRow>(`
      SELECT ${attemptFields} FROM execution_attempts WHERE user_id=$1 AND project_id=$2 AND admission_key=$3
    `, [ownerId, projectId, key])).rows[0];
    if (prior) {
      const prerequisites = await readPrerequisites(client, ownerId, projectId, prior.task_id, prior.attempt_id);
      if (!sameAdmission(prior, prerequisites, taskId, input)) return { state: "conflict" } as const;
      return { state: "replayed", receipt: admissionReceipt(prior, prerequisites) } as const;
    }

    const scope = await client.query(`
      SELECT 1 FROM tasks t WHERE t.user_id=$1 AND t.project_id=$2 AND t.id=$3
        AND EXISTS (SELECT 1 FROM repository_graph_observations o
                    WHERE o.user_id=t.user_id AND o.project_id=t.project_id AND o.repository_id=$4)
    `, [ownerId, projectId, taskId, input.repositoryId]);
    if (!scope.rowCount) return { state: "missing" } as const;

    let attemptNumber = 1;
    let chainRoot = input.attemptId;
    if (input.retryOfAttemptId) {
      // Row lock on the parent serializes competing retries and its own transitions.
      const parent = (await client.query<AttemptRow>(`
        SELECT ${attemptFields} FROM execution_attempts
        WHERE user_id=$1 AND project_id=$2 AND task_id=$3 AND attempt_id=$4 FOR UPDATE
      `, [ownerId, projectId, taskId, input.retryOfAttemptId])).rows[0];
      if (!parent) return { state: "missing" } as const;
      if (parent.state !== "failed" && parent.state !== "cancelled") return { state: "retry_parent_not_terminal" } as const;
      if (parent.repository_id !== input.repositoryId || parent.workflow_id !== input.workflowId ||
          parent.workflow_task_id !== input.workflowTaskId) {
        return { state: "retry_scope_mismatch" } as const;
      }
      const successor = await client.query(`
        SELECT 1 FROM execution_attempts WHERE user_id=$1 AND project_id=$2 AND task_id=$3 AND retry_of_attempt_id=$4
      `, [ownerId, projectId, taskId, input.retryOfAttemptId]);
      if (successor.rowCount) return { state: "retry_already_recorded" } as const;
      attemptNumber = parent.attempt_number + 1;
      chainRoot = parent.chain_root_attempt_id;
    }

    if (input.prerequisites.length) {
      const { rows } = await client.query<{ state: AttemptState }>(`
        SELECT a.state FROM unnest($3::uuid[], $4::uuid[]) AS p(task_id, attempt_id)
        LEFT JOIN execution_attempts a
          ON a.user_id=$1 AND a.project_id=$2 AND a.task_id=p.task_id AND a.attempt_id=p.attempt_id
      `, [ownerId, projectId, input.prerequisites.map((p) => p.taskId), input.prerequisites.map((p) => p.attemptId)]);
      if (rows.some((row) => row.state === null)) return { state: "missing" } as const;
      if (rows.some((row) => row.state !== "verified")) return { state: "prerequisite_not_verified" } as const;
    }

    const inserted = (await client.query<AttemptRow>(`
      INSERT INTO execution_attempts (user_id, project_id, task_id, attempt_id, repository_id, admission_key,
        workflow_id, workflow_task_id, retry_of_attempt_id, chain_root_attempt_id, attempt_number, role,
        source_revision, profile_sha256, protected_inputs_sha256, approval_sha256)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
      RETURNING ${attemptFields}
    `, [ownerId, projectId, taskId, input.attemptId, input.repositoryId, key, input.workflowId, input.workflowTaskId,
      input.retryOfAttemptId, chainRoot, attemptNumber, input.role, input.sourceRevision, input.profileSha256,
      input.protectedInputsSha256, input.approvalSha256])).rows[0];
    if (input.prerequisites.length) {
      await client.query(`
        INSERT INTO execution_attempt_dependencies (user_id, project_id, task_id, attempt_id, depends_on_task_id, depends_on_attempt_id)
        SELECT $1, $2, $3, $4, p.task_id, p.attempt_id FROM unnest($5::uuid[], $6::uuid[]) AS p(task_id, attempt_id)
      `, [ownerId, projectId, taskId, input.attemptId,
        input.prerequisites.map((p) => p.taskId), input.prerequisites.map((p) => p.attemptId)]);
    }
    await client.query(`
      INSERT INTO activity_events (user_id, project_id, task_id, event_type, entity_type, entity_id, payload)
      VALUES ($1, $2, $3, 'task.execution_attempt_admitted', 'execution_attempt', $4, $5)
    `, [ownerId, projectId, taskId, input.attemptId, {
      idempotency_key: key, role: input.role, attempt_number: attemptNumber,
      retry_of_attempt_id: input.retryOfAttemptId, chain_root_attempt_id: chainRoot,
    }]);
    return { state: "created", receipt: admissionReceipt(inserted, input.prerequisites) } as const;
  });
}

export async function transitionAttempt(
  ownerId: string, projectId: string, taskId: string, attemptId: string, key: string, input: AttemptTransition,
) {
  return inTransaction(`execution-transition:${ownerId}:${projectId}:${key}`, async (client) => {
    const prior = (await client.query<TransitionRow>(`
      SELECT ${transitionFields} FROM execution_attempt_transitions WHERE user_id=$1 AND project_id=$2 AND transition_key=$3
    `, [ownerId, projectId, key])).rows[0];
    if (prior) {
      let sameEvidence = prior.evidence_sha256 === input.evidenceSha256;
      if (!sameEvidence && input.evidenceSha256 === null && prior.to_state === "verified") {
        // Only a project-worker's digest is server-derived, so only it may be omitted on replay.
        const role = (await client.query<{ role: string }>(`
          SELECT role FROM execution_attempts WHERE user_id=$1 AND project_id=$2 AND task_id=$3 AND attempt_id=$4
        `, [ownerId, projectId, prior.task_id, prior.attempt_id])).rows[0]?.role;
        sameEvidence = role === "project-worker";
      }
      const same = prior.task_id === taskId && prior.attempt_id === attemptId && prior.version === input.expectedVersion + 1 &&
        prior.to_state === input.state && prior.reason_code === input.reasonCode && sameEvidence;
      return same ? { state: "replayed", receipt: transitionReceipt(prior) } as const : { state: "conflict" } as const;
    }

    const attempt = (await client.query<AttemptRow>(`
      SELECT ${attemptFields} FROM execution_attempts
      WHERE user_id=$1 AND project_id=$2 AND task_id=$3 AND attempt_id=$4 FOR UPDATE
    `, [ownerId, projectId, taskId, attemptId])).rows[0];
    if (!attempt) return { state: "missing" } as const;
    if (attempt.version !== input.expectedVersion) return { state: "stale_version" } as const;
    if (!allowedTransitions[attempt.state].includes(input.state)) return { state: "invalid_transition" } as const;

    let evidenceSha256 = input.evidenceSha256;
    if (input.state === "verified") {
      if (attempt.role === "project-worker") {
        // Verification is proven by an accepted managed receipt for this exact run, never by the caller alone.
        const evidence = (await client.query<{ artifact_sha256: string }>(`
          SELECT artifact_sha256 FROM task_run_evidence
          WHERE user_id=$1 AND project_id=$2 AND task_id=$3 AND run_id=$4 AND mode='managed-local-verified'
        `, [ownerId, projectId, taskId, attemptId])).rows[0];
        if (!evidence || (evidenceSha256 !== null && evidenceSha256 !== evidence.artifact_sha256)) {
          return { state: "verification_evidence_required" } as const;
        }
        evidenceSha256 = evidence.artifact_sha256;
      } else if (evidenceSha256 === null) {
        return { state: "verification_evidence_required" } as const;
      }
    }

    await client.query(`
      UPDATE execution_attempts SET state=$5, version=version + 1, reason_code=$6, evidence_sha256=$7, updated_at=NOW()
      WHERE user_id=$1 AND project_id=$2 AND task_id=$3 AND attempt_id=$4
    `, [ownerId, projectId, taskId, attemptId, input.state, input.reasonCode, evidenceSha256]);
    const saved = (await client.query<TransitionRow>(`
      INSERT INTO execution_attempt_transitions (user_id, project_id, task_id, attempt_id, transition_key,
        from_state, to_state, version, reason_code, evidence_sha256)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
      RETURNING ${transitionFields}
    `, [ownerId, projectId, taskId, attemptId, key, attempt.state, input.state, attempt.version + 1,
      input.reasonCode, evidenceSha256])).rows[0];
    await client.query(`
      INSERT INTO activity_events (user_id, project_id, task_id, event_type, entity_type, entity_id, payload)
      VALUES ($1, $2, $3, 'task.execution_attempt_transitioned', 'execution_attempt', $4, $5)
    `, [ownerId, projectId, taskId, attemptId, {
      idempotency_key: key, from_state: attempt.state, to_state: input.state, version: attempt.version + 1,
      reason_code: input.reasonCode, evidence_sha256: evidenceSha256,
    }]);
    return { state: "saved", receipt: transitionReceipt(saved) } as const;
  });
}

export async function listAttempts(
  ownerId: string, projectId: string, taskId: string, limit: number, boundary?: { createdAt: string; id: string },
) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const task = await client.query("SELECT 1 FROM tasks WHERE user_id=$1 AND project_id=$2 AND id=$3", [ownerId, projectId, taskId]);
    if (!task.rowCount) {
      await client.query("COMMIT");
      return;
    }
    const { rows } = await client.query<AttemptRow>(`
      SELECT ${attemptFields} FROM execution_attempts
      WHERE user_id=$1 AND project_id=$2 AND task_id=$3
        AND ($4::timestamptz IS NULL OR (created_at, attempt_id) < ($4::timestamptz, $5::uuid))
      ORDER BY created_at DESC, attempt_id DESC
      LIMIT $6
    `, [ownerId, projectId, taskId, boundary?.createdAt ?? null, boundary?.id ?? null, limit + 1]);
    const items = [];
    for (const row of rows) items.push(attemptView(row, await readPrerequisites(client, ownerId, projectId, taskId, row.attempt_id)));
    await client.query("COMMIT");
    return items;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function readAttempt(ownerId: string, projectId: string, taskId: string, attemptId: string) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const row = (await client.query<AttemptRow>(`
      SELECT ${attemptFields} FROM execution_attempts WHERE user_id=$1 AND project_id=$2 AND task_id=$3 AND attempt_id=$4
    `, [ownerId, projectId, taskId, attemptId])).rows[0];
    if (!row) {
      await client.query("COMMIT");
      return;
    }
    const prerequisites = await readPrerequisites(client, ownerId, projectId, taskId, attemptId);
    // At most two transitions exist per attempt (running -> cleanup-required -> terminal).
    const transitions = (await client.query<TransitionRow>(`
      SELECT ${transitionFields} FROM execution_attempt_transitions
      WHERE user_id=$1 AND project_id=$2 AND task_id=$3 AND attempt_id=$4 ORDER BY version
    `, [ownerId, projectId, taskId, attemptId])).rows;
    await client.query("COMMIT");
    return { ...attemptView(row, prerequisites), transitions: transitions.map(transitionReceipt) };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
