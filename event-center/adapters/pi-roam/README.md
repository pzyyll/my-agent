# Event Center

Native Pi Roam adapter for Event Center. The plugin pairs each Pi Roam session with its own Event Center Consumer through a one-time connection link, stores that session's long-lived receiver token in Pi Vault, and delivers external events through the restricted Receiver API. It shows a session Routines panel with connection status, a copyable Consumer ID, subscriptions and local diagnostics, exposes the platform `event_connection` tool for the calling session only, and keeps the server-only provider API on its independent compatibility path. Agents manage Event Center sources, consumers, subscriptions, connection links and replays through the Event Center `/mcp` tools described by the single [Event Center skill](../../skills/event-center/SKILL.md); the plugin registers no general management tools, serves no worker broker for them and performs no GitHub requests.

## What the plugin does

- **Session pairing and delivery**: an editor pairs a session with a one-time link (`<Event Center origin>/connect#<code>`) issued by an Event Center administrator. The plugin exchanges the code at `POST /api/v1/receiver/pair` for `{connection_id, consumer_id, token}` and stores the token in Pi Vault under a Vault reference owned by that session. The session binding row keeps only that reference plus `connection_id`, `consumer_id`, base URL, Consumer name, pairing time and status; it never stores the link or an API key. Delivery uses only the Receiver API with that session's token: SSE hints from `GET /api/v1/receiver/stream`, claims from `POST /api/v1/receiver/claim`, and `POST /api/v1/receiver/deliveries/{id}/ack` or `/nack`. No `consumer_id` parameter is sent; the server derives the Consumer from the receiver token. Each event enters the target session's main conversation as untrusted plugin input (`author.kind = plugin`, `requestId = event.id`).
- **Platform connection tool**: the worker exposes the platform-specific `event__center__tools__event_connection` tool. It accepts `{action: "status" | "connect" | "disconnect", connection_url?}`, rejects unknown fields and accepts no other session id: the server derives the session from the calling worker. `connect` requires `connection_url`; the other actions reject it. It returns only `{state: "unpaired" | "active" | "revoked", consumerId?, connectionId?, pairedAt?, name?, legacyConsumerId?}` and never the link or receiver token. The host switch `event_connection` turns this tool off; the other legacy switches stay visible but gate no tool.
- **Session Routines panel**: shows the session's connection state, a masked one-time link input and **Pair this session**, its copyable Consumer ID, its subscriptions, local transport health, recent deliveries and technical IDs. Editors can pair, disconnect, pause, resume or remove one owned subscription. Viewers can inspect but cannot pair, disconnect or change a subscription. It never pauses or deletes a shared source and never shows the link or receiver token.
- **Independent Provider compatibility path**: server plugins with their own queue keep using `EventCenterProvider` and `EventCenterAvailability`. That path keeps its existing global Event Center URL and management credential and its own `plugin:<thing>:<plugin>` queue through the legacy management and delivery API. It never reads session bindings or receiver tokens, never feeds a session, never authorizes a session and is not a fallback for session pairing or delivery.
- **No general management tools or GitHub operations**: the plugin does not register `event__center__tools__*` business tools or the old `EventCenterAdmin` broker, and it never calls GitHub APIs or `gh`. Source, consumer, subscription, connection-link, preview, diagnosis and replay operations go through `/mcp`; GitHub webhook setup and repairs belong to the skill's GitHub section.

## Pair, rebind and disconnect a session

