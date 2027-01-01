# Event Center

Native Pi Roam adapter for Event Center. The plugin delivers external events to Pi Roam sessions, binds each session or consuming server plugin to its own Event Center consumer, shows a session Routines panel with a copyable Consumer ID, and exposes the server-only provider API. Agents manage Event Center sources, consumers and subscriptions through the Event Center `/mcp` tools described by the single [Event Center skill](../../skills/event-center/SKILL.md); the plugin registers no generic management tools, serves no worker broker and performs no GitHub requests.

## What the plugin does

- **Session delivery**: each Pi session is bound to one Event Center consumer named `pi-roam-<session>`. The plugin streams `delivery.available` hints over HTTPS SSE (`GET /api/v1/deliveries/stream?consumer_id=<id>`), claims deliveries with that consumer id, places each event into the session's main conversation as untrusted plugin input, and ACKs or NACKs it. Delivery clients reuse the single global Event Center API key; no per-consumer key is created.
- **Provider API**: server plugins with their own queue use `EventCenterProvider` and `EventCenterAvailability` (see [below](#consume-events-from-another-server-plugin-provider-api)). Their mappings share the same storage but never feed a session.
- **Session Routines panel**: shows the session's copyable Consumer ID, its subscriptions, local transport health, recent deliveries and technical IDs. Readers can inspect; editors can pause, resume or remove one owned subscription. It never pauses or deletes a shared source.
- **No management tools or GitHub operations**: the plugin no longer registers the `event__center__tools__*` worker tools, no longer serves the worker-only `EventCenterAdmin` broker, and never calls GitHub APIs or `gh`. Management, preview, delivery diagnosis and replay go through `/mcp`. GitHub webhook setup and repairs belong to the skill's GitHub section.

## One-time connection setup

Open **Settings → Things → Event Center** as the Pi owner and set:

- **Event Center URL**: the HTTPS origin, for example `https://events.llmtech.de` (loopback `http://` is accepted for local tests).
- **Event Center token**: one Event Center API key with the scopes you want agents to use, plus delivery consumption. Give it `sources:read`, `sources:write`, `consumers:read`, `consumers:write`, `subscriptions:read`, `subscriptions:write`, `events:read`, and `deliveries:consume`. The default `event-center admin create-key` key carries all scopes. The plugin creates each session's or plugin's consumer by name and stores only its id; it never calls `/api/v1/keys` or a per-consumer key endpoint.

That is the only Event Center configuration. Save the URL before adding the token. The token remains in Pi Vault across restarts and is never shown again.

The plugin offers **no GitHub token entry**. An older installation may still hold a legacy GitHub token in the `github` Vault slot: it is preserved untouched across upgrades and restarts, can still be read as a boolean or removed through the settings API for cleanup, but the slimmed plugin never reads it for GitHub requests. Agents configure GitHub webhooks themselves following the skill.

Event Center API keys are scope-only: any key with `deliveries:consume` can claim for any active consumer. Protect the global token as a delivery credential as well as a management credential.

### Credential rotation and URL changes

- Replacing or removing the **Event Center token** keeps the cached session and plugin consumer mappings. Running delivery loops and availability streams switch to the new key and keep the same consumer ids. Old per-consumer Vault secrets left by older versions are deleted on that explicit settings change; they are never read or used for delivery.
- Changing the **Event Center URL** requires removing the Event Center token first. Saving a different URL clears the cached consumer mappings and remaining old per-consumer secrets, so a consumer id or credential from one server is never sent to another.
- Restarting Pi Roam keeps the stored consumer ids and reuses the current global API key. Providers and sessions do not create new consumers or keys on restart.

### Connect agents through Event Center MCP

Configure the Event Center `/mcp` Streamable HTTP endpoint as an MCP server in your Harness with a placeholder URL such as `https://events.example/mcp` and a Bearer Event Center API key in the `Authorization` header. The tools cover the resource management surface; the exact names and arguments, safety rules and pagination are documented in [skills/event-center/SKILL.md](../../skills/event-center/SKILL.md). In Pi Roam, MCP tools appear under the `mcp__<alias>__<tool>` code-mode namespace once the MCP server is connected; the Event Center plugin contributes no namespace of its own.

- An MCP connection only manages resources. It does not receive deliveries and never wakes an agent; delivery still requires the plugin or another consumer client bound to that Consumer ID.
- Never use an MCP connection or session identifier as a Consumer ID. Pass the `consumer_id` shown in the session's Routines panel (or the one provisioned for a provider plugin).
- `/mcp` never returns webhook secrets, API keys, lease tokens or raw event bodies. Delivery claim, ACK, NACK, key management and secret rotation are not MCP tools.

### Legacy environment configuration

Before the first global save, the legacy environment variables `EVENT_CENTER_URL`, `EVENT_CENTER_ADMIN_KEY`, `EVENT_CENTER_CONSUMER_KEY`, `EVENT_CENTER_CONSUMER_ID`, `EVENT_CENTER_SESSION`, `EVENT_CENTER_TRANSPORT=long-poll`, `EVENT_CENTER_WAIT_SECONDS` and `EVENT_CENTER_LIMIT` remain available for tests and development. A saved global configuration takes precedence over them; the environment-only `EVENT_CENTER_GITHUB_API_URL`/`EVENT_CENTER_GITHUB_TOKEN` variables are no longer used for active GitHub calls.

## Session consumer binding and Consumer ID

Each session's Event Center consumer is created automatically and stored persistently, keyed by session. The binding is visible and copyable in the session's **Routines** panel:

- An **editor** opening the session's Routines panel binds the session's consumer once if it is not bound yet (name `pi-roam-<session>`) and then shows its **Consumer ID** with a **Copy Consumer ID** button. This works even before the session has any subscription, so the user can give the copyable ID to an MCP-driven agent.
- A **viewer** never triggers provisioning or any Event Center write: reading the panel returns the bound ID when one exists and otherwise stays unconfigured without creating a consumer.
- The panel shows only the Consumer ID and non-secret delivery state; the management API key never enters the session, the panel, the transcript or an agent tool result.
- The binding survives plugin restarts and key rotation and is reused by the delivery loop and the Provider API. The directory view (`All session subscriptions`) stays read-only and never provisions consumers.

Run the Event Center MCP `manage_subscription` action `create` with `{ "consumer_id": "<Consumer ID>", "source_id": "...", "filter": ... }` to subscribe the session. Do not create a second consumer for a session that already shows an ID; if a session has none, ask an editor to open its Routines panel.

## Session Routines panel

Open **Routines** from the session's **+** menu. Each card shows one subscription for the current session.

- A configured session always shows its copyable Consumer ID and, when it has subscriptions, its SSE transport state. Connection diagnostics are local: source status, subscription enabled state, consumer status, stream state, recent deliveries, attempts and safe error codes.
- For a GitHub webhook subscription the diagnostics show **Not checked** with a pointer to the Event Center skill. Pi Roam does not read GitHub hook state, does not run `gh` and never infers that a hook is healthy or missing. Verify or configure hooks with the skill's GitHub section. Older pages calling the legacy `check` remote method still receive `unknown` without any GitHub request.
- A delivery acknowledgment means that Pi Roam accepted the input into the session (or queued it as a follow-up while the agent was busy). It does not mean the agent finished the task.
- Readers can inspect routines. Editors can pause, resume or remove a subscription. Removing a subscription also deletes its delivery records. None of these actions changes the shared source, its GitHub webhook or subscriptions in other sessions.
- **All session subscriptions** opens a read-only directory from the current Routines pane, including when the current session has no subscriptions. It lists only sessions the caller may read that have a stored consumer and at least one Event Center subscription, with enabled and paused counts. It reads on demand and never provisions consumers or opens streams.

## Delivery behavior

- **SSE hints**: the server plugin streams `delivery.available` over SSE for each bound session consumer and immediately claims with `wait_seconds=0` when a hint arrives. The transport reports connecting, connected, reconnecting and disconnected states; after a stream EOF it reconnects automatically and keeps processing hints. Sending a hint is only a wake-up; nothing is delivered without a claim.
- **Legacy long-poll**: explicit `EVENT_CENTER_TRANSPORT=long-poll` remains available only for compatibility tests and pre-provisioned environment delivery.
- **ACK after intake**: an event is ACKed only after the session's `SessionControl.send` accepts the input. When the agent is busy the input is queued as `followUp` for after the current run, and the delivery is ACKed on acceptance without waiting for the agent to finish the task. A lost ACK is retried; an accepted input is never NACKed.
- **Refusal and stopped sessions**: if the host refuses intake (for example the session is archived or stopped), the delivery goes through the NACK/retry path with the safe error code `session_refused` and no raw host error. A stopped session receives no injected message; later deliveries for it are likewise refused and never ACKed.
- **Stable dedup**: each input uses `requestId = event.id`. Redelivery of the same stable event id with a new delivery id and lease token is ACKed but places the input only once.
- **Credentials**: every claim, ACK, NACK and SSE stream call uses the global key with the consumer id. No per-consumer key is created.

## Migration from plugin-registered tools

The previous plugin registered 17 `event__center__tools__*` worker tools through a broker. Those tools, their native gating and the broker are retired. Use the Event Center MCP tools and the skill instead:

| Previous plugin tool | Replacement |
| --- | --- |
| `list_sources`, `create_webhook`, `manage_subscription`, `unsubscribe`, `get_subscription`, `preview_subscription`, `list_deliveries`, `get_event`, `replay_event` | Same tool names through `/mcp` with structured arguments. Lists return `{ items, next_cursor? }` with `limit` and `cursor`; pass `consumer_id` explicitly when creating a session subscription. |
| `list_subscriptions`, `history` | `list_subscriptions`, `list_events` through `/mcp`. |
| `pause`, `resume` | `pause_source`, `resume_source` (shared source effects). Pause one subscription with `manage_subscription` actions `pause`/`resume` and `subscription_id`. |
| `watch_github_repository`, `watch_github_releases` | Create or reuse an inbound source through `list_sources`/`get_source`/`create_webhook` (or Web Admin/REST for a release watcher), configure the sender or GitHub webhook per the skill's GitHub section, then subscribe the session with `manage_subscription` action `create` using its Consumer ID. The plugin no longer registers GitHub hooks or polls GitHub. |
| `check_github_hook`, `add_github_hook_events` | The skill's GitHub section: inspect hooks read-only (GitHub MCP or `gh api`), report indeterminate cases, and add only missing categories with explicit user approval. No plugin tool performs these calls. |
| `subscribe`, `set_subscription_conditions`, `set_subscription_rules` (already retired earlier) | `manage_subscription` with `action: "create"` or `"update"`. |

### Upgrade compatibility

- An older installation's **tool switches** thing (`event.center.tools`) and its stored disabled choices stay valid: `EVENT_CENTER_SWITCHES`, `EventCenterToolsKind`, the switches thing value and the native switches page remain for upgrade compatibility. Because the plugin registers no tools, these switches no longer gate anything; they are not reset or deleted.
- The stored **connection** row and legacy `github` credential stay readable; the **session-consumers** bindings, provider mappings and legacy cleanup behavior are unchanged.
- Old per-consumer Vault secrets and the old configuration schema are not migrated destructively; they are cleaned up only on the explicit settings actions described above.
- The old worker tool declarations, subscription/hook/delivery handler modules and the GitHub registrar remain in the source tree only as a **non-registered compatibility layer** for direct imports and unit tests; the runtime server and worker facets no longer import or execute them, and the worker facet is an empty facet.

## SDK and provider compatibility

SDK and provider method names remain supported after the session tool migration. Code calling the SDK directly (`tools.events_subscribe`, `tools.events_ensure_subscription`, `previewSubscription`, `getEvent`, `listDeliveries`, `replayEvent`) or using the provider contract keeps its methods and API behavior, including administrator access checks and idempotency for event replay. The adapter no longer exposes those SDK methods as Pi Roam agent tools; agents use `/mcp` and the skill.

## Consume events from another server plugin (provider API)

External plugins import `EventCenterProvider` (and, once released, `EventCenterAvailability`) from the server-only contract package `@pzyyll/event-center-pi-roam-provider/contract.server`. It is published to GitHub Packages; see the [package README](../../packages/pi-roam-provider/README.md) for registry authentication and installation. The adapter's `@event-center/pi-roam/contract.server` export is a private compatibility re-export for code inside this repository. Run imports on the server facet only. The running `event.center` plugin is optional; do not add it to `requires` if the consuming plugin can operate without it.

The provider API serves trusted server facets with a plugin-owned queue. It does not expose session tools, preview, delivery listing, hook repair or event replay, and session tools cannot act on a plugin queue. Provider methods keep their existing names and behavior; `subscribe` still returns an error when a filter differs instead of returning `pending_repair`.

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
- On missing settings or transport errors, keep other inputs working and retry with backoff. The provider uses the global token and Vault, selecting its queue by consumer id. It does not return API keys.

**Trust boundary:** Pi local objects run as the host. The plugin name selects a queue; it does not authenticate a server plugin. Only trusted server code may use this contract. Do not forward arbitrary plugin names, source IDs, or lease tokens from pages, workers, or agents. Enforce access to sources in the consuming plugin. Keep lease tokens out of logs or UI state.
