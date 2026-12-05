ALTER TABLE task_run_evidence
    ADD COLUMN review_context_revision TEXT,
    ADD COLUMN review_context_algorithm TEXT,
    ADD CONSTRAINT task_run_evidence_review_context_check CHECK (
        (
            review_context_revision IS NULL
            AND review_context_algorithm IS NULL
        ) OR (
            review_context_revision IS NOT NULL
            AND review_context_revision ~ '^[0-9a-f]{64}$'
            AND review_context_algorithm IN ('review-context:v1', 'review-context:v2')
        )
    );