1. An administrator issues a connection link for the target Consumer in Web Admin (**Consumers → 管理连接 → 签发连接**) or with the MCP tool `manage_consumer_connection` action `create` using a full-administrator key. The link is `<Event Center origin>/connect#<code>`, works once, and expires after 10 minutes. Only HTTPS origins are accepted; `http://` is accepted only for loopback (`localhost`, `127.0.0.1`, `[::1]`). The link parser rejects credentials, query strings, wrong paths and redirects, and authenticated receiver requests are never forwarded to another origin.
2. The link is a secret. Hand it directly to the target session's editor, who pastes it into the Routines panel input (or calls `event_connection` action `connect` in that session). Never paste it into a transcript, log, issue, query parameter or other persistent storage. The panel input is masked and cleared; the link is not persisted or echoed.
3. Pairing succeeds only when the receiver token works for an active connection (`GET /api/v1/receiver` returns the same `connection_id`, `consumer_id` and status `active`). A failed pairing (invalid or reused link, failed receiver probe, or a duplicate local binding for the same origin and Consumer) leaves the current binding, Vault reference and running loop intact. On success the plugin stops the session's old delivery loop, saves the new binding row and Vault reference, then removes the old Vault reference. Old events cannot enter the new session after the switch.
4. After pairing, the Routines panel shows **Paired**, the Consumer ID and the Consumer name. Copy the Consumer ID to address this session in MCP calls; do not treat an MCP connection or session id as a Consumer ID.
5. **Disconnect** (editor only, with confirmation) stops the session's delivery loop and removes only the local binding row and its Vault reference. It does not call the Event Center management API and does not delete the Consumer, subscriptions, events or deliveries in Event Center. The server-side connection stays as it was until an administrator revokes it. Receiving again requires a new link for the same Consumer.
6. **Rebind** stops the old loop before switching and pairs with a new link. The existing Consumer keeps its subscriptions and queued deliveries. Do not create a second Consumer for the same session; a Consumer queue is not a broadcast group, so two receivers on one Consumer compete for deliveries. The plugin keeps at most one active local binding per Event Center origin and Consumer: pairing a second session with the same Consumer is refused and leaves the existing binding unchanged.

Connection states shown in the panel:

- **Not paired** (`unpaired`): no binding row exists. An older session may show a **Previous Consumer ID** from the legacy `session-consumers` mapping; it is display only and never used for authorization or delivery.
- **Paired** (`active`): a binding row exists and the receiver token is read from Pi Vault when needed. Restarting Pi Roam reuses the stored binding and Vault reference without pairing again, creating a Consumer or rotating a key.
- **Revoked** (`revoked`): the receiver API returned 401 or 403 for this connection (for example an administrator revoked it or the Consumer was disabled). The plugin marks the binding revoked, stops the loop and does not retry the old credential. The session receives nothing until its editor pairs it again with a new link. The binding row stays until the editor disconnects or rebinds.

Security and failure rules:

- The receiver token never enters the binding row, page state, model input, tool results, logs or errors. The binding row stores only the Vault reference. The session worker never holds the token; each tool call asks the server facet, which derives the session from the worker principal.
- The server rechecks the connection and Consumer status on every receiver request, each claim round and each long-poll round. After revocation an open SSE stream closes within one heartbeat and new claims are refused. Revocation does not recall messages already accepted and does not delete subscriptions or deliveries.
- A network error or 5xx during SSE or claim reconnects with backoff while the binding stays active. A 401 or 403 marks the binding revoked and stops retrying. The pairing response determines the session's Consumer and connection; the plugin does not trust a caller-supplied Consumer id.
- Viewers can read the Routines panel and the session directory. Only an editor of the session can pair, disconnect, or change a subscription (pause, resume, remove).

### Legacy sessions and upgrade behavior

- Existing `session-consumers` rows stay untouched for upgrades. A session that was bound by an older plugin version shows **Not paired** with its **Previous Consumer ID**, and its Event Center Consumer, subscriptions and delivery history stay in Event Center. The plugin does not issue a link or rotate a key automatically. To migrate, an administrator issues a connection link for that existing Consumer and the session pairs once; subscriptions and queued deliveries remain on that Consumer.
- Old per-consumer Vault secrets are never read or used for delivery. When an explicit owner-side global settings change removes or changes the legacy management token, old session-consumer secrets are deleted and the legacy mapping rows are cleaned up on a server URL change.
- The global management key and old environment variables never start session consumption or provision session Consumers. A new session starts with no binding and receives nothing until it pairs.
- Legacy environment variables (`EVENT_CENTER_URL`, `EVENT_CENTER_ADMIN_KEY`, `EVENT_CENTER_CONSUMER_KEY`, `EVENT_CENTER_CONSUMER_ID`, `EVENT_CENTER_SESSION`, `EVENT_CENTER_TRANSPORT`, `EVENT_CENTER_WAIT_SECONDS`, `EVENT_CENTER_LIMIT`) no longer pair, bind, authorize or start session delivery. The Provider compatibility path reads only `EVENT_CENTER_URL` and `EVENT_CENTER_ADMIN_KEY` as a fallback when no saved global configuration exists. `EVENT_CENTER_GITHUB_API_URL` and `EVENT_CENTER_GITHUB_TOKEN` are not used for active GitHub calls.

## Settings page

