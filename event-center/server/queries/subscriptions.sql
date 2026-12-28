-- name: CreateSubscription :one
INSERT INTO subscriptions(id, consumer_id, source_id, enabled, filter)
VALUES(sqlc.arg('id'), sqlc.arg('consumer_id'), sqlc.arg('source_id'), sqlc.arg('enabled'), sqlc.arg('filter'))
RETURNING created_at, updated_at;

-- name: GetSubscription :one
SELECT id, consumer_id, source_id, enabled, filter, created_at, updated_at
FROM subscriptions
WHERE id = sqlc.arg('id');

-- name: ListSubscriptions :many
SELECT id, consumer_id, source_id, enabled, filter, created_at, updated_at
FROM subscriptions
WHERE (sqlc.narg('consumer_id')::uuid IS NULL OR consumer_id = sqlc.narg('consumer_id')::uuid)
  AND (sqlc.narg('source_id')::uuid IS NULL OR source_id = sqlc.narg('source_id')::uuid)
  AND (sqlc.narg('cursor_at')::timestamptz IS NULL
       OR (created_at, id) < (sqlc.narg('cursor_at')::timestamptz, sqlc.narg('cursor_id')::uuid))
ORDER BY created_at DESC, id DESC
LIMIT sqlc.arg('limit')::bigint;

-- name: PatchSubscription :one
UPDATE subscriptions
SET enabled = sqlc.arg('enabled'), filter = sqlc.arg('filter'), updated_at = now()
WHERE id = sqlc.arg('id')
RETURNING updated_at;

-- name: DeleteSubscription :execrows
DELETE FROM subscriptions WHERE id = sqlc.arg('id');

-- name: ListEnabledSubscriptionsBySource :many
SELECT id, consumer_id, filter
FROM subscriptions
WHERE source_id = sqlc.arg('source_id') AND enabled = true;
