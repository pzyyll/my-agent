-- name: InsertEvent :one
INSERT INTO events(id, source_id, external_id, type, subject, payload, source_uri, occurred_at, received_at)
VALUES(sqlc.arg('id'), sqlc.arg('source_id'), sqlc.arg('external_id'), sqlc.arg('type'), sqlc.arg('subject'), sqlc.arg('payload'), sqlc.arg('source_uri'), sqlc.arg('occurred_at'), sqlc.arg('received_at'))
ON CONFLICT (source_id, external_id) DO NOTHING
RETURNING id, source_id, external_id, type, subject, payload, source_uri, occurred_at, received_at;

-- name: GetEvent :one
SELECT id, source_id, external_id, type, subject, payload, source_uri, occurred_at, received_at
FROM events
WHERE id = sqlc.arg('id');

-- name: GetEventBySourceExternal :one
SELECT id, source_id, external_id, type, subject, payload, source_uri, occurred_at, received_at
FROM events
WHERE source_id = sqlc.arg('source_id') AND external_id = sqlc.arg('external_id');

-- name: ListEvents :many
SELECT id, source_id, external_id, type, subject, payload, source_uri, occurred_at, received_at
FROM events
WHERE (sqlc.narg('source_id')::uuid IS NULL OR source_id = sqlc.narg('source_id')::uuid)
  AND (sqlc.narg('type')::text IS NULL OR type = sqlc.narg('type')::text)
  AND (sqlc.narg('cursor_at')::timestamptz IS NULL
       OR (received_at, id) < (sqlc.narg('cursor_at')::timestamptz, sqlc.narg('cursor_id')::uuid))
ORDER BY received_at DESC, id DESC
LIMIT sqlc.arg('limit')::bigint;