Open **Settings → Things → Event Center** as the Pi owner. The page is read-only guidance: each session pairs separately from its Routines panel with a one-time link, and agents manage Event Center through `/mcp` with credentials held by the operator. The page no longer asks for or stores an Event Center session token.

The server-side `EventCenterSettings` remote and the global `connection` row stay available for the independent Provider compatibility path and upgrades. Existing Provider configuration remains untouched and is never used to start session delivery. The legacy Event Center tool switches remain for upgrade compatibility: stored disabled choices are not reset or deleted, but only `event_connection` gates the platform tool.

The plugin offers **no GitHub token entry**. An older installation may still hold a legacy GitHub token in the `github` Vault slot: it is preserved untouched across upgrades and restarts, can still be read as a boolean or removed through the settings API for cleanup, but the plugin never reads it for GitHub requests. Agents configure GitHub webhooks themselves following the skill.

## Session Routines panel

Open **Routines** from the session's **+** menu. A paired session's panel lists one row per subscription on the session's Consumer first, then the **Event Center connection** section. Event stream problems show above the subscriptions. An unpaired or revoked session shows the pairing form first.

- **Connection section**: shows connection status, the action to pair this session when unpaired or revoked, and the **Connection link** input (masked, one-time) with **Pair this session**. After pairing it shows the copyable **Consumer ID**, the Consumer name and pairing time, and a **Disconnect** action with confirmation. For an older unpaired session it also shows the **Previous Consumer ID** note explaining that the session keeps its older Consumer and subscriptions but receives nothing until paired again. The link is never persisted, logged, returned by a remote method or shown again.
- **Subscriptions**: a paired session shows each subscription with its filter summary, enabled state, source status, consumer status, local stream state and recent delivery attempts with safe error codes. A viewer sees the same data read-only. Editors can pause, resume or remove one owned subscription. Removing a subscription deletes its delivery records on Event Center; it does not change the shared source, its GitHub webhook or subscriptions in other sessions.
- **GitHub diagnostics**: for a GitHub webhook subscription the diagnostics show **Not checked** with a pointer to the Event Center skill. Pi Roam does not read GitHub hook state, does not run `gh` and never infers that a hook is healthy or missing. Verify or configure hooks with the skill's GitHub section. Older pages calling the legacy `check` remote method receive `unknown` without any GitHub request.
- **Acknowledgement meaning**: a delivery acknowledgment means Pi Roam accepted the input into the session (or queued it as a follow-up while the agent was busy). It does not mean the agent finished the task.
- **All sessions**: opens a read-only directory of sessions the caller may read that have an active paired connection and at least one Event Center subscription, including when the current session has none. It reads on demand and never pairs, provisions or opens streams.
- **Local-only operations**: the panel reads and manages only this session's connection and its Consumer's subscriptions through the receiver API. It never calls management APIs, never reads another Consumer's data and never reveals a token or the pairing link.

## Delivery behavior

- **SSE hints**: the server facet opens `GET /api/v1/receiver/stream` with the session's receiver token and immediately claims with `wait_seconds=0` when `delivery.available` arrives. The transport reports connecting, connected, reconnecting and disconnected states; after a stream EOF it reconnects automatically. A hint is only a wake-up; nothing is delivered without a claim.
- **Claim and validation**: `POST /api/v1/receiver/claim` uses the receiver token only. The server rechecks the connection and Consumer on every request and each long-poll round. A 401 or 403 means the connection was revoked or the Consumer disabled: the loop stops, the binding is marked revoked and the old credential is not retried. A 5xx or transport failure reconnects while the binding stays active.
- **ACK after intake**: an event is ACKed only after the session's `SessionControl.send` accepts the input. When the agent is busy the input is queued as `followUp` for after the current run, and the delivery is ACKed on acceptance without waiting for the agent to finish the task. A lost ACK is retried; an accepted input is never NACKed.
- **Refusal and stopped sessions**: if the host refuses intake (for example the session is archived or stopped), the delivery goes through NACK with the safe error code `session_refused` and no raw host error. A stopped session receives no injected message; later deliveries for it are likewise refused and never ACKed. A stopped runner must not accept an event, so an unacknowledged delivery returns by lease expiry or retry.
- **Stable dedup**: each input uses `requestId = event.id`. Redelivery of the same stable event id with a new delivery id and lease token is ACKed but places the input only once.
- **Switch and restart**: pairing or disconnecting stops the session's old runner before the binding changes, so events from the old binding do not enter the new session. Restarting Pi Roam resumes bindings from Pi Vault without pairing again or creating a new Consumer.

