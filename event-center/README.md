# Event Center

Event Center V0.1 is a self-hosted event hub for AI agents. It receives external events (GitHub and generic webhooks, GitHub release polling), stores them in PostgreSQL, matches subscriptions and delivers them to consumer clients over HTTPS with SSE notifications, leases and acknowledgements. Management is available through the REST API, the Web Admin and a native Streamable HTTP MCP endpoint at `/mcp`.

The implementation follows `docs/plans/` decisions: Go + Gin + oapi-codegen Strict Server with kin-openapi runtime request validation, PostgreSQL with pgx, sqlc-generated queries and Goose migrations, River background jobs, a Hey API-generated TypeScript SDK, a Pi Roam adapter, and the M7 Web Admin (`web/`, React + TypeScript 7 + Rsbuild + Base UI + TanStack Router/Query/Form, bundled into the single server Docker image with `bumblebee` light / `sunset` dark themes and password + TOTP/Passkey 2FA auth).

## Agent access over MCP

Event Center serves a Streamable HTTP MCP endpoint at `/mcp` in the same Go process as the REST API. Any Harness with a Streamable HTTP MCP client can manage Event Center with only the URL and a Bearer API key; management needs no local process, stdio bridge or Pi Roam plugin. The endpoint exposes 18 tools. Tool discovery is filtered by the key's scopes, and every call rechecks them, so a revoked key fails on the next call. There are no MCP-only permissions or confirmation parameters. MCP exposes consumer connection management, but never a long-lived receiver token: only `manage_consumer_connection` action `create` returns a one-time pairing link, and the target pairs directly with Event Center. MCP does not expose raw event downloads, API keys, secret rotation, delivery claim, ACK or NACK, Pi Roam settings or GitHub hook management. Use the REST API or Web Admin for Event Center operations MCP does not expose; Pi Roam settings stay in Pi Roam, and GitHub hooks are configured in GitHub itself, not managed by Event Center. Delivery still requires a consumer client; connecting MCP never consumes deliveries.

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
| `manage_consumer_connection` | `consumers:read`, `consumers:write` and every management scope (full administrator check) |

`manage_subscription` returns `{subscription, changed, pending_repair?}`. Subscription responses include persistent `title` (short single-line label, trimmed on write, 1-120 Unicode code points, control characters and NUL rejected) and `instructions`, `instructions_revision`, `instructions_updated_at` and `instructions_updated_by` (`management`, `receiver`, `mcp` or `legacy`); older servers and SDKs may omit these fields. Instruction text is never written to logs, errors or traces. `create_webhook` returns `{source, webhook}` and never a webhook secret. `manage_consumer_connection` returns `{id, consumer_id, connection_url, expires_at}` for `create`, metadata only in `{items}` for `list`, and `{revoked: true, connection_id}` for `revoke`. Only `create` returns the one-time pairing URL; treat it as a secret.

Key argument contracts:

