-- name: CreateAPIKey :one
INSERT INTO api_keys(id, name, prefix, key_hash, scopes)
VALUES(sqlc.arg('id'), sqlc.arg('name'), sqlc.arg('prefix'), sqlc.arg('key_hash'), sqlc.arg('scopes'))
RETURNING created_at;

-- name: FindAPIKeyByHash :one
SELECT id, name, prefix, key_hash, scopes, revoked_at, created_at
FROM api_keys
WHERE key_hash = sqlc.arg('key_hash');

-- name: TouchAPIKey :exec
UPDATE api_keys SET last_used_at = now() WHERE id = sqlc.arg('id');

-- name: RevokeAPIKey :execrows
UPDATE api_keys SET revoked_at = now() WHERE id = sqlc.arg('id') AND revoked_at IS NULL;

-- name: APIKeyExists :one
SELECT EXISTS(SELECT 1 FROM api_keys WHERE id = sqlc.arg('id'));

-- name: DeleteRevokedAPIKey :execrows
DELETE FROM api_keys WHERE id = sqlc.arg('id') AND revoked_at IS NOT NULL;