## Consume events from another server plugin (provider API)

External plugins import `EventCenterProvider` (and `EventCenterAvailability`) from the server-only contract package `@pzyyll/event-center-pi-roam-provider/contract.server`. It is published to GitHub Packages; see the [package README](../../packages/pi-roam-provider/README.md) for registry authentication and installation. The adapter's `@event-center/pi-roam/contract.server` export is a private compatibility re-export for code inside this repository. Run imports on the server facet only. The running `event.center` plugin is optional; do not add it to `requires` if the consuming plugin can operate without it.

The Provider API is an independent compatibility path for trusted server facets with a plugin-owned queue:

- It uses the plugin's existing global Event Center URL and management credential (saved global `connection` settings or the legacy environment fallback). It does not read session bindings or receiver tokens. It uses legacy management and delivery API calls for its own `plugin:<thing>:<plugin>` queue.
- It does not expose session tools, preview, delivery listing, hook repair or event replay, and session tools cannot act on a plugin queue.
- It does not authorize sessions, does not pass its credential to a session or agent, does not create session Consumers and is not a fallback when a session pairing fails or its connection is revoked.
- Provider methods keep their existing names and behavior; `subscribe` still returns an error when a filter differs instead of returning `pending_repair`.

Use `EventCenterAvailability` (`waitForChange({ after }) -> { revision }`) alongside `EventCenterProvider` to wait on the plugin's shared SSE reader without issuing idle claims, then drain with `claim({ limit, waitSeconds: 0 })`. Pass an empty `after: ""` on the first call, then pass the previous `revision` on subsequent calls. Revisions contain an opaque instance epoch and monotonic counter; stale revisions and reconnect epoch changes return immediately. Cancel `ctx` on shutdown and release references when done so unused SSE readers close.

Use the server call context `ctx` and your own fixed plugin name. Set a discovery timeout so that a missing provider cannot block startup. Run ingestion separately from interactive requests.

```ts
import { EventCenterProvider } from "@pzyyll/event-center-pi-roam-provider/contract.server";

const provider = await ctx.get(EventCenterProvider, { plugin: myPlugin.name }, { readyTimeout: 500 })
  .catch(() => undefined);
if (!provider) return; // Keep other inputs available. Retry discovery later.
try {
  // Run this on setup or recovery for each existing source, not on every poll.
  await provider.subscribe({ sourceId, filter: { types: ["github.issue.opened"] } }, ctx);
  const { items } = await provider.claim({ limit: 1, waitSeconds: 20 }, ctx);
  for (const { deliveryId, leaseToken, event } of items) {
    const lease = { deliveryId, leaseToken };
    try {
      await inbox.commitOnce(event.id, event); // Persist the event and deduplication key atomically.
    } catch {
      await provider.nack({ ...lease, error: "inbox_write_failed" }, ctx);
      continue;
    }
    await provider.ack(lease, ctx);
  }
} finally {
  provider.release();
}
```

- `ensureConsumer({})` returns the consumer ID. Other methods provision it automatically. The queue belongs to one Pi settings instance and one plugin name. It does not feed a session. Use one poller per queue and route by `event.source_id`.
- `subscribe` returns `subscriptionId`. Repeating an equivalent filter reuses the subscription. A disabled subscription or a different set of `types`, `exclude_actors`, `conditions` or `rules` causes an error. This API does not change sources or existing filters and does not use the session `manage_subscription` tool behavior. `conditions` are summary attribute conditions applied to the whole subscription: each is `{ field, operator: "in", values }` with string, boolean or safe-integer values, and all must match. `rules` is an array of 1-64 `{ type, conditions? }` event rules: rules are ORed, conditions within a rule are ANDed, multiple rules may use the same type with different conditions, `exclude_actors` is global, and `rules` cannot be combined with top-level `types` or `conditions` even when either is `[]`. Writing `rules` requires `/healthz` to report `subscription_rules: true` and `subscription_rule_format: "single_type_v1"`; older servers are refused before a subscription write.
- `claim` accepts `limit` (1–100, default 10) and `waitSeconds` (0–60, default 20). Cancel the call context on shutdown. Each item includes `leaseExpiresAt`. Treat the payload as untrusted data.
- Delivery is at least once. ACK only after durable storage, including for duplicates. If ACK fails, retry within the lease or let the event return. Never NACK a committed write. NACK returns `retry` or `dead_letter`. Use a short non-sensitive error code.
- On missing settings or transport errors, keep other inputs working and retry with backoff. The Provider uses the global management credential from its own settings, selecting its queue by consumer id. It does not return API keys or session receiver tokens.