- `preview_subscription` takes `{subscription_id, filter?, event_id?}` or `{source_id, filter, event_id?}`; the two ID fields are mutually exclusive. With `subscription_id`, the saved source and `scope_mode` apply, and an optional `filter` is a temporary candidate override evaluated under that same saved scope without changing the stored subscription. With `source_id`, `filter` is required and evaluated in current scope. `event_id`, when supplied, must be on the same source and also requires `events:read`.
- `manage_subscription` action `update` requires `subscription_id` and at least one of `title`, a `filter` patch object or an instruction update. `title` may be sent alone or with `filter` and/or `instructions`; when omitted for filter, instruction or enabled updates the stored title is unchanged. Title writes trim surrounding whitespace, reject values longer than 120 Unicode code points or containing control characters/NUL, and leave instructions and their metadata unchanged. `instructions` (plain text that may contain Markdown, at most 16000 Unicode code points, no NUL; `""` clears, `null` is rejected) must be sent together with `expected_revision`, a non-negative integer. The server checks the revision before comparing text: a stale `expected_revision` returns a `conflict` error whose message contains `instructions_conflict` and writes nothing (including any title or filter in the same call); equal text at the current revision does not increase the revision. A `filter` patch is made of `rules` or `conditions` and/or `exclude_actors`, or `exclude_actors` alone; `types` cannot be patched and `consumer_id`, `source_id`, `instructions` without `expected_revision` and `expected_revision` without `instructions` are rejected. A non-empty `rules` patch (1–64 single-type rules) sets `rules`, replacing any existing `rules` and removing top-level `types` and `conditions`; `conditions: []` clears top-level conditions; `exclude_actors: []` clears excluded actors; conditions patches, including `[]`, are rejected on a rules subscription. Omitted fields, instructions (for filter-only calls) and `scope_mode` stay unchanged, including after a `rules` patch on a legacy-scoped subscription; semantic no-ops return `changed: false` without writing. Title, filter and instruction changes in one call commit atomically.
- `manage_subscription` action `create` requires `title` (validated and trimmed as above) and reuses an enabled, semantically equivalent subscription in current scope. A different requested title does not cause a mismatch and never overwrites the stored title; the existing subscription is returned with its current title. It accepts optional `instructions`, saved on creation (revision 1 with source `mcp` when non-empty; empty text starts at revision 0); omitted instructions are neither compared nor overwritten. When an existing subscription is preserved instead, `pending_repair` is `{reason, subscription_id}` with `subscription_disabled`, `subscription_filter_mismatch`, `subscription_scope_mismatch` or `subscription_instructions_mismatch` (explicit text differs from the stored text), checked in that order; a legacy `scope_mode` cannot be reused as current and existing subscriptions are never overwritten.
- `manage_subscription` actions `pause` and `resume` reject `title` and never change the title, instructions or `instructions_revision`; filter-only updates also leave the title, instructions and revision unchanged.
- `manage_consumer_connection` takes `{action: "create" | "list", consumer_id}` or `{action: "revoke", consumer_id, connection_id}`. `connection_id` is rejected for `create` and `list`. All three actions require the full administrator check, both in discovery and on direct calls; `consumers:read` and `consumers:write` alone are insufficient. `list` returns `{items}` with `{id, consumer_id, status, created_at, expires_at, paired_at, revoked_at}` metadata only (`status` is `pending`, `active`, `expired` or `revoked`) and never the URL fragment, code or receiver token. `revoke` is idempotent for the same consumer and returns `not_found` for unknown or cross-consumer connection ids.

### Verify a Harness integration

Use an isolated Event Center service, a disposable database and test keys. Record the Harness name, version and result.

1. Configure another Harness that actually supports Streamable HTTP with only the URL and a test API key. Confirm tool discovery works and that a key with every required scope sees the 18 tools and no other tools.
2. With a full-administrator test key, call `manage_consumer_connection` action `create` for a disposable Consumer. Confirm `list` returns metadata only and never the code or a receiver token, and `revoke` returns `{revoked: true, connection_id}`. Confirm a limited key that holds only `consumers:read` and `consumers:write` cannot discover or call the tool.
3. Through that Harness, page through `list_sources` with `limit` and `next_cursor`, then call `preview_subscription` for a saved subscription with one `event_id`. Confirm `list_deliveries` shows no new delivery.
4. With a lower-scope test key, confirm a tool outside its scopes is absent from discovery and a direct call is refused without data or side effects. Revoke a test key and confirm the next call fails.
5. Bind two Consumers to different clients and subscribe both to one source. Disconnect MCP, submit a valid signed event, and confirm each Consumer receives its own delivery. Reconnect and confirm the same event and both deliveries are visible without creating duplicate sources, consumers or subscriptions.
6. With the Pi Roam plugin, subscribe the plugin-bound Consumer over `/mcp`. Close MCP and confirm the plugin wakes the session and ACKs the delivery. Stop the plugin and confirm MCP management still works; restart the plugin and confirm it claims the backlog. Check that no extra Consumer was created and no notification was duplicated.
7. If another actual Streamable HTTP Harness or authorization to configure it is unavailable, mark the cross-Harness step **not verified**. Protocol tests do not replace this manual check.

Automated coverage for the same boundary lives in `server/tests/integration/mcp_harness_test.go`, `server/tests/integration/mcp_connections_test.go` and `adapters/pi-roam/tests/go-e2e.test.ts`.

## Consumer connections and session delivery

Sessions do not receive an Event Center management key. A session, or any target that must receive events, pairs once with a one-time connection link and then uses a restricted receiver credential:

