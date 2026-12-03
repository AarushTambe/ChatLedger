CREATE UNIQUE INDEX task_status_receipt_by_scope
    ON activity_events (user_id, project_id, (payload ->> 'idempotency_key'))
    WHERE event_type = 'task.status_changed' AND payload ? 'idempotency_key';
