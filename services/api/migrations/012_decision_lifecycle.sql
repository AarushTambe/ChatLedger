ALTER TABLE decisions
    ADD COLUMN status TEXT NOT NULL DEFAULT 'unknown',
    ADD COLUMN superseded_by_decision_id UUID,
    ADD CONSTRAINT uq_decisions_id_project_user UNIQUE (id, project_id, user_id),
    ADD CONSTRAINT decisions_status_check
        CHECK (status IN ('unknown', 'proposed', 'accepted', 'superseded')),
    ADD CONSTRAINT decisions_supersession_check CHECK (
        (
            status = 'superseded'
            AND superseded_by_decision_id IS NOT NULL
            AND superseded_by_decision_id <> id
            AND project_id IS NOT NULL
        ) OR (
            status <> 'superseded'
            AND superseded_by_decision_id IS NULL
        )
    ),
    ADD CONSTRAINT fk_decisions_superseded_by_scope
        FOREIGN KEY (superseded_by_decision_id, project_id, user_id)
        REFERENCES decisions (id, project_id, user_id)
        ON DELETE RESTRICT;

CREATE TABLE decision_nodes (
    decision_id UUID NOT NULL,
    node_id     UUID NOT NULL,
    project_id  UUID NOT NULL,
    user_id     UUID NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (decision_id, node_id),
    FOREIGN KEY (decision_id, project_id, user_id)
        REFERENCES decisions (id, project_id, user_id) ON DELETE CASCADE,
    FOREIGN KEY (node_id, project_id, user_id)
        REFERENCES project_nodes (id, project_id, user_id) ON DELETE CASCADE
);

CREATE INDEX idx_decision_nodes_node
    ON decision_nodes (user_id, project_id, node_id);

CREATE OR REPLACE FUNCTION fn_users_before_delete_cleanup()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    PERFORM set_config('chatledger.allowing_project_cleanup', 'true', true);

    DELETE FROM task_nodes WHERE user_id = OLD.id;
    DELETE FROM decision_nodes WHERE user_id = OLD.id;

    UPDATE tasks
    SET parent_task_id = NULL
    WHERE user_id = OLD.id
      AND parent_task_id IS NOT NULL;

    DELETE FROM tasks WHERE user_id = OLD.id;

    UPDATE decisions
    SET status = 'unknown',
        superseded_by_decision_id = NULL
    WHERE user_id = OLD.id
      AND status = 'superseded';

    DELETE FROM decisions WHERE user_id = OLD.id;

    RETURN OLD;
END;
$$;
