-- name: CreateSubscription :one
INSERT INTO subscriptions(id, consumer_id, source_id, title, enabled, filter, scope_mode,
                          instructions, instructions_revision, instructions_updated_at, instructions_updated_by)
VALUES(sqlc.arg('id'), sqlc.arg('consumer_id'), sqlc.arg('source_id'), sqlc.arg('title'), sqlc.arg('enabled'), sqlc.arg('filter'), sqlc.arg('scope_mode'),
       sqlc.arg('instructions'), sqlc.arg('instructions_revision'), now(), sqlc.arg('instructions_updated_by'))
RETURNING title, scope_mode, created_at, updated_at, instructions_updated_at;

-- name: GetSubscription :one
SELECT id, consumer_id, source_id, enabled, filter, created_at, updated_at, scope_mode,
       instructions, instructions_revision, instructions_updated_at, instructions_updated_by, title
FROM subscriptions
WHERE id = sqlc.arg('id');

-- name: ListSubscriptions :many
SELECT id, consumer_id, source_id, enabled, filter, created_at, updated_at, scope_mode,
       instructions, instructions_revision, instructions_updated_at, instructions_updated_by, title
FROM subscriptions
WHERE (sqlc.narg('consumer_id')::uuid IS NULL OR consumer_id = sqlc.narg('consumer_id')::uuid)
  AND (sqlc.narg('source_id')::uuid IS NULL OR source_id = sqlc.narg('source_id')::uuid)
  AND (sqlc.narg('cursor_at')::timestamptz IS NULL
       OR (created_at, id) < (sqlc.narg('cursor_at')::timestamptz, sqlc.narg('cursor_id')::uuid))
ORDER BY created_at DESC, id DESC
LIMIT sqlc.arg('limit')::bigint;

-- name: PatchSubscription :one
UPDATE subscriptions
SET title = sqlc.arg('title'),
    enabled = sqlc.arg('enabled'),
    filter = sqlc.arg('filter'),
    scope_mode = sqlc.arg('scope_mode'),
    instructions = sqlc.arg('instructions'),
    instructions_updated_by = sqlc.arg('instructions_updated_by'),
    instructions_revision = sqlc.arg('instructions_revision'),
    instructions_updated_at = CASE
        WHEN sqlc.arg('instructions_revision')::bigint <> instructions_revision THEN now()
        ELSE instructions_updated_at
    END,
    updated_at = now()
WHERE id = sqlc.arg('id')
RETURNING title, scope_mode, updated_at, instructions_updated_at;

-- name: DeleteSubscription :execrows
DELETE FROM subscriptions WHERE id = sqlc.arg('id');

-- name: ListEnabledSubscriptionsBySource :many
SELECT sub.id, sub.consumer_id, sub.filter, sub.scope_mode, src.kind AS source_kind, src.provider AS source_provider
FROM subscriptions sub
JOIN sources src ON src.id = sub.source_id
WHERE sub.source_id = sqlc.arg('source_id') AND sub.enabled = true;

-- name: GetSubscriptionForUpdate :one
SELECT id, consumer_id, source_id, enabled, filter, created_at, updated_at, scope_mode,
       instructions, instructions_revision, instructions_updated_at, instructions_updated_by, title
FROM subscriptions
WHERE id = sqlc.arg('id')
FOR UPDATE;

-- name: GetReceiverSubscriptionForUpdate :one
SELECT id, consumer_id, source_id, enabled, filter, created_at, updated_at, scope_mode,
       instructions, instructions_revision, instructions_updated_at, instructions_updated_by, title
FROM subscriptions
WHERE id = sqlc.arg('id') AND consumer_id = sqlc.arg('consumer_id')
FOR UPDATE;

-- name: InsertSubscriptionInstructionRevision :exec
INSERT INTO subscription_instruction_revisions(subscription_id, revision, instructions, updated_at, updated_by)
VALUES(sqlc.arg('subscription_id'), sqlc.arg('revision'), sqlc.arg('instructions'), sqlc.arg('updated_at'), sqlc.arg('updated_by'));