1. An administrator issues a connection for one Consumer in Web Admin (**Consumers → 管理连接 → 签发连接**) or through `manage_consumer_connection` action `create` with a full-administrator API key. The result is `{id, consumer_id, connection_url, expires_at}`. `connection_url` is `<PublicBaseURL>/connect#<code>`: the fragment holds a one-time pairing code, is never sent in an HTTP request, and is valid for 10 minutes and one exchange. Treat the whole URL as a secret. Prefer the Web copy button and paste it directly into the target plugin's pairing input. Do not write it to logs, query parameters, public conversation or other persistent storage. Web Admin keeps it only in the page dialog and clears it on copy or close.
2. The target exchanges the code with `POST /api/v1/receiver/pair` and body `{code}` only. A successful `200` returns `{connection_id, consumer_id, token}` with `Cache-Control: no-store`; this is the only response that returns the long-lived receiver token. An expired, reused, revoked code or a disabled Consumer is refused. The Pi Roam plugin stores the token in Pi Vault under a Vault reference owned by that session; the binding row keeps only the reference and connection metadata.
3. The target uses the receiver API with `Authorization: Bearer <receiver token>`. Receiver routes accept only this receiver credential: cookies, management API keys and a caller-supplied `consumer_id` are not accepted, and the server derives the Consumer from the token. Another queue and a non-existent resource both return `404`. The routes are:
   - `GET /api/v1/receiver` → `{connection_id, consumer_id, name, status}`.
   - `GET /api/v1/receiver/subscriptions` and `GET`, `PATCH`, `DELETE /api/v1/receiver/subscriptions/{id}` for its own subscriptions. `PATCH` accepts either `{enabled}` or `{instructions, expected_revision}` and never both in one call. Instructions follow the same limits and optimistic revision checks as management updates (`instructions_conflict` on a stale revision, source `receiver`); responses include the stored `title`, but `title`, filter, scope and ownership changes, subscription creation and replay are refused.
   - `GET /api/v1/receiver/sources/{id}` for a source linked to its own subscription, with a safe summary only.
   - `GET /api/v1/receiver/deliveries` (required `subscription_id`; optional `limit`, `cursor`, `status`, `event_id`) and `GET /api/v1/receiver/events/{id}` for an event with its own delivery.
   - `GET /api/v1/receiver/stream` (SSE hints), `POST /api/v1/receiver/claim`, and `POST /api/v1/receiver/deliveries/{id}/ack` and `/nack` with `{lease_token}` (NACK also accepts `error`). Each claimed item carries a snapshot of the subscription at claim time: `subscription_id`, `instructions` and `instructions_revision`. Already queued inputs are not changed retroactively; retries and technical replays reuse the same `delivery_id`, while deliveries of different subscriptions for one event have different delivery ids and stay independent.
4. Every receiver request rechecks the connection and Consumer status. Each claim round and long-poll round rechecks them again. After revocation, an open SSE stream closes before the next hint and no later than one heartbeat, and a new claim is refused.

Connection states are `pending` (issued, not paired), `active` (paired), `expired` (exchange deadline passed before pairing) and `revoked`. `expires_at` is only the exchange deadline; it does not limit an issued receiver token. `manage_consumer_connection` action `list`, `GET /api/v1/consumers/{id}/connections` and Web Admin show metadata only and never a code, URL fragment or token.

- **Client presence**: each Consumer also reports `online` and `last_seen_at` in the REST API, MCP and Web Admin. An open SSE stream or a claim on either delivery API refreshes them; `online` turns false about 45 seconds after the last activity. `active` only means paired, so a paired Consumer can be offline. A null `last_seen_at` means no client has been seen since this field was introduced.
- **Revoke**: an administrator revokes a pending or active connection in Web Admin or with `manage_consumer_connection` action `revoke` (or `DELETE /api/v1/consumers/{id}/connections/{connection_id}`). Revocation is addressed by both ids, is idempotent, and fails for a connection owned by another Consumer. It immediately invalidates the link or receiver token. It does not recall messages already accepted, and it does not delete the Consumer, subscriptions, events or deliveries. Revoking a pending connection makes its link unusable.
- **Disconnect**: disconnecting in the Pi Roam plugin removes only the local binding and its Vault reference. It does not call the management API and does not delete the Consumer, subscriptions or deliveries in Event Center. To receive again, the session pairs with a new link for the same Consumer.
- **Rebind**: the same Consumer keeps its subscriptions and queues. A new link for that Consumer pairs the session again; the old binding and its Vault reference are replaced. Stop the old delivery loop before switching so no old event enters the new session.
- **One target per Consumer**: one connection covers every subscription of its Consumer, including subscriptions added later. Use a separate Consumer for each target. Multiple receivers that claim from the same Consumer compete for deliveries; they are not a broadcast group. A session has at most one current binding.
- **Existing sessions**: sessions created before connections existed show as unpaired (待绑定 / Not paired) and keep their previous Consumer, subscriptions and Vault data. Event Center does not reissue links or rotate keys automatically. Issue a new link for that existing Consumer and pair the session to migrate it. Old management keys and old environment variables do not start session consumption.
- **Legacy Provider boundary**: the independent Provider compatibility path keeps using the plugin's existing global Event Center URL and management key with the legacy management and delivery API and its own `plugin:<thing>:<plugin>` queue. It does not read session bindings or receiver tokens, does not authorize sessions, does not create session queues and is not a fallback when session pairing fails. Existing management API keys and the legacy queue API remain compatible for API clients and Providers; they are not a session credential.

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

