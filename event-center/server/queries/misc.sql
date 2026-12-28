-- name: GetIdempotency :one
SELECT principal_id, key, method, path, request_hash, status, content_type, response_body, created_at
FROM idempotency_keys
WHERE principal_id = sqlc.arg('principal_id') AND key = sqlc.arg('key');

-- name: PutIdempotency :exec
INSERT INTO idempotency_keys(principal_id, key, method, path, request_hash, status, content_type, response_body)
VALUES(sqlc.arg('principal_id'), sqlc.arg('key'), sqlc.arg('method'), sqlc.arg('path'), sqlc.arg('request_hash'), sqlc.arg('status'), sqlc.arg('content_type'), sqlc.arg('response_body'))
ON CONFLICT (principal_id, key) DO NOTHING;

-- name: InsertAudit :exec
INSERT INTO audit_logs(actor_key_id, actor_user_id, actor_name, action, resource_type, resource_id, request_id, status, metadata)
VALUES(sqlc.narg('actor_key_id'), sqlc.narg('actor_user_id'), sqlc.arg('actor_name'), sqlc.arg('action'), sqlc.arg('resource_type'), sqlc.arg('resource_id'), sqlc.arg('request_id'), sqlc.arg('status'), sqlc.arg('metadata'));
