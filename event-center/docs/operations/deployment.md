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

Terminate TLS at a reverse proxy (Caddy, nginx, Traefik) and forward to `http://127.0.0.1:8080` (or the compose port). Forward `X-Request-ID` when present, keep request bodies bounded (the service enforces `EVENT_CENTER_BODY_LIMIT_BYTES`, default 1 MiB), and never expose PostgreSQL publicly. Management API (`/api/v1/*`) uses Bearer API keys; webhook endpoints (`/hooks/*`) use per-endpoint HMAC or Bearer secrets.

## Graceful restart and upgrades

`docker compose -f deploy/compose.yaml restart event-center` (or `up -d --build`) sends SIGTERM; the process stops accepting requests, shuts the HTTP server down gracefully and stops River workers before closing the pool. Postgres keeps the `pgdata` volume, so events, subscriptions, deliveries and consumer progress survive rebuilds and restarts.

## Retention and audit

A River periodic job deletes acknowledged deliveries older than `EVENT_CENTER_ACKNOWLEDGED_RETENTION_DAYS` (default 30); unacknowledged deliveries, retry and dead-letter rows are retained. Management writes append redacted rows to `audit_logs` (actor key, method, resource, request id, status); Authorization headers, request bodies and webhook secrets are never logged.

## Operations checklist

- Monitor `/readyz`, container health and the `event-center` logs (JSON lines with request id, method, path pattern, status and latency; no headers or bodies).
- Alert on repeated `dead_letter` deliveries and on webhook 4xx/5xx responses.
- Rotate a webhook signing secret with `POST /api/v1/sources/{id}/webhook/rotate-secret`, then update the external sender.
- Revoke a leaked API key with `DELETE /api/v1/keys/{id}`; revocation is immediate.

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
