-- name: ReserveIdempotency :execrows
INSERT INTO idempotency_keys(principal_id, key, method, path, request_hash, status, content_type, response_body)
VALUES(sqlc.arg('principal_id'), sqlc.arg('key'), sqlc.arg('method'), sqlc.arg('path'), sqlc.arg('request_hash'), 0, '', ''::bytea)
ON CONFLICT (principal_id, key) DO NOTHING;

-- name: CompleteIdempotency :execrows
UPDATE idempotency_keys
SET status = sqlc.arg('status'),
    content_type = sqlc.arg('content_type'),
    response_body = sqlc.arg('response_body')
WHERE principal_id = sqlc.arg('principal_id') AND key = sqlc.arg('key');

-- name: LockEventForReplay :one
SELECT ev.id, ev.source_id, ev.type, ev.payload, src.kind AS source_kind, src.provider AS source_provider
FROM events ev
JOIN sources src ON src.id = ev.source_id
WHERE ev.id = sqlc.arg('id')
FOR UPDATE OF ev;

-- name: LockSubscriptionForReplay :one
SELECT id, consumer_id, source_id, enabled, filter, created_at, updated_at, scope_mode
FROM subscriptions
WHERE id = sqlc.arg('id')
FOR UPDATE;

-- name: LockDeliveryBySubscriptionEvent :one
SELECT id, subscription_id, consumer_id, event_id, status, attempt_count, max_attempts, next_attempt_at, lease_token, lease_expires_at, acked_at, last_error, created_at, updated_at
FROM deliveries
WHERE subscription_id = sqlc.arg('subscription_id') AND event_id = sqlc.arg('event_id')
FOR UPDATE;
