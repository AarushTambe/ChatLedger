-- ADR-011: durable execution attempt lineage. Framer owns runtime state; these rows
-- are the scoped facts it reports. Attempts never change tasks and are excluded from
-- the full-v2 and review-context:v2 digests.
CREATE TABLE execution_attempts (
    user_id UUID NOT NULL,
    project_id UUID NOT NULL,
    task_id UUID NOT NULL,
    attempt_id UUID NOT NULL,
    repository_id UUID NOT NULL,
    admission_key TEXT NOT NULL CHECK (admission_key ~ '^[A-Za-z0-9_-]{16,128}$'),
    workflow_id UUID,
    workflow_task_id UUID,
    retry_of_attempt_id UUID,
    chain_root_attempt_id UUID NOT NULL,
    attempt_number INTEGER NOT NULL CHECK (attempt_number > 0),
    role TEXT NOT NULL CHECK (role IN ('project-worker', 'checkpoint-handoff')),
    source_revision TEXT NOT NULL CHECK (source_revision ~ '^[0-9a-f]{64}$'),
    profile_sha256 TEXT NOT NULL CHECK (profile_sha256 ~ '^[0-9a-f]{64}$'),
    protected_inputs_sha256 TEXT NOT NULL CHECK (protected_inputs_sha256 ~ '^[0-9a-f]{64}$'),
    approval_sha256 TEXT NOT NULL CHECK (approval_sha256 ~ '^[0-9a-f]{64}$'),
    state TEXT NOT NULL DEFAULT 'running'
        CHECK (state IN ('running', 'cleanup-required', 'verified', 'failed', 'cancelled')),
    version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
    reason_code TEXT CHECK (reason_code ~ '^[a-z0-9][a-z0-9._-]{0,63}$'),
    evidence_sha256 TEXT CHECK (evidence_sha256 ~ '^[0-9a-f]{64}$'),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (user_id, project_id, task_id, attempt_id),
    CONSTRAINT uq_execution_attempts_admission_key UNIQUE (user_id, project_id, admission_key),
    -- One successor per retry parent; root attempts (NULL parent) are not constrained.
    CONSTRAINT uq_execution_attempts_retry_parent UNIQUE (user_id, project_id, task_id, retry_of_attempt_id),
    CONSTRAINT execution_attempts_workflow_pair_check
        CHECK ((workflow_id IS NULL) = (workflow_task_id IS NULL)),
    CONSTRAINT execution_attempts_chain_check CHECK (
        (retry_of_attempt_id IS NULL AND chain_root_attempt_id = attempt_id AND attempt_number = 1)
        OR (retry_of_attempt_id IS NOT NULL AND retry_of_attempt_id <> attempt_id
            AND chain_root_attempt_id <> attempt_id AND attempt_number > 1)
    ),
    FOREIGN KEY (task_id, project_id, user_id)
        REFERENCES tasks (id, project_id, user_id) ON DELETE CASCADE,
    CONSTRAINT fk_execution_attempts_retry_parent
        FOREIGN KEY (user_id, project_id, task_id, retry_of_attempt_id)
        REFERENCES execution_attempts (user_id, project_id, task_id, attempt_id) ON DELETE CASCADE
);

CREATE INDEX execution_attempts_recent
    ON execution_attempts (user_id, project_id, task_id, created_at DESC, attempt_id DESC);

-- Immutable transition receipts; the key makes each transition replayable.
CREATE TABLE execution_attempt_transitions (
    user_id UUID NOT NULL,
    project_id UUID NOT NULL,
    task_id UUID NOT NULL,
    attempt_id UUID NOT NULL,
    transition_key TEXT NOT NULL CHECK (transition_key ~ '^[A-Za-z0-9_-]{16,128}$'),
    from_state TEXT NOT NULL CHECK (from_state IN ('running', 'cleanup-required')),
    to_state TEXT NOT NULL CHECK (to_state IN ('cleanup-required', 'verified', 'failed', 'cancelled')),
    version INTEGER NOT NULL CHECK (version > 1),
    reason_code TEXT CHECK (reason_code ~ '^[a-z0-9][a-z0-9._-]{0,63}$'),
    evidence_sha256 TEXT CHECK (evidence_sha256 ~ '^[0-9a-f]{64}$'),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (user_id, project_id, transition_key),
    CONSTRAINT uq_execution_attempt_transitions_version UNIQUE (user_id, project_id, task_id, attempt_id, version),
    FOREIGN KEY (user_id, project_id, task_id, attempt_id)
        REFERENCES execution_attempts (user_id, project_id, task_id, attempt_id) ON DELETE CASCADE
);

-- Prerequisites are fixed at admission and must already exist, so edges cannot form a cycle.
CREATE TABLE execution_attempt_dependencies (
    user_id UUID NOT NULL,
    project_id UUID NOT NULL,
    task_id UUID NOT NULL,
    attempt_id UUID NOT NULL,
    depends_on_task_id UUID NOT NULL,
    depends_on_attempt_id UUID NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (user_id, project_id, task_id, attempt_id, depends_on_task_id, depends_on_attempt_id),
    CONSTRAINT execution_attempt_dependencies_self_check
        CHECK (attempt_id <> depends_on_attempt_id OR task_id <> depends_on_task_id),
    FOREIGN KEY (user_id, project_id, task_id, attempt_id)
        REFERENCES execution_attempts (user_id, project_id, task_id, attempt_id) ON DELETE CASCADE,
    CONSTRAINT fk_execution_attempt_dependencies_prerequisite
        FOREIGN KEY (user_id, project_id, depends_on_task_id, depends_on_attempt_id)
        REFERENCES execution_attempts (user_id, project_id, task_id, attempt_id) ON DELETE CASCADE
);

CREATE INDEX execution_attempt_dependencies_prerequisite
    ON execution_attempt_dependencies (user_id, project_id, depends_on_task_id, depends_on_attempt_id);
