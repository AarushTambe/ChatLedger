CREATE TABLE project_graph_checkpoints (
    user_id UUID NOT NULL,
    project_id UUID NOT NULL,
    revision TEXT NOT NULL CHECK (revision ~ '^[0-9a-f]{64}$'),
    graph JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (user_id, project_id, revision),
    FOREIGN KEY (project_id, user_id) REFERENCES projects (id, user_id) ON DELETE CASCADE
);

CREATE INDEX project_graph_checkpoints_recent
    ON project_graph_checkpoints (user_id, project_id, created_at DESC, revision);
