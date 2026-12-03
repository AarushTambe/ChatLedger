CREATE TABLE task_run_evidence (
    user_id UUID NOT NULL,
    project_id UUID NOT NULL,
    task_id UUID NOT NULL,
    run_id UUID NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('fixture', 'assisted-user-reported')),
    outcome TEXT NOT NULL CHECK (outcome IN ('completed', 'failed', 'cancelled')),
    checkpoint_revision TEXT NOT NULL,
    artifact_sha256 TEXT NOT NULL CHECK (artifact_sha256 ~ '^[0-9a-f]{64}$'),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (user_id, project_id, task_id, run_id),
    FOREIGN KEY (task_id, project_id, user_id)
        REFERENCES tasks (id, project_id, user_id) ON DELETE CASCADE,
    FOREIGN KEY (user_id, project_id, checkpoint_revision)
        REFERENCES project_graph_checkpoints (user_id, project_id, revision) ON DELETE CASCADE
);

CREATE INDEX task_run_evidence_recent
    ON task_run_evidence (user_id, project_id, task_id, created_at DESC, run_id);
