-- Standalone agent memory: one project per working folder, and chats whose context
-- grows as notes are added. Additive only; projects.updated_at (graph digest input)
-- is never touched by these writes.
ALTER TABLE projects
    ADD COLUMN folder_path TEXT
        CHECK (folder_path IS NULL OR (char_length(folder_path) BETWEEN 1 AND 1024 AND folder_path !~ '[[:cntrl:]]'));

CREATE UNIQUE INDEX uq_projects_owner_folder_path
    ON projects (user_id, folder_path)
    WHERE folder_path IS NOT NULL;

CREATE TABLE conversation_notes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL,
    project_id UUID NOT NULL,
    conversation_id UUID NOT NULL,
    body TEXT NOT NULL CHECK (char_length(btrim(body)) BETWEEN 1 AND 2000),
    idempotency_key TEXT NOT NULL CHECK (idempotency_key ~ '^[A-Za-z0-9_-]{16,128}$'),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (user_id, project_id, idempotency_key),
    FOREIGN KEY (project_id, user_id) REFERENCES projects (id, user_id) ON DELETE CASCADE,
    FOREIGN KEY (project_id, conversation_id) REFERENCES projects_conversations (project_id, conversation_id) ON DELETE CASCADE
);

CREATE INDEX conversation_notes_recent
    ON conversation_notes (user_id, project_id, conversation_id, created_at DESC, id);