## API keys and legacy delivery queues

Sessions do not use these keys or the `/api/v1/deliveries/*` endpoints; pair them with connection links as described in [Consumer connections and session delivery](#consumer-connections-and-session-delivery). This section describes the scope-only management and delivery API that remains available for API clients and the independent Provider compatibility path.

Create keys in **API Keys** or with `POST /api/v1/keys`. Supply a name and a nonempty list of scopes. Save the returned secret immediately. The server only shows it once.

A key with `deliveries:consume` can access **any active consumer**. The consumer ID selects a queue. It is not an access restriction. Share a key only within one trust boundary. Deleting a consumer does not revoke any keys. Revoke a key before deleting its record. `DELETE /api/v1/keys/{id}` revokes it, and `DELETE /api/v1/keys/{id}/permanent` removes a revoked key.

- Send `consumer_id` in the query for `GET /api/v1/deliveries/stream`.
- Send `consumer_id` in the JSON body for `POST /api/v1/deliveries/claim`.
- For `POST /api/v1/deliveries/{id}/ack` and `/nack`, send the same `consumer_id` and the `lease_token` from the claim.

**Breaking change:** [Review the upgrade steps](docs/operations/deployment.md#upgrade-to-scope-only-api-keys) before starting the new server. Old keys do not gain global consumption rights.

## Pi Roam adapter

The public server contract for other plugins is the [Pi Roam provider package](packages/pi-roam-provider/README.md), published from this repository to GitHub Packages as `@pzyyll/event-center-pi-roam-provider`.

The native plugin in `adapters/pi-roam` installs into a Pi Roam plugins folder. Its server facet pairs each session with its own Event Center connection: the editor pastes a one-time connection link in the session's Routines panel or calls the platform `event_connection` tool (`status`, `connect`, `disconnect`). The plugin exchanges the link at `POST /api/v1/receiver/pair`, stores the long-lived receiver token in Pi Vault under a Vault reference owned by that session, and delivers through the restricted receiver API only. It claims deliveries, places each claimed event in the target session's main conversation as an untrusted plugin input (`author.kind = plugin`, `requestId = delivery_id`, falling back to `event.id` only when an older or malformed claim omits `delivery_id`) and ACKs only after Pi Roam accepts it. When the claim snapshot carries non-empty subscription instructions, the same plugin input includes that snapshot with its subscription id and revision, separated from the untrusted event content (including `subject`); it is not a system prompt and grants no permissions. Session settings show the session's copyable Consumer ID so MCP calls can name that target explicitly. A revoked or unpaired session stops receiving; rebinding needs a new link for the same Consumer.

Upgrade note: a delivery submitted by an older plugin that deduplicated by `event.id` but was not acknowledged before the upgrade can be placed a second time once. Drain old leases before releasing the new plugin (wait for existing leases to be acknowledged or expire).

The plugin does not register general Event Center management tools. It adds only the platform-specific `event_connection` tool (`status`, `connect`, `disconnect`) for the calling session; it accepts no other session id and never returns the link or receiver token. Connect the Harness to `/mcp` and load the [Event Center skill](skills/event-center/SKILL.md) to discover and manage sources, consumers, subscriptions, connections, previews, delivery diagnosis and replay. The global settings page no longer stores a session management key; existing Provider configuration and upgrade data stay server-side for the independent Provider compatibility path and do not start session delivery. See the [adapter guide](adapters/pi-roam/README.md) for setup, upgrade and transport details.

## Deployment check

`docker compose -f deploy/compose.yaml up -d --wait` starts PostgreSQL 18 and Event Center. Data persists across container restarts in the named PostgreSQL volume; `scripts/verify-persistence.mjs` runs the create/verify phases used in the restart check.

Migration 00003 quarantines legacy unscoped idempotency cache rows (metadata + SHA-256 digest) without deleting other data; see `docs/operations/security-upgrade.md` for old-record and rollback rules.
