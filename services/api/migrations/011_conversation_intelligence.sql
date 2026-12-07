DO $$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM conversations
        WHERE external_ref IS NOT NULL
        GROUP BY user_id, source, external_ref
        HAVING COUNT(*) > 1
    ) THEN
        RAISE EXCEPTION 'Cannot migrate conversations: duplicate non-null (user_id, source, external_ref) rows exist.';
    END IF;
END $$;

ALTER TABLE conversations
    ADD COLUMN summary TEXT,
    ADD COLUMN summary_origin TEXT NOT NULL DEFAULT 'unknown',
    ADD COLUMN content_excerpt TEXT,
    ADD COLUMN excerpt_sha256 TEXT,
    ADD COLUMN provenance TEXT NOT NULL DEFAULT 'unknown',
    ADD CONSTRAINT conversations_summary_check
        CHECK (summary IS NULL OR (char_length(summary) <= 2000 AND btrim(summary) <> '')),
    ADD CONSTRAINT conversations_summary_origin_check
        CHECK (
            (summary IS NULL AND summary_origin IN ('unknown', 'none'))
            OR (summary IS NOT NULL AND summary_origin IN ('unknown', 'human-authored', 'ai-generated'))
        ),
    ADD CONSTRAINT conversations_excerpt_check
        CHECK (content_excerpt IS NULL OR char_length(content_excerpt) <= 4000),
    ADD CONSTRAINT conversations_excerpt_sha256_check
        CHECK (
            (content_excerpt IS NULL AND excerpt_sha256 IS NULL)
            OR (content_excerpt IS NOT NULL AND excerpt_sha256 IS NOT NULL AND excerpt_sha256 ~ '^[0-9a-f]{64}$')
        ),
    ADD CONSTRAINT conversations_provenance_check
        CHECK (provenance IN ('unknown', 'user-supplied', 'framer-supplied'));

CREATE UNIQUE INDEX uq_conversations_owner_source_external_ref
    ON conversations (user_id, source, external_ref)
    WHERE external_ref IS NOT NULL;
