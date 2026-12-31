# Event Center

Event Center V0.1 is a self-hosted event hub for AI agents. It receives external events (GitHub and generic webhooks, GitHub release polling), stores them in PostgreSQL, matches subscriptions and delivers them to local agent clients over HTTPS with SSE notifications, leases and acknowledgements.

The implementation follows `docs/plans/` decisions: Go + Gin + oapi-codegen Strict Server with kin-openapi runtime request validation, PostgreSQL with pgx, sqlc-generated queries and Goose migrations, River background jobs, a Hey API-generated TypeScript SDK, a Pi Roam adapter, and the M7 Web Admin (`web/`, React + TypeScript 7 + Rsbuild + Base UI + TanStack Router/Query/Form, bundled into the single server Docker image with `bumblebee` light / `sunset` dark themes and password + TOTP/Passkey 2FA auth).

## Development

```bash
mise install
mise run dev        # Postgres, API with reload on 127.0.0.1:8080, Web Admin on 127.0.0.1:5173
mise run generate   # OpenAPI server types, sqlc store, Hey API SDK
mise run lint
mise run test
mise run check   # generate + lint + all tests (server, SDK, adapter) + build
```

`mise run dev` runs in the foreground. Stopping it stops the API, the Web Admin, and the `event-center-dev-pg` container. Database files stay in the `event-center-dev-pgdata` volume. The container and volume are created only when both are absent. The API master key stays in the DPAPI file under `%LOCALAPPDATA%\EventCenter\dev\`; the task does not write that key into the repository. Rsbuild reloads the Web Admin. The API restarts when files under `server/` change. Stop any process already listening on ports 5173 and 8080 before starting.

Integration tests start a real PostgreSQL 18 container through Testcontainers and require a running Docker daemon. Install SDK development dependencies with `cd sdk/typescript && bun install`. Regenerate the SDK with `mise run generate:sdk`; do not edit `src/generated/`. The SDK tests run with `cd sdk/typescript && bun test`. The adapter dependencies are a Bun workspace at `adapters/`: run `cd adapters && bun install` once. The adapter suite includes Pi host tests and a real Go server + PostgreSQL + Pi host end-to-end test (requires Docker and Go).

## GitHub event types

GitHub webhook sources store these events. Other actions receive HTTP 200 with status `ignored` and create no event. Draft releases are ignored.

| GitHub event | Action | Event Center type |
| --- | --- | --- |
| `issues` | `opened` | `github.issue.opened` |
| `pull_request` | `opened` | `github.pull_request.opened` |
| `pull_request` | `edited` | `github.pull_request.edited` |
| `pull_request` | `synchronize` | `github.pull_request.synchronize` |
| `pull_request` | `ready_for_review` | `github.pull_request.ready_for_review` |
| `pull_request` | `review_requested` | `github.pull_request.review_requested` |
| `release` | `published` | `github.release.published` |

The GitHub release watcher polls repositories and emits `github.release.published`.

## API keys and delivery queues

Create keys in **API Keys** or with `POST /api/v1/keys`. Supply a name and a nonempty list of scopes. Save the returned secret immediately. The server only shows it once.

A key with `deliveries:consume` can access **any active consumer**. The consumer ID selects a queue. It is not an access restriction. Share a key only within one trust boundary. Deleting a consumer does not revoke any keys. Revoke a key before deleting its record. `DELETE /api/v1/keys/{id}` revokes it, and `DELETE /api/v1/keys/{id}/permanent` removes a revoked key.

- Send `consumer_id` in the query for `GET /api/v1/deliveries/stream`.
- Send `consumer_id` in the JSON body for `POST /api/v1/deliveries/claim`.
- For `POST /api/v1/deliveries/{id}/ack` and `/nack`, send the same `consumer_id` and the `lease_token` from the claim.

**Breaking change:** [Review the upgrade steps](docs/operations/deployment.md#upgrade-to-scope-only-api-keys) before starting the new server. Old keys do not gain global consumption rights.

## Pi Roam adapter

The public server contract for other plugins is the [Pi Roam provider package](packages/pi-roam-provider/README.md), published from this repository to GitHub Packages as `@pzyyll/event-center-pi-roam-provider`.

The native plugin in `adapters/pi-roam` installs into a Pi Roam plugins folder. Its server facet listens for SSE notifications and claims deliveries: it places each event in the target session's main conversation as an untrusted plugin input (`author.kind = plugin`, `requestId = event.id`) and ACKs only after Pi Roam accepts it.

It registers callable management tools through Pi Roam's native tool-switch kind (`event__center__tools__*`). Each session gets its own Event Center consumer automatically, and notifications return to the session that asked for the monitor. The only global configuration is the Event Center URL and one Event Center token, plus an optional built-in GitHub token, stored in Pi Vault. There are no owner-approval or per-session setup steps. See the [setup guide](adapters/pi-roam/README.md#one-time-connection-setup).

GitHub access tries the built-in Vault token first, then the signed-in `gh` CLI. If the token request fails, hook lookup checks through `gh` before registering so a lost response cannot create a duplicate. The server keeps credentials out of model output and sends `gh` secrets over stdin.

Legacy environment variables remain only before the first global save (tests and development):

| Variable | Meaning |
| --- | --- |
| `EVENT_CENTER_URL`, `EVENT_CENTER_ADMIN_KEY` | Event Center URL and shared API key (include `deliveries:consume`) |
| `EVENT_CENTER_GITHUB_TOKEN` | Optional built-in GitHub token |
| `EVENT_CENTER_GITHUB_API_URL` | GitHub REST base URL override for tests |
| `EVENT_CENTER_CONSUMER_KEY`, `EVENT_CENTER_CONSUMER_ID`, `EVENT_CENTER_SESSION` | Legacy pre-provisioned delivery path |
| `EVENT_CENTER_WAIT_SECONDS`, `EVENT_CENTER_LIMIT`, `EVENT_CENTER_POLL_INTERVAL_MS` | Legacy poll tuning |

## Deployment check

`docker compose -f deploy/compose.yaml up -d --wait` starts PostgreSQL 18 and Event Center. Data persists across container restarts in the named PostgreSQL volume; `scripts/verify-persistence.mjs` runs the create/verify phases used in the restart check.

Migration 00003 quarantines legacy unscoped idempotency cache rows (metadata + SHA-256 digest) without deleting other data; see `docs/operations/security-upgrade.md` for old-record and rollback rules.
