-- name: CreateConsumer :one
INSERT INTO consumers(id, name, status)
VALUES(sqlc.arg('id'), sqlc.arg('name'), sqlc.arg('status'))
RETURNING created_at, updated_at;

-- name: GetConsumer :one
SELECT id, name, status, created_at, updated_at, last_seen_at,
       coalesce(last_seen_at > now() - interval '45 seconds', false)::boolean AS online
FROM consumers
WHERE id = sqlc.arg('id');

-- name: ListConsumers :many
SELECT id, name, status, created_at, updated_at, last_seen_at,
       coalesce(last_seen_at > now() - interval '45 seconds', false)::boolean AS online
FROM consumers
WHERE (sqlc.narg('cursor_at')::timestamptz IS NULL
       OR (created_at, id) < (sqlc.narg('cursor_at')::timestamptz, sqlc.narg('cursor_id')::uuid))
ORDER BY created_at DESC, id DESC
LIMIT sqlc.arg('limit')::bigint;

-- name: PatchConsumer :one
UPDATE consumers
SET name = sqlc.arg('name'), status = sqlc.arg('status'), updated_at = now()
WHERE id = sqlc.arg('id')
RETURNING updated_at;

-- Online covers three 15-second stream heartbeats. Touches are throttled so busy clients do not rewrite the row.
-- name: TouchConsumer :exec
UPDATE consumers
SET last_seen_at = now()
WHERE id = sqlc.arg('id')
  AND (last_seen_at IS NULL OR last_seen_at < now() - interval '10 seconds');

-- name: DeleteConsumer :execrows
DELETE FROM consumers
WHERE id = sqlc.arg('id');
