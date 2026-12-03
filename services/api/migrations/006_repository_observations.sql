CREATE TABLE repository_graph_observations (
    user_id UUID NOT NULL,
    project_id UUID NOT NULL,
    repository_id UUID NOT NULL,
    selection_id TEXT NOT NULL CHECK (selection_id ~ '^[0-9a-f]{64}$'),
    source_revision TEXT NOT NULL CHECK (source_revision ~ '^[0-9a-f]{64}$'),
    captured_at TIMESTAMPTZ NOT NULL,
    stored_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    graph JSONB NOT NULL,
    PRIMARY KEY (user_id, project_id, repository_id, selection_id),
    FOREIGN KEY (project_id, user_id) REFERENCES projects (id, user_id) ON DELETE CASCADE
);
CREATE INDEX repository_graph_observations_recent
    ON repository_graph_observations (user_id, project_id, repository_id, stored_at DESC, selection_id);
