-- name: InsertDeliveryIfAbsent :one
INSERT INTO deliveries(id, subscription_id, consumer_id, event_id, status, max_attempts)
VALUES(sqlc.arg('id'), sqlc.arg('subscription_id'), sqlc.arg('consumer_id'), sqlc.arg('event_id'), 'pending', sqlc.arg('max_attempts'))
ON CONFLICT (subscription_id, event_id) DO NOTHING
RETURNING id;

-- name: ExpireLeases :exec
UPDATE deliveries
SET status = CASE WHEN attempt_count >= max_attempts THEN 'dead_letter' ELSE 'retry' END,
    lease_token = NULL, lease_expires_at = NULL, next_attempt_at = now(), updated_at = now()
WHERE consumer_id = sqlc.arg('consumer_id') AND status = 'leased' AND lease_expires_at <= now();

-- name: ListClaimableDeliveries :many
SELECT d.id, d.subscription_id, d.consumer_id, d.event_id, d.status, d.attempt_count, d.max_attempts,
       d.next_attempt_at, d.lease_token, d.lease_expires_at, d.acked_at, d.last_error, d.created_at, d.updated_at,
       s.instructions AS subscription_instructions, s.instructions_revision AS subscription_instructions_revision
FROM deliveries d
JOIN subscriptions s ON s.id = d.subscription_id AND s.consumer_id = d.consumer_id
WHERE d.consumer_id = sqlc.arg('consumer_id') AND d.status IN ('pending', 'retry') AND d.next_attempt_at <= now()
ORDER BY d.next_attempt_at ASC, d.created_at ASC
FOR UPDATE OF d SKIP LOCKED
LIMIT sqlc.arg('limit')::bigint;

-- name: LeaseDelivery :one
UPDATE deliveries
SET status = 'leased', attempt_count = attempt_count + 1, lease_token = sqlc.arg('lease_token'), lease_expires_at = sqlc.arg('lease_expires_at'), updated_at = now()
WHERE id = sqlc.arg('id')
RETURNING id, subscription_id, consumer_id, event_id, status, attempt_count, max_attempts, next_attempt_at, lease_token, lease_expires_at, acked_at, last_error, created_at, updated_at;

-- name: GetDelivery :one
SELECT id, subscription_id, consumer_id, event_id, status, attempt_count, max_attempts, next_attempt_at, lease_token, lease_expires_at, acked_at, last_error, created_at, updated_at
FROM deliveries
WHERE id = sqlc.arg('id');

-- name: ListDeliveries :many
SELECT id, subscription_id, consumer_id, event_id, status, attempt_count, max_attempts, next_attempt_at, lease_token, lease_expires_at, acked_at, last_error, created_at, updated_at
FROM deliveries
WHERE (sqlc.narg('status')::text IS NULL OR status = sqlc.narg('status')::text)
  AND (sqlc.narg('subscription_id')::uuid IS NULL OR subscription_id = sqlc.narg('subscription_id')::uuid)
  AND (sqlc.narg('event_id')::uuid IS NULL OR event_id = sqlc.narg('event_id')::uuid)
  AND (sqlc.narg('cursor_at')::timestamptz IS NULL
       OR (created_at, id) < (sqlc.narg('cursor_at')::timestamptz, sqlc.narg('cursor_id')::uuid))
ORDER BY created_at DESC, id DESC
LIMIT sqlc.arg('limit')::bigint;

-- name: LockDelivery :one
SELECT id, subscription_id, consumer_id, event_id, status, attempt_count, max_attempts, next_attempt_at, lease_token, lease_expires_at, acked_at, last_error, created_at, updated_at
FROM deliveries
WHERE id = sqlc.arg('id')
FOR UPDATE;

-- name: AckDelivery :one
UPDATE deliveries
SET status = 'acknowledged', acked_at = now(), lease_expires_at = NULL, updated_at = now()
WHERE id = sqlc.arg('id')
RETURNING id, subscription_id, consumer_id, event_id, status, attempt_count, max_attempts, next_attempt_at, lease_token, lease_expires_at, acked_at, last_error, created_at, updated_at;

-- name: DeadLetterDelivery :one
UPDATE deliveries
SET status = 'dead_letter', lease_token = NULL, lease_expires_at = NULL, last_error = sqlc.arg('last_error'), updated_at = now()
WHERE id = sqlc.arg('id')
RETURNING id, subscription_id, consumer_id, event_id, status, attempt_count, max_attempts, next_attempt_at, lease_token, lease_expires_at, acked_at, last_error, created_at, updated_at;

-- name: RetryDelivery :one
UPDATE deliveries
SET status = 'retry', lease_token = NULL, lease_expires_at = NULL, next_attempt_at = sqlc.arg('next_attempt_at'), last_error = sqlc.arg('last_error'), updated_at = now()
WHERE id = sqlc.arg('id')
RETURNING id, subscription_id, consumer_id, event_id, status, attempt_count, max_attempts, next_attempt_at, lease_token, lease_expires_at, acked_at, last_error, created_at, updated_at;

-- name: ReplayDelivery :one
UPDATE deliveries
SET status = 'pending', attempt_count = 0, next_attempt_at = now(), lease_token = NULL, lease_expires_at = NULL,
    acked_at = NULL, last_error = NULL, updated_at = now()
WHERE id = sqlc.arg('id') AND status <> 'leased'
RETURNING id, subscription_id, consumer_id, event_id, status, attempt_count, max_attempts, next_attempt_at, lease_token, lease_expires_at, acked_at, last_error, created_at, updated_at;

-- name: HasDueDelivery :one
SELECT EXISTS (
    SELECT 1
    FROM deliveries
    WHERE consumer_id = sqlc.arg('consumer_id')
      AND (
          (status IN ('pending', 'retry') AND next_attempt_at <= now())
          OR (status = 'leased' AND lease_expires_at <= now())
      )
);

-- name: GetConsumerSchedule :one
SELECT
    EXISTS (
        SELECT 1
        FROM deliveries d1
        WHERE d1.consumer_id = sqlc.arg('consumer_id')
          AND (
              (d1.status IN ('pending', 'retry') AND d1.next_attempt_at <= now())
              OR (d1.status = 'leased' AND d1.lease_expires_at <= now())
          )
    ) AS has_due,
    (SELECT min(d2.next_attempt_at)
     FROM deliveries d2
     WHERE d2.consumer_id = sqlc.arg('consumer_id')
       AND d2.status IN ('pending', 'retry')
       AND d2.next_attempt_at > now()) AS next_retry_at,
    (SELECT min(d3.lease_expires_at)
     FROM deliveries d3
     WHERE d3.consumer_id = sqlc.arg('consumer_id')
       AND d3.status = 'leased'
       AND d3.lease_expires_at > now()) AS next_lease_at,
    now()::timestamptz AS db_now;

-- name: NotifyDeliveryContention :exec
SELECT pg_notify('delivery_contention', sqlc.arg('consumer_id')::text);

-- name: CanStreamDeliveries :one
SELECT EXISTS (
    SELECT 1
    FROM api_keys k
    JOIN consumers c ON c.id = sqlc.arg('consumer_id')
    WHERE k.id = sqlc.arg('key_id')
      AND k.revoked_at IS NULL
      AND 'deliveries:consume' = ANY(k.scopes)
      AND c.status = 'active'
);

-- name: DeleteAcknowledgedBefore :execrows
DELETE FROM deliveries
WHERE status = 'acknowledged' AND acked_at < sqlc.arg('cutoff');
