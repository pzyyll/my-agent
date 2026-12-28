# Event Center

Event Center V0.1 is a self-hosted event hub for AI agents. It receives external events (GitHub and generic webhooks, GitHub release polling), stores them in PostgreSQL, matches subscriptions and delivers them to local agent clients over HTTPS long polling with leases and acknowledgements.

The implementation follows `docs/plans/` decisions: Go + Gin + oapi-codegen Strict Server, PostgreSQL with pgx and Goose migrations, River background jobs, a TypeScript SDK and a Pi Roam adapter. The web admin is V0.2 (M7).

## Development

```bash
mise install
mise run generate:api
mise run lint
mise run test
```

Integration tests start a real PostgreSQL 18 container through Testcontainers and require a running Docker daemon.
