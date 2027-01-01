# Deployment (Linux + Docker Compose)

Event Center V0.1 runs as two containers: `postgres` (PostgreSQL 18, persistent volume) and `event-center` (multi-stage Go build, non-root user, read-only root filesystem, dropped capabilities). The database is on an internal network and is not published.

## First start

1. Copy `deploy/.env.example` to `deploy/.env` and set a strong `POSTGRES_PASSWORD` and a fresh `EVENT_CENTER_MASTER_KEY` (`openssl rand -base64 32`). Keep `deploy/.env` out of version control.
2. Set `EVENT_CENTER_PUBLIC_BASE_URL` to the public HTTPS origin that proxies to `event-center:8080`.
3. Start: `docker compose -f deploy/compose.yaml up -d --build --wait`.
4. Open `EVENT_CENTER_PUBLIC_BASE_URL` in a browser to complete one-time administrator initialization at `/setup` (closes permanently with HTTP 409 once an admin user exists), then bind TOTP Authenticator and/or Passkey under `/settings/security`. You can also create a user or recover from lost 2FA via CLI:
   - `docker compose -f deploy/compose.yaml exec event-center /usr/local/bin/event-center admin create-key --name admin`
   - `printf '%s\n' '<password>' | docker compose -f deploy/compose.yaml exec -T event-center /usr/local/bin/event-center admin create-user --username admin --password-stdin`
   - `docker compose -f deploy/compose.yaml exec event-center /usr/local/bin/event-center admin reset-2fa --username admin`

WebAuthn (Passkey) requires HTTPS in production (`http://localhost` is allowed for local development) and `EVENT_CENTER_PUBLIC_BASE_URL` matching the browser origin (override with `EVENT_CENTER_WEBAUTHN_RP_ID` / `EVENT_CENTER_WEBAUTHN_RP_ORIGINS` if needed).

To enable optional Cloudflare Turnstile verification on `/login` (password and Passkey login begin), set both `EVENT_CENTER_TURNSTILE_SITE_KEY` and `EVENT_CENTER_TURNSTILE_SECRET_KEY` in `deploy/.env`. Leave both empty to keep Turnstile disabled. Setting only one of the pair fails startup. Use `EVENT_CENTER_TURNSTILE_VERIFY_URL` only if you must override the default `https://challenges.cloudflare.com/turnstile/v0/siteverify` endpoint.

The server applies Goose and River migrations at startup, before it reports ready. `GET /readyz` checks PostgreSQL; the container healthcheck calls it.

## Reverse proxy and HTTPS

Terminate TLS at a reverse proxy (Caddy, nginx, Traefik) and forward to `http://127.0.0.1:8080` (or the compose port). Forward `X-Request-ID` when present, keep request bodies bounded (the service enforces `EVENT_CENTER_BODY_LIMIT_BYTES`, default 1 MiB, for webhook, `/mcp` and receiver requests, and `EVENT_CENTER_MANAGEMENT_BODY_LIMIT_BYTES`, default 1 MiB, only for `POST /api/v1/subscriptions` and `PATCH /api/v1/subscriptions/{id}`), and never expose PostgreSQL publicly. Management API (`/api/v1/*`) uses Bearer API keys; webhook endpoints (`/hooks/*`) use per-endpoint HMAC or Bearer secrets.

The two body limits are separate because subscription create/update bodies carry structured filters and persistent `instructions` of up to 16000 Unicode code points (up to 64 KB as UTF-8). Keep `EVENT_CENTER_MANAGEMENT_BODY_LIMIT_BYTES` large enough for the longest valid instruction and filter payload; it does not apply to any other management route. Requests above the applicable limit return `413` with problem type `payload_too_large`; bounded read failures return `400` and never reach handlers or store partial bodies.

The MCP endpoint (`/mcp`) uses stateless Streamable HTTP with JSON responses. No session affinity or streaming response buffering is required. Configure the reverse proxy as follows:

