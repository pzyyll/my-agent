# Event Center

Event Center V0.1 is a self-hosted event hub for AI agents. It receives external events (GitHub and generic webhooks, GitHub release polling), stores them in PostgreSQL, matches subscriptions and delivers them to consumer clients over HTTPS with SSE notifications, leases and acknowledgements. Management is available through the REST API, the Web Admin and a native Streamable HTTP MCP endpoint at `/mcp`.

The implementation follows `docs/plans/` decisions: Go + Gin + oapi-codegen Strict Server with kin-openapi runtime request validation, PostgreSQL with pgx, sqlc-generated queries and Goose migrations, River background jobs, a Hey API-generated TypeScript SDK, a Pi Roam adapter, and the M7 Web Admin (`web/`, React + TypeScript 7 + Rsbuild + Base UI + TanStack Router/Query/Form, bundled into the single server Docker image with `bumblebee` light / `sunset` dark themes and password + TOTP/Passkey 2FA auth).

## Agent access over MCP

Event Center serves a Streamable HTTP MCP endpoint at `/mcp` in the same Go process as the REST API. Any Harness with a Streamable HTTP MCP client can manage Event Center with only the URL and a Bearer API key; management needs no local process, stdio bridge or Pi Roam plugin. The endpoint exposes 17 management tools. Tool discovery is filtered by the key's scopes, and every call rechecks them, so a revoked key fails on the next call. There are no MCP-only permissions or confirmation parameters. MCP does not expose raw event downloads, API keys, secret rotation, delivery claim, ACK or NACK, Pi Roam settings or GitHub hook management. Use the REST API or Web Admin for Event Center operations MCP does not expose; Pi Roam settings stay in Pi Roam, and GitHub hooks are configured in GitHub itself, not managed by Event Center. Delivery still requires a consumer client; connecting MCP never consumes deliveries.

The single operating guide for agents is the Event Center skill: [skills/event-center/SKILL.md](skills/event-center/SKILL.md). It covers resource relationships, query reuse, explicit Consumer selection, subscription filters and preview, webhook secret handoff, GitHub hook setup with `gh api`, delivery troubleshooting, replay limits and connection verification.

Example MCP client configuration (replace the placeholders):

```json
{
  "mcpServers": {
    "event-center": {
      "type": "http",
      "url": "https://<EVENT_CENTER_HOST>/mcp",
      "headers": {
        "Authorization": "Bearer <EVENT_CENTER_API_KEY>"
      }
    }
  }
}
```

Use the Harness's Streamable HTTP MCP client configuration when its keys differ. A reverse proxy in front of Event Center must forward `/mcp`, pass the `Authorization` header and stream responses without buffering.

Scopes follow the REST routes:

| Tools | Required scope |
| --- | --- |
| `list_sources`, `get_source` | `sources:read` |
| `create_webhook`, `pause_source`, `resume_source` | `sources:write` |
| `list_consumers`, `get_consumer` | `consumers:read` |
| `create_consumer` | `consumers:write` |
| `list_subscriptions`, `get_subscription`, `preview_subscription` | `subscriptions:read` |
| `manage_subscription` | `subscriptions:read` and `subscriptions:write` |
| `unsubscribe` | `subscriptions:write` |
| `list_events`, `get_event`, `list_deliveries` | `events:read` |
| `preview_subscription` with `event_id` | also `events:read` |
| `replay_event` | `deliveries:replay` and every management scope (full administrator check) |

`manage_subscription` returns `{subscription, changed, pending_repair?}`. `create_webhook` returns `{source, webhook}` and never a webhook secret.

Key argument contracts:

- `preview_subscription` takes `{subscription_id, filter?, event_id?}` or `{source_id, filter, event_id?}`; the two ID fields are mutually exclusive. With `subscription_id`, the saved source and `scope_mode` apply, and an optional `filter` is a temporary candidate override evaluated under that same saved scope without changing the stored subscription. With `source_id`, `filter` is required and evaluated in current scope. `event_id`, when supplied, must be on the same source and also requires `events:read`.
- `manage_subscription` action `update` requires `subscription_id` and a `filter` patch object made of `rules` or `conditions` and/or `exclude_actors`, or `exclude_actors` alone; `types` cannot be patched and `consumer_id` and `source_id` are rejected. A non-empty `rules` patch (1–64 single-type rules) sets `rules`, replacing any existing `rules` and removing top-level `types` and `conditions`; `conditions: []` clears top-level conditions; `exclude_actors: []` clears excluded actors; conditions patches, including `[]`, are rejected on a rules subscription. Omitted fields and `scope_mode` stay unchanged, including after a `rules` patch on a legacy-scoped subscription; semantic no-ops return `changed: false` without writing.
- `manage_subscription` action `create` reuses an enabled, semantically equivalent subscription in current scope. When an existing subscription is preserved instead, `pending_repair` is `{reason, subscription_id}` with `subscription_disabled`, `subscription_filter_mismatch` or `subscription_scope_mismatch` (a legacy `scope_mode` cannot be reused as current); existing subscriptions are never overwritten.

### Verify a Harness integration

Use an isolated Event Center service, a disposable database and test keys. Record the Harness name, version and result.

