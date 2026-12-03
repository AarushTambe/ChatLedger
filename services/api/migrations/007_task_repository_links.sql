ALTER TABLE tasks ADD CONSTRAINT uq_tasks_scope UNIQUE (id, project_id, user_id);

CREATE TABLE task_repository_links (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL,
    project_id UUID NOT NULL,
    repository_id UUID NOT NULL,
    task_id UUID NOT NULL,
    selection_id TEXT NOT NULL,
    node_id TEXT NOT NULL CHECK (octet_length(node_id) <= 1536 AND node_id ~ '^(file|symbol):.+'),
    evidence_note TEXT NOT NULL CHECK (length(evidence_note) BETWEEN 1 AND 240 AND btrim(evidence_note) <> ''),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (user_id, project_id, repository_id, task_id, selection_id, node_id),
    FOREIGN KEY (task_id, project_id, user_id)
        REFERENCES tasks (id, project_id, user_id) ON DELETE CASCADE,
    FOREIGN KEY (user_id, project_id, repository_id, selection_id)
        REFERENCES repository_graph_observations (user_id, project_id, repository_id, selection_id) ON DELETE CASCADE
);

CREATE INDEX task_repository_links_recent
    ON task_repository_links (user_id, project_id, repository_id, task_id, created_at DESC, id);
