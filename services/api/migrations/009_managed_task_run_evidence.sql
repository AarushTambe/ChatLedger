ALTER TABLE task_run_evidence DROP CONSTRAINT task_run_evidence_mode_check;

ALTER TABLE task_run_evidence
    ADD COLUMN source_sha256 TEXT,
    ADD COLUMN candidate_sha256 TEXT,
    ADD COLUMN test_sha256 TEXT,
    ADD CONSTRAINT task_run_evidence_mode_check
        CHECK (mode IN ('fixture', 'assisted-user-reported', 'managed-local-verified')),
    ADD CONSTRAINT task_run_evidence_managed_metadata_check CHECK (
        (
            mode = 'managed-local-verified' AND outcome = 'completed'
            AND source_sha256 IS NOT NULL AND source_sha256 ~ '^[0-9a-f]{64}$'
            AND candidate_sha256 IS NOT NULL AND candidate_sha256 ~ '^[0-9a-f]{64}$'
            AND test_sha256 IS NOT NULL AND test_sha256 ~ '^[0-9a-f]{64}$'
        ) OR (
            mode <> 'managed-local-verified'
            AND source_sha256 IS NULL AND candidate_sha256 IS NULL AND test_sha256 IS NULL
        )
    );