1. Configure another Harness that actually supports Streamable HTTP with only the URL and a test API key. Confirm tool discovery works and that a key with every required scope sees the 17 tools and no other tools.
2. Through that Harness, page through `list_sources` with `limit` and `next_cursor`, then call `preview_subscription` for a saved subscription with one `event_id`. Confirm `list_deliveries` shows no new delivery.
3. With a lower-scope test key, confirm a tool outside its scopes is absent from discovery and a direct call is refused without data or side effects. Revoke a test key and confirm the next call fails.
4. Bind two Consumers to different clients and subscribe both to one source. Disconnect MCP, submit a valid signed event, and confirm each Consumer receives its own delivery. Reconnect and confirm the same event and both deliveries are visible without creating duplicate sources, consumers or subscriptions.
5. With the Pi Roam plugin, subscribe the plugin-bound Consumer over `/mcp`. Close MCP and confirm the plugin wakes the session and ACKs the delivery. Stop the plugin and confirm MCP management still works; restart the plugin and confirm it claims the backlog. Check that no extra Consumer was created and no notification was duplicated.
6. If another actual Streamable HTTP Harness or authorization to configure it is unavailable, mark the cross-Harness step **not verified**. Protocol tests do not replace this manual check.

Automated coverage for the same boundary lives in `server/tests/integration/mcp_harness_test.go` and `adapters/pi-roam/tests/go-e2e.test.ts`.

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

A GitHub webhook source accepts any valid GitHub event and action. Event Center stores `github.<event>.<action>`; GitHub's `issues` event is normalized to `github.issue.<action>`. Events without an action use `github.<event>`. Unknown valid actions are stored, not dropped. `ping` receives HTTP 200 with status `ping` and stores no event. Invalid signatures, invalid payloads and repositories that do not match the source are rejected.

| GitHub webhook event | Action | Event Center type |
| --- | --- | --- |
| `issues` | any action, for example `opened` | `github.issue.<action>`, for example `github.issue.opened` |
| `pull_request` | `opened`, `edited`, `synchronize`, `ready_for_review`, `review_requested` or another action | `github.pull_request.<action>` |
| `workflow_run` | `completed`, `requested` or another action | `github.workflow_run.<action>` |
| `release` | `published`, `edited` or another action | `github.release.<action>` |

New subscriptions use current scope, where types accept exact values, `*` and terminal action wildcards such as `github.pull_request.*`. Legacy subscription scopes keep exact-match semantics, limit eligible types and exclude draft `github.release.published` events; current scope does not exclude draft releases. The GitHub release watcher polls repositories and emits `github.release.published`.

## API keys and delivery queues

Create keys in **API Keys** or with `POST /api/v1/keys`. Supply a name and a nonempty list of scopes. Save the returned secret immediately. The server only shows it once.

A key with `deliveries:consume` can access **any active consumer**. The consumer ID selects a queue. It is not an access restriction. Share a key only within one trust boundary. Deleting a consumer does not revoke any keys. Revoke a key before deleting its record. `DELETE /api/v1/keys/{id}` revokes it, and `DELETE /api/v1/keys/{id}/permanent` removes a revoked key.

- Send `consumer_id` in the query for `GET /api/v1/deliveries/stream`.
- Send `consumer_id` in the JSON body for `POST /api/v1/deliveries/claim`.
- For `POST /api/v1/deliveries/{id}/ack` and `/nack`, send the same `consumer_id` and the `lease_token` from the claim.

**Breaking change:** [Review the upgrade steps](docs/operations/deployment.md#upgrade-to-scope-only-api-keys) before starting the new server. Old keys do not gain global consumption rights.

## Pi Roam adapter

The public server contract for other plugins is the [Pi Roam provider package](packages/pi-roam-provider/README.md), published from this repository to GitHub Packages as `@pzyyll/event-center-pi-roam-provider`.

The native plugin in `adapters/pi-roam` installs into a Pi Roam plugins folder. Its server facet binds each session to its own Event Center Consumer, listens for SSE delivery hints and claims deliveries: it places each event in the target session's main conversation as an untrusted plugin input (`author.kind = plugin`, `requestId = event.id`) and ACKs only after Pi Roam accepts it. Session settings show the session's copyable Consumer ID so MCP calls can name that target explicitly.

The plugin does not register general Event Center management tools. Connect the Harness to `/mcp` and load the [Event Center skill](skills/event-center/SKILL.md) to discover and manage sources, consumers, subscriptions, previews, delivery diagnosis and replay. The plugin keeps the Event Center URL and API key in Pi Vault for delivery and Consumer binding; credentials never reach the model or worker, and each session receives no per-consumer key. See the [adapter guide](adapters/pi-roam/README.md) for setup, upgrade and transport details.

## Deployment check

`docker compose -f deploy/compose.yaml up -d --wait` starts PostgreSQL 18 and Event Center. Data persists across container restarts in the named PostgreSQL volume; `scripts/verify-persistence.mjs` runs the create/verify phases used in the restart check.

Migration 00003 quarantines legacy unscoped idempotency cache rows (metadata + SHA-256 digest) without deleting other data; see `docs/operations/security-upgrade.md` for old-record and rollback rules.