**Trust boundary:** Pi local objects run as the host. The plugin name selects a queue; it does not authenticate a server plugin. Only trusted server code may use this contract. Do not forward arbitrary plugin names, source IDs, lease tokens or session receiver tokens from pages, workers, or agents. Enforce access to sources in the consuming plugin. Keep lease tokens out of logs or UI state. A Provider queue is separate from every session binding; never reuse a session Consumer for a Provider.

## Migration from plugin-registered tools

The previous plugin registered 17 `event__center__tools__*` worker tools through a broker. Those tools, their native gating and the broker are retired; only the platform `event_connection` tool remains. Use the Event Center MCP tools and the skill instead:

| Previous plugin tool | Replacement |
| --- | --- |
| `list_sources`, `create_webhook`, `manage_subscription`, `unsubscribe`, `get_subscription`, `preview_subscription`, `list_deliveries`, `get_event`, `replay_event` | Same tool names through `/mcp` with structured arguments. Lists return `{ items, next_cursor? }` with `limit` and `cursor`; pass `consumer_id` explicitly when creating a session subscription. |
| `list_subscriptions`, `history` | `list_subscriptions`, `list_events` through `/mcp`. |
| `pause`, `resume` | `pause_source`, `resume_source` (shared source effects). Pause one subscription with `manage_subscription` actions `pause`/`resume` and `subscription_id`. |
| `watch_github_repository`, `watch_github_releases` | Create or reuse an inbound source through `list_sources`/`get_source`/`create_webhook` (or Web Admin/REST for a release watcher), configure the sender or GitHub webhook per the skill's GitHub section, then subscribe the session with `manage_subscription` action `create` using its Consumer ID. The plugin no longer registers GitHub hooks or polls GitHub. |
| `check_github_hook`, `add_github_hook_events` | The skill's GitHub section: inspect hooks read-only (GitHub MCP or `gh api`), report indeterminate cases, and add only missing categories with explicit user approval. No plugin tool performs these calls. |
| `subscribe`, `set_subscription_conditions`, `set_subscription_rules` (already retired earlier) | `manage_subscription` with `action: "create"` or `"update"`. |
| Session management key and old per-consumer keys (configuration) | Pair the session with a one-time connection link issued by an administrator (`manage_consumer_connection` action `create` in MCP or Web Admin) using the Routines panel or the `event_connection` tool. No session holds a management key. |

### Upgrade compatibility

- An older installation's **tool switches** thing (`event.center.tools`) and its stored disabled choices stay valid: `EVENT_CENTER_SWITCHES`, `EventCenterToolsKind`, the switches thing value and the native switches page remain for upgrade compatibility. Only `event_connection` gates the platform tool; retired switches gate nothing and are not reset or deleted.
- The stored **connection** row and legacy `github` credential stay readable for the Provider compatibility path and upgrades; old `session-consumers` bindings stay as display-only **Previous Consumer ID**, and old per-consumer Vault secrets are never read or used for delivery. The settings page no longer asks for an Event Center token.
- Old per-consumer Vault secrets and the old configuration schema are not migrated destructively; they are cleaned up only on the explicit owner-side settings actions described above.
- The old worker tool declarations, subscription/hook/delivery handler modules and the GitHub registrar remain in the source tree only as a **non-registered compatibility layer** for direct imports and unit tests; the runtime server and worker facets no longer import or execute them, and the worker facet registers only `event_connection`.

## SDK and provider compatibility

SDK and provider method names remain supported after the session tool migration. Code calling the SDK directly (`tools.events_subscribe`, `tools.events_ensure_subscription`, `previewSubscription`, `getEvent`, `listDeliveries`, `replayEvent`) or using the provider contract keeps its methods and API behavior, including administrator access checks and idempotency for event replay. The adapter no longer exposes those SDK methods as Pi Roam agent tools; agents use `/mcp` and the skill. Session delivery uses the SDK receiver client (`pairReceiverFromLink`, `ReceiverClient`) with a per-session receiver token; the SDK never stores that token in URLs, logs or errors and refuses links with credentials, query strings, wrong paths, insecure origins or redirects.
