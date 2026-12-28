-- +goose Up
-- Migration 00002 mapped every pre-existing global idempotency row to the nil principal UUID. Those rows are unreachable
-- from principal-scoped lookups, but their response_body may contain one-time credentials cached before the rework.
-- Quarantine their metadata and a SHA-256 digest in an archive table, then remove the unscoped payloads from the
-- active cache. Principal-scoped rows written after 00002 and all other tables are left untouched; no row is dropped
-- without an archive record.
CREATE TABLE IF NOT EXISTS idempotency_legacy_archive (
    key text PRIMARY KEY,
    method text NOT NULL,
    path text NOT NULL,
    request_hash text NOT NULL,
    status integer NOT NULL,
    content_type text NOT NULL,
    response_sha256 text NOT NULL,
    response_bytes integer NOT NULL,
    created_at timestamptz NOT NULL,
    archived_at timestamptz NOT NULL DEFAULT now(),
    reason text NOT NULL
);

INSERT INTO idempotency_legacy_archive(key, method, path, request_hash, status, content_type, response_sha256, response_bytes, created_at, reason)
SELECT key, method, path, request_hash, status, content_type, encode(sha256(response_body), 'hex'), octet_length(response_body), created_at,
       'unscoped_legacy_cache_quarantined'
FROM idempotency_keys
WHERE principal_id = '00000000-0000-0000-0000-000000000000'
ON CONFLICT (key) DO NOTHING;

DELETE FROM idempotency_keys WHERE principal_id = '00000000-0000-0000-0000-000000000000';

ALTER TABLE idempotency_keys ADD CONSTRAINT idempotency_keys_principal_not_nil
    CHECK (principal_id <> '00000000-0000-0000-0000-000000000000');

-- +goose Down
-- Rollback restores the 00002 schema shape only. Archived legacy response bodies are deliberately not reconstructed
-- (they may hold secrets); restore the pre-upgrade backup if legacy replay must be recovered, then rotate any affected
-- credentials. Principal-scoped rows and the archive table are kept.
ALTER TABLE idempotency_keys DROP CONSTRAINT IF EXISTS idempotency_keys_principal_not_nil;
