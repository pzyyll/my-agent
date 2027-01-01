-- name: CreateSubscription :one
INSERT INTO subscriptions(id, consumer_id, source_id, enabled, filter, scope_mode)
VALUES(sqlc.arg('id'), sqlc.arg('consumer_id'), sqlc.arg('source_id'), sqlc.arg('enabled'), sqlc.arg('filter'), sqlc.arg('scope_mode'))
RETURNING scope_mode, created_at, updated_at;

-- name: GetSubscription :one
SELECT id, consumer_id, source_id, enabled, filter, created_at, updated_at, scope_mode
FROM subscriptions
WHERE id = sqlc.arg('id');

-- name: ListSubscriptions :many
SELECT id, consumer_id, source_id, enabled, filter, created_at, updated_at, scope_mode
FROM subscriptions
WHERE (sqlc.narg('consumer_id')::uuid IS NULL OR consumer_id = sqlc.narg('consumer_id')::uuid)
  AND (sqlc.narg('source_id')::uuid IS NULL OR source_id = sqlc.narg('source_id')::uuid)
  AND (sqlc.narg('cursor_at')::timestamptz IS NULL
       OR (created_at, id) < (sqlc.narg('cursor_at')::timestamptz, sqlc.narg('cursor_id')::uuid))
ORDER BY created_at DESC, id DESC
LIMIT sqlc.arg('limit')::bigint;

-- name: PatchSubscription :one
UPDATE subscriptions
SET enabled = sqlc.arg('enabled'), filter = sqlc.arg('filter'), scope_mode = sqlc.arg('scope_mode'), updated_at = now()
WHERE id = sqlc.arg('id')
RETURNING scope_mode, updated_at;

-- name: DeleteSubscription :execrows
DELETE FROM subscriptions WHERE id = sqlc.arg('id');

-- name: ListEnabledSubscriptionsBySource :many
SELECT sub.id, sub.consumer_id, sub.filter, sub.scope_mode, src.kind AS source_kind, src.provider AS source_provider
FROM subscriptions sub
JOIN sources src ON src.id = sub.source_id
WHERE sub.source_id = sqlc.arg('source_id') AND sub.enabled = true;

-- name: GetSubscriptionForUpdate :one
SELECT id, consumer_id, source_id, enabled, filter, created_at, updated_at, scope_mode
FROM subscriptions
WHERE id = sqlc.arg('id')
FOR UPDATE;