- Preserve the public `Host` from `EVENT_CENTER_PUBLIC_BASE_URL`. On a loopback listener, the service returns `403` for other non-loopback `Host` values. Do not trust `X-Forwarded-Host` or `Forwarded` to override the Host check.
- Forward `Authorization` (Bearer API key only; `/mcp` rejects Web Admin cookies), `Accept` (must include `application/json` and `text/event-stream`), `MCP-Protocol-Version`, `Mcp-Method`, `Mcp-Name`, and any `Mcp-Param-*` headers unchanged.
- Keep the proxy request body limit at or above both `EVENT_CENTER_BODY_LIMIT_BYTES` and `EVENT_CENTER_MANAGEMENT_BODY_LIMIT_BYTES`, and set the proxy read timeout above the longest tool call.
- Keep `Origin` unchanged. Requests with an `Origin` outside `EVENT_CENTER_PUBLIC_BASE_URL` and `EVENT_CENTER_WEBAUTHN_RP_ORIGINS` are rejected; server clients without `Origin` are allowed.

## Graceful restart and upgrades

`docker compose -f deploy/compose.yaml restart event-center` (or `up -d --build`) sends SIGTERM; the process stops accepting requests, shuts the HTTP server down gracefully and stops River workers before closing the pool. Postgres keeps the `pgdata` volume, so events, subscriptions, deliveries and consumer progress survive rebuilds and restarts.

### Upgrade to scope-only API keys

Migration `00008_scope_only_api_keys.sql` runs at startup. It revokes keys bound to a consumer and keys with only `deliveries:consume`. It removes `deliveries:consume` from existing mixed-scope keys, including old CLI keys. Other permissions remain unchanged. It preserves queues, subscriptions and deliveries.

1. Verify Web Admin access. Stop old clients and server replicas. Back up the database before you start the new release. Do not mix server versions.
2. Start the new server. In **API Keys**, issue a new key for each trusted integration. `deliveries:consume` grants access to every active queue, even those created later. The server no longer supports `POST /api/v1/consumers/{id}/keys`.
3. Upgrade the SDK and Pi Roam adapter together. Set the new key in Pi Roam. Include `consumers:read`, `consumers:write`, `subscriptions:read`, `subscriptions:write`, `sources:read`, `sources:write`, `events:read` and `deliveries:consume` for all monitoring tools. The adapter does not need `keys:manage`.
4. Resume clients with explicit consumer IDs. Verify that each queue receives and acknowledges its own test event.

For rollback, restore the backup and matching binaries together. The down migration cannot recover old key bindings. A backup can reactivate retired credentials. Review them before reconnecting clients.

## Retention and audit

A River periodic job deletes acknowledged deliveries older than `EVENT_CENTER_ACKNOWLEDGED_RETENTION_DAYS` (default 30); unacknowledged deliveries, retry and dead-letter rows are retained. Management writes append redacted rows to `audit_logs` (actor key, method, resource, request id, status); Authorization headers, request bodies and webhook secrets are never logged.

## Operations checklist

- Monitor `/readyz`, container health and the `event-center` logs (JSON lines with request id, method, path pattern, status and latency; no headers or bodies).
- Alert on repeated `dead_letter` deliveries and on webhook 4xx/5xx responses.
- Rotate a webhook signing secret with `POST /api/v1/sources/{id}/webhook/rotate-secret`, then update the external sender.
- Revoke a leaked API key with `DELETE /api/v1/keys/{id}`; revocation is immediate. Permanently remove a revoked key with `DELETE /api/v1/keys/{id}/permanent`. An active key returns 409.

## Application rate limits

The Go server limits `/api/v1/*` and `/hooks/*` in process with token buckets from `golang.org/x/time/rate`. Health and readiness endpoints are exempt. Over-limit requests receive HTTP `429`, `Retry-After`, and an RFC 9457 `rate_limited` Problem response.

| Environment variable | Default | Bucket |
| --- | ---: | --- |
| `EVENT_CENTER_RATE_LIMIT_ENABLED` | `true` | Set `false` only for tests or when an upstream limiter is proven sufficient |
| `EVENT_CENTER_RATE_LIMIT_GLOBAL_PER_MINUTE` / `_BURST` | `1200` / `300` | Process-wide backstop for invalid credentials and rotating endpoint ids; also covers valid traffic |
| `EVENT_CENTER_RATE_LIMIT_API_PER_MINUTE` / `_BURST` | `240` / `60` | Authenticated API-key id, after authentication |
| `EVENT_CENTER_RATE_LIMIT_WEBHOOK_PER_MINUTE` / `_BURST` | `300` / `100` | Webhook endpoint public id in `/hooks/<id>` |

