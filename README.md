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

Integration tests start a real PostgreSQL 18 container through Testcontainers and require a running Docker daemon. The SDK tests run with `cd sdk/typescript && bun test`. The Pi Roam adapter test installs its package dependencies first (`cd adapters/pi-roam && bun install`).

## Pi Roam adapter

The native plugin in `adapters/pi-roam` installs into a Pi Roam plugins folder and long-polls Event Center deliveries. It places each event in the target session's main conversation as an untrusted plugin input (`author.kind = plugin`, `requestId = event.id`) and ACKs only after Pi Roam accepts it.

Environment read on each poll:

| Variable | Required | Meaning |
| --- | --- | --- |
| `EVENT_CENTER_URL` | yes | Event Center base URL |
| `EVENT_CENTER_CONSUMER_KEY` | yes | Consumer API key |
| `EVENT_CENTER_SESSION` | yes | Target Pi Roam session id |
| `EVENT_CENTER_WAIT_SECONDS` | no | Long-poll wait (default 20) |
| `EVENT_CENTER_LIMIT` | no | Claim batch size (default 10) |
| `EVENT_CENTER_POLL_INTERVAL_MS` | no | Idle/reconnect poll interval (default 300) |

## Deployment check

`docker compose -f deploy/compose.yaml up -d --wait` starts PostgreSQL 18 and Event Center. Data persists across container restarts in the named PostgreSQL volume; `scripts/verify-persistence.mjs` runs the create/verify phases used in the restart check.
