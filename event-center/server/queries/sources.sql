-- name: CreateSource :one
INSERT INTO sources(id, name, kind, provider, external_id, status, metadata)
VALUES(sqlc.arg('id'), sqlc.arg('name'), sqlc.arg('kind'), sqlc.arg('provider'), sqlc.arg('external_id'), 'active', sqlc.arg('metadata'))
RETURNING created_at, updated_at;

-- name: GetSource :one
SELECT id, name, kind, provider, external_id, status, metadata, created_at, updated_at
FROM sources
WHERE id = sqlc.arg('id');

-- name: ListSources :many
SELECT id, name, kind, provider, external_id, status, metadata, created_at, updated_at
FROM sources
WHERE (sqlc.narg('kind')::text IS NULL OR kind = sqlc.narg('kind')::text)
  AND ((sqlc.narg('status')::text IS NULL AND status <> 'archived')
       OR status = sqlc.narg('status')::text)
  AND (sqlc.narg('cursor_at')::timestamptz IS NULL
       OR (created_at, id) < (sqlc.narg('cursor_at')::timestamptz, sqlc.narg('cursor_id')::uuid))
ORDER BY created_at DESC, id DESC
LIMIT sqlc.arg('limit')::bigint;

-- name: UpdateSource :one
UPDATE sources
SET name = sqlc.arg('name'), status = sqlc.arg('status'), metadata = sqlc.arg('metadata'), updated_at = now()
WHERE id = sqlc.arg('id')
RETURNING updated_at;

-- name: ArchiveSource :execrows
UPDATE sources
SET status = 'archived', updated_at = now()
WHERE id = sqlc.arg('id') AND status <> 'archived';

-- name: PauseWatcherCheck :exec
UPDATE watchers SET next_check_at = NULL WHERE source_id = sqlc.arg('source_id');

-- name: WakeWatcherCheck :exec
UPDATE watchers SET next_check_at = now()
WHERE source_id = sqlc.arg('source_id') AND next_check_at IS NULL;

-- name: CreateWebhookEndpoint :one
INSERT INTO webhook_endpoints(source_id, public_id, verification_type, secret_ciphertext)
VALUES(sqlc.arg('source_id'), sqlc.arg('public_id'), sqlc.arg('verification_type'), sqlc.arg('secret_ciphertext'))
RETURNING created_at, updated_at;

-- name: GetWebhookBySource :one
SELECT source_id, public_id, verification_type, secret_ciphertext, external_hook_id, verified_at, last_received_at, created_at, updated_at
FROM webhook_endpoints
WHERE source_id = sqlc.arg('source_id');

-- name: GetWebhookByPublicID :one
SELECT source_id, public_id, verification_type, secret_ciphertext, external_hook_id, verified_at, last_received_at, created_at, updated_at
FROM webhook_endpoints
WHERE public_id = sqlc.arg('public_id');

-- name: UpdateWebhookSecret :one
UPDATE webhook_endpoints
SET secret_ciphertext = sqlc.arg('secret_ciphertext'), updated_at = now()
WHERE source_id = sqlc.arg('source_id')
RETURNING source_id, public_id, verification_type, secret_ciphertext, external_hook_id, verified_at, last_received_at, created_at, updated_at;

-- name: MarkWebhookReceived :exec
UPDATE webhook_endpoints
SET last_received_at = now(), updated_at = now()
WHERE source_id = sqlc.arg('source_id');

-- name: MarkWebhookReceivedVerified :exec
UPDATE webhook_endpoints
SET last_received_at = now(), verified_at = COALESCE(verified_at, now()), updated_at = now()
WHERE source_id = sqlc.arg('source_id');

-- name: SetWebhookExternalHookID :exec
UPDATE webhook_endpoints
SET external_hook_id = sqlc.arg('external_hook_id'), updated_at = now()
WHERE source_id = sqlc.arg('source_id');

-- name: CreateWatcher :one
INSERT INTO watchers(source_id, interval_seconds, config, known_ids, known_prerelease_ids, next_check_at)
VALUES(sqlc.arg('source_id'), sqlc.arg('interval_seconds'), sqlc.arg('config'), sqlc.arg('known_ids'), sqlc.arg('known_prerelease_ids'), sqlc.arg('next_check_at'))
RETURNING created_at, updated_at;

-- name: GetWatcher :one
SELECT source_id, interval_seconds, config, known_ids, known_prerelease_ids, etag, last_checked_at, next_check_at, last_error, created_at, updated_at
FROM watchers
WHERE source_id = sqlc.arg('source_id');

-- name: UpdateWatcherSettings :one
UPDATE watchers
SET interval_seconds = sqlc.arg('interval_seconds'), config = sqlc.arg('config'), updated_at = now()
WHERE source_id = sqlc.arg('source_id')
RETURNING source_id, interval_seconds, config, known_ids, known_prerelease_ids, etag, last_checked_at, next_check_at, last_error, created_at, updated_at;

-- name: UpdateWatcherCheck :exec
UPDATE watchers
SET known_ids = sqlc.arg('known_ids'),
    known_prerelease_ids = sqlc.arg('known_prerelease_ids'),
    etag = sqlc.arg('etag'),
    last_checked_at = sqlc.arg('last_checked_at'),
    next_check_at = sqlc.arg('next_check_at'),
    last_error = sqlc.arg('last_error'),
    updated_at = now()
WHERE source_id = sqlc.arg('source_id');

-- name: ListDueWatchers :many
SELECT w.source_id, w.interval_seconds, w.config, w.known_ids, w.known_prerelease_ids,
       w.etag, w.last_checked_at, w.next_check_at, w.last_error, w.created_at, w.updated_at
FROM watchers w
JOIN sources s ON s.id = w.source_id
WHERE s.status = 'active' AND (w.next_check_at IS NULL OR w.next_check_at <= sqlc.arg('now'))
ORDER BY w.next_check_at NULLS FIRST
LIMIT sqlc.arg('limit')::bigint;
