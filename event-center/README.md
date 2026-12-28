# Event Center

Event Center V0.1 is a self-hosted event hub for AI agents. It receives external events (GitHub and generic webhooks, GitHub release polling), stores them in PostgreSQL, matches subscriptions and delivers them to local agent clients over HTTPS long polling with leases and acknowledgements.

The implementation follows `docs/plans/` decisions: Go + Gin + oapi-codegen Strict Server, PostgreSQL with pgx and Goose migrations, River background jobs, a TypeScript SDK and a Pi Roam adapter. The web admin is V0.2 (M7).

## Development

```bash
mise install
mise run generate:api
mise run lint
mise run test
mise run check   # generate + lint + all tests (server, SDK, adapter) + build
```

Integration tests start a real PostgreSQL 18 container through Testcontainers and require a running Docker daemon. The SDK tests run with `cd sdk/typescript && bun test`. The adapter dependencies are a Bun workspace at `adapters/`: run `cd adapters && bun install` once. The adapter suite includes Pi host tests and a real Go server + PostgreSQL + Pi host end-to-end test (requires Docker and Go).

## Pi Roam adapter

The native plugin in `adapters/pi-roam` installs into a Pi Roam plugins folder. Its server facet long-polls Event Center deliveries: it places each event in the target session's main conversation as an untrusted plugin input (`author.kind = plugin`, `requestId = event.id`) and ACKs only after Pi Roam accepts it.

It also registers callable management tools through Pi Roam's native tool-switch kind (`event__center__tools__*`: sources, GitHub repository/release watches, subscriptions, pause/resume, history). These tools run through a worker-only broker on the server; the management path uses a **separate** admin key and never falls back to the delivery consumer key. Each tool has a native per-session switch, and every call is denied by default until the trusted owner person approves the exact session, repository and operation through the **Owner approvals** panel on the native Event Center Settings page (backed by the owner-only `event-center.grants` remote; `register_hook` and `rotate_secret` are separate operations). The receiving session is isolated from management grants; run tools from a separate control session. The worker never receives either credential. GitHub calls can target a local API via `EVENT_CENTER_GITHUB_API_URL` for tests.

Use **Settings → Things → Event Center** at Global to save the endpoint, consumer ID, receiving session and Vault credentials. See the [setup guide](adapters/pi-roam/README.md#global-connection). The first save disables all legacy environment settings without importing keys.

Legacy environment variables (before the first save only):

| Variable | Required | Meaning |
| --- | --- | --- |
| `EVENT_CENTER_URL` | yes | Event Center base URL |
| `EVENT_CENTER_CONSUMER_KEY` | yes | Consumer API key |
| `EVENT_CENTER_SESSION` | delivery yes | Target Pi Roam session id |
| `EVENT_CENTER_ADMIN_KEY` | tools yes | Separate management API key (never the consumer key) |
| `EVENT_CENTER_GITHUB_TOKEN` | tools optional | GitHub token for local hook registration/verification |
| `EVENT_CENTER_GITHUB_API_URL` | no | GitHub REST base URL (default `https://api.github.com`; local fake in tests) |
| `EVENT_CENTER_CONSUMER_ID` | tools optional | Default consumer for ensured subscriptions |
| `EVENT_CENTER_WAIT_SECONDS` | no | Long-poll wait (default 20) |
| `EVENT_CENTER_LIMIT` | no | Claim batch size (default 10) |
| `EVENT_CENTER_POLL_INTERVAL_MS` | no | Idle/reconnect poll interval (default 300) |

## Deployment check

`docker compose -f deploy/compose.yaml up -d --wait` starts PostgreSQL 18 and Event Center. Data persists across container restarts in the named PostgreSQL volume; `scripts/verify-persistence.mjs` runs the create/verify phases used in the restart check.

Migration 00003 quarantines legacy unscoped idempotency cache rows (metadata + SHA-256 digest) without deleting other data; see `docs/operations/security-upgrade.md` for old-record and rollback rules.