Per-key buckets are bounded to 4096 entries and idle buckets expire after ten minutes. The limiter does not trust forwarded client-IP headers: behind `nginx-proxy` and Cloudflare those are not reliable bucket identities. Invalid API credentials consume only the global bucket. All values are single-instance, in-memory limits; use Cloudflare/Nginx rate limiting for edge protection and distributed deployments. When enabled, every rate and burst must be positive.

## OpenAPI request validation

The server validates requests against its embedded OpenAPI contract at runtime with `kin-openapi`, using `oapi-codegen/gin-middleware`. It runs after API authentication, per-key rate limiting and idempotency/body-size handling, so missing credentials still return `401`, an oversized webhook still returns `413`, and webhook HMAC verification still receives the original bytes. Invalid paths, query parameters and JSON bodies return RFC 9457 Problem Details (`invalid_request`, HTTP 400). Health and readiness endpoints, and unknown routes, are unaffected.

`EVENT_CENTER_REQUEST_VALIDATION_ENABLED` defaults to `true`; disable it only for a controlled diagnostic comparison. Contract tests validate the embedded specification and HTTP tests cover missing fields, wrong types, length/range limits and malformed JSON.

## Delivery SSE stream (`GET /api/v1/deliveries/stream?consumer_id={uuid}`)

Event Center sends empty `event: delivery.available` (`data: {}`) hints over HTTPS SSE so consumers stop idle long-polling. Existing `POST /api/v1/deliveries/claim` remains available for compatibility (`transport: "long-poll"`).

### PostgreSQL and replica requirements

- Migration `00005_delivery_signals.sql` installs `deliveries_signal_trigger` (`AFTER INSERT OR UPDATE`), calling `pg_notify('delivery_signals', consumer_id)` only on insert or changes to `status`, `next_attempt_at`, or `lease_expires_at`.
- Each Go instance opens **one dedicated PostgreSQL session** (`pgx.Connect`) listening on `delivery_signals` and `delivery_contention`. Do **not** route this session through a transaction-mode pooler (such as PgBouncer transaction pooling).
- If the listener disconnects, the instance closes active streams, rejects new streams with HTTP `503` until `LISTEN` is restored, and reconnects with jittered backoff. Reconnected streams recompute backlog and future deadlines from PostgreSQL immediately.
- Limits: 8 concurrent streams per consumer and 1024 per instance (HTTP `429` before SSE headers). Comment heartbeats (`: ping`) run every 15 seconds.

### Reverse proxy configuration (required before production rollout)

Configure the HTTPS reverse proxy for `GET /api/v1/deliveries/stream` with:

- Response buffering **disabled** (`proxy_buffering off;` on nginx; respect `X-Accel-Buffering: no`).
- Response compression **disabled** (respect `Cache-Control: no-store, no-transform`).
- Idle/read timeout **above** the 15-second heartbeat interval (for example `proxy_read_timeout 60s;`).
- HTTP/1.1 or HTTP/2 streaming preserved with `Connection` passthrough when applicable.

Verify first-frame flush, `: ping` heartbeat visibility, slow-reader eviction, disconnect cleanup, and concurrent legacy long-poll clients through the **target production HTTPS proxy** before rollout. Unverified proxy behavior blocks production release.

### SSE rollout and rollback (same API version)

1. Deploy migration `00005_delivery_signals.sql` and the updated server first. Confirm each replica logs no `signal_listener_*` errors.
2. Migrate one test consumer, then remaining consumers in stages. Track aggregate SSE counters (`StreamHub.Metrics()`: active streams, hints sent, notifications, listener disconnects, listener errors) without per-consumer labels, payloads, or credentials.
3. To roll back, switch clients back to explicit `transport: "long-poll"` first. Keep durable rows, subscriptions, and leases intact. Remove the trigger (`goose down`) only after all SSE clients are disconnected and the previous server binary is restored.
