-- name: ListAPIKeys :many
SELECT id, name, prefix, scopes, consumer_id, revoked_at, created_at, last_used_at
FROM api_keys
WHERE (sqlc.narg('cursor_at')::timestamptz IS NULL
       OR (created_at, id) < (sqlc.narg('cursor_at')::timestamptz, sqlc.narg('cursor_id')::uuid))
ORDER BY created_at DESC, id DESC
LIMIT sqlc.arg('limit')::bigint;

-- name: ListAuditLogs :many
SELECT id, at, actor_key_id, actor_user_id, actor_name, action, resource_type, resource_id, request_id, status, metadata
FROM audit_logs
WHERE (sqlc.narg('resource')::text IS NULL OR resource_type = sqlc.narg('resource')::text)
  AND (sqlc.narg('status_min')::integer IS NULL OR status >= sqlc.narg('status_min')::integer)
  AND (sqlc.narg('cursor_id')::bigint IS NULL OR id < sqlc.narg('cursor_id')::bigint)
ORDER BY id DESC
LIMIT sqlc.arg('limit')::bigint;

-- name: CountSourcesByStatus :one
SELECT
    count(*)::bigint AS total,
    count(*) FILTER (WHERE status = 'active')::bigint AS active,
    count(*) FILTER (WHERE status = 'paused')::bigint AS paused,
    count(*) FILTER (WHERE status = 'archived')::bigint AS archived
FROM sources;

-- name: CountConsumersSummary :one
SELECT
    count(*)::bigint AS total,
    count(*) FILTER (WHERE status = 'active')::bigint AS active
FROM consumers;

-- name: CountSubscriptionsSummary :one
SELECT
    count(*)::bigint AS total,
    count(*) FILTER (WHERE enabled)::bigint AS enabled
FROM subscriptions;

-- name: CountDeliveriesByStatus :one
SELECT
    count(*) FILTER (WHERE status = 'pending')::bigint AS pending,
    count(*) FILTER (WHERE status = 'leased')::bigint AS leased,
    count(*) FILTER (WHERE status = 'retry')::bigint AS retry,
    count(*) FILTER (WHERE status = 'acknowledged')::bigint AS acknowledged,
    count(*) FILTER (WHERE status = 'dead_letter')::bigint AS dead_letter
FROM deliveries;

-- name: CountEvents24h :one
SELECT count(*)::bigint FROM events WHERE received_at >= now() - interval '24 hours';

-- name: CountFailingWatchers :one
SELECT count(*)::bigint FROM watchers WHERE last_error IS NOT NULL AND last_error <> '';
