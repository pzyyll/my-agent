# Event Center

Native Pi Roam adapter for Event Center. Each session and each consuming server plugin owns an automatically provisioned Event Center consumer. The plugin stores only the consumer id and reuses the single global Event Center API key for management and delivery: it creates no per-consumer keys. Ask any session in natural language to monitor a repository: the model calls the Event Center tools, the server creates or reuses the session's consumer, registers the GitHub webhook, subscribes the consumer, and streams `delivery.available` hints over HTTPS SSE (`GET /api/v1/deliveries/stream?consumer_id=<id>`) to trigger immediate claims back into that same session as untrusted plugin input. Claim, ACK and NACK JSON include the same `consumer_id`. Legacy `EVENT_CENTER_TRANSPORT=long-poll` remains available only for explicit compatibility mode. Credentials are read on the server and never reach the model or worker.

## One-time connection setup

Open **Settings → Things → Event Center** as the Pi owner and set:

- **Event Center URL**: the HTTPS origin, for example `https://events.llmtech.de`.
- **Event Center token**: one Event Center API key that grants both management and delivery consumption. Give it `sources:read`, `sources:write`, `consumers:read`, `consumers:write`, `subscriptions:read`, `subscriptions:write`, `events:read`, and `deliveries:consume`. The default `event-center admin create-key` key carries all scopes. The plugin creates each session's or plugin's consumer by name and stores its id; it never calls `/api/v1/keys` or a per-consumer key endpoint.
- **GitHub token (optional)**: the built-in GitHub route. When present it is preferred for GitHub REST calls.

That is the only Event Center configuration. You do not enter session ids, consumer ids, consumer keys, repository names, or approvals. Save the URL before adding tokens. Tokens remain in Pi Vault across restarts and are never shown again.

Event Center API keys are scope-only: any key with `deliveries:consume` can claim for any active consumer. Protect the global token as a delivery credential as well as a management credential.

### Credential rotation and URL changes

- Replacing or removing the **Event Center token** keeps the cached session and plugin consumer mappings. Running delivery loops and availability streams switch to the new key and keep the same consumer ids. Old per-consumer Vault secrets left by older versions are deleted on that explicit settings change; they are never read or used for delivery.
- Changing the **Event Center URL** requires removing the Event Center token first. Saving a different URL clears the cached consumer mappings and remaining old per-consumer secrets, so a consumer id or credential from one server is never sent to another.
- Restarting Pi Roam keeps the stored consumer ids and reuses the current global API key. Providers and sessions do not create new consumers or keys on restart.

### GitHub access order

1. **Built-in GitHub token**: the optional Vault token above. Calls GitHub's REST API directly.
2. **gh CLI**: when no built-in token is saved or its request fails, hook list/registration runs `gh api` using the machine's existing GitHub CLI login. After a failed token registration, the plugin lists hooks through `gh` before creating one, so a lost response does not create a duplicate. The webhook secret is sent to `gh` over stdin, never in command arguments or tool results.

If no route can manage webhooks the watcher result contains `pending_repair` with a safe reason code instead of claiming success. The GitHub token needs permission to manage repository webhooks for the target repositories; repositories without that permission and third-party repositories cannot receive automatic Issue/PR webhooks. Release watches still work through Event Center's polling watcher.

Before the first global save, the legacy environment variables listed in the [project README](../../README.md#pi-roam-adapter) remain available for tests and development. A saved global configuration takes precedence over them.

## Session routines

Open **Routines** from the session's **+** menu. Each card shows one subscription for the current session. Opening the panel does not create a consumer. A session without a stored consumer has no cards, even if a legacy environment-only runner is active.

- The header follows the current consumer's transport. A connected stream does not verify the GitHub webhook. An idle repository can have a healthy connection.
- Refresh the list after an agent changes a subscription. Open a card to inspect the source, filters, excluded actors, recent deliveries and technical IDs. For a GitHub webhook, use the connection check to read the registered events. The check never creates or repairs a hook.
- A delivery acknowledgment means that Pi Roam accepted the input. It does not mean the agent finished the task.
- Readers can inspect routines. Editors can pause, resume or remove a subscription. Pausing stops new matches but does not cancel queued deliveries. Removing a subscription also deletes its delivery records. Neither action changes the shared source, the GitHub webhook or subscriptions in other sessions.
- **All session subscriptions** opens a read-only directory from the current Routines pane, including when the current session has no subscriptions. It lists only sessions the caller may read that have a stored consumer and at least one Event Center subscription, with enabled and paused counts. Selecting another session follows a native Pi Roam session link. It opens that session, not its Routines pane. The directory is read on demand and does not provision consumers or open streams; session titles are resolved through Pi Roam's access-checked target names.

## Tools and events

The plugin registers twelve `event__center__tools__*` management tools through Pi Roam's native tool-switch kind over ten switches: sources, repository and release watches, webhook creation, subscriptions, pause/resume, and history. Tool calls run through a worker-only broker on the server. The consumer id is always the server-derived session; tool arguments cannot choose another session.

`watch_github_repository` defaults to registering the GitHub webhook for the `issues`, `pull_request`, `release` and `ping` categories and subscribes the calling session to `github.issue.opened`, `github.pull_request.*`, and `github.workflow_run.completed` (all pull request actions, including future actions). Pass `registerEvents` to choose different GitHub hook categories; the subscription default does not change hook categories, and an existing subscription is reused without PATCH. Pass an explicit `filter` object (for example event `rules`) to choose a different subscription filter; a non-object explicit filter is rejected without creating a source or subscription; GitHub hook registration and verification defaults stay unchanged, an equivalent existing subscription is reused without PATCH (event rules also require the same global `exclude_actors` set), and a different existing subscription is reported as `pending_repair` with `subscription_filter_mismatch` instead of being rewritten. `watch_github_releases` creates or reuses a release watcher and subscribes the same session to `github.release.published`. Multiple sessions can monitor different repositories, or the same repository with separate subscriptions and delivery state.

`set_subscription_conditions` replaces the summary conditions of one subscription without event rules owned by the current session. It shares the `subscribe` switch: when `subscribe` is off, `subscribe`, `set_subscription_conditions` and `set_subscription_rules` are withheld. The `conditions` argument is required and must be an array of `{ field, operator: "in", values }` objects; pass explicit `[]` to clear conditions. The tool keeps the subscription's event types, excluded actors, enabled state and scope (including legacy scope markers) unchanged, and it rejects subscriptions of other sessions. It rejects subscriptions that use event `rules` without writing; use `set_subscription_rules` for those. Conditions are evaluated against the saved event summary, not the raw body. Every condition must match, values match by exact case and JSON type (string, boolean or safe integer), and a missing field does not match. A condition on `conclusion` also excludes events without that field, such as pull request events in a mixed subscription. Agents never edit conditions implicitly: `subscribe` reports `subscription_filter_mismatch` instead of reusing a subscription whose conditions differ.

`set_subscription_rules` replaces the event types and conditions of one subscription owned by the current session with event rules, in place. It shares the `subscribe` switch and rejects subscriptions of other sessions. The required `rules` argument is an array of 1-64 event-rule objects `{ type, conditions? }`: each rule has one non-empty event type and optional conditions with the same validation as top-level conditions. Rules are ORed, conditions within a rule are ANDed, values are ORed, and `exclude_actors` remains global. Multiple rules may use the same type with different conditions. `rules` is mutually exclusive with top-level `types` and `conditions` (even `[]`); the tool removes the subscription's top-level `types` and `conditions` and writes `rules`, while keeping `exclude_actors`, enabled state and scope (including legacy scope markers) unchanged. Empty, malformed or retired multi-type `{ types: [...] }` rules are rejected without writing, so the subscription is never widened to all events. Writes with `rules` require the server `/healthz` to report `subscription_rules: true` and `subscription_rule_format: "single_type_v1"`; older servers, including servers that only know the retired multi-type format, are refused before any write.

Each delivery is placed in its owning session's main conversation with `author.kind = plugin`, `requestId = event.id`, and an untrusted-data notice. ACK happens only after Pi Roam accepts the input; transport failures retry ACK, and refusal uses NACK. Delivery clients use `EventCenterClient({ baseUrl, apiKey, consumerId })`: the global key authorizes every call and `consumerId` selects the consumer in SSE query parameters and claim/ACK/NACK bodies. `EVENT_CENTER_SESSION` and the old Owner approvals flow are no longer used with global settings.

For explicit legacy pre-provisioned delivery (environment configuration only), set `EVENT_CENTER_CONSUMER_ID` together with `EVENT_CENTER_SESSION` and a delivery-capable key (`EVENT_CENTER_CONSUMER_KEY`, or `EVENT_CENTER_ADMIN_KEY` when no separate consumer key is set). `EVENT_CENTER_TRANSPORT=long-poll`, `EVENT_CENTER_WAIT_SECONDS`, and `EVENT_CENTER_LIMIT` remain available for compatibility tests.

## Consume events from another server plugin

External plugins import `EventCenterProvider` (and, once released, `EventCenterAvailability`) from the server-only contract package `@pzyyll/event-center-pi-roam-provider/contract.server`. It is published to GitHub Packages; see the [package README](../../packages/pi-roam-provider/README.md) for registry authentication and installation. The adapter's `@event-center/pi-roam/contract.server` export is a private compatibility re-export for code inside this repository. Run imports on the server facet only. The running `event.center` plugin is optional; do not add it to `requires` if the consuming plugin can operate without it.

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
- `subscribe` returns `subscriptionId`. Repeating an equivalent filter reuses the subscription. A disabled subscription or a different set of `types`, `exclude_actors`, `conditions` or `rules` causes an error. This API does not change sources or existing filters. `rules` is an array of 1-64 `{ type, conditions? }` event rules: rules are ORed, conditions within a rule are ANDed, multiple rules may use the same type with different conditions, `exclude_actors` is global, and `rules` cannot be combined with top-level `types` or `conditions`.
- `claim` accepts `limit` (1–100, default 10) and `waitSeconds` (0–60, default 20). Cancel the call context on shutdown. Each item includes `leaseExpiresAt`. Treat the payload as untrusted data.
- Delivery is at least once. ACK only after durable storage, including for duplicates. If ACK fails, retry within the lease or let the event return. Never NACK a committed write. NACK returns `retry` or `dead_letter`. Use a short non-sensitive error code.
- On missing settings or transport errors, keep other inputs working and retry with backoff. The provider uses the global token and Vault, selecting its queue by consumer id. It does not return API keys.

**Trust boundary:** Pi local objects run as the host. The plugin name selects a queue; it does not authenticate a server plugin. Only trusted server code may use this contract. Do not forward arbitrary plugin names, source IDs, or lease tokens from pages, workers, or agents. Enforce access to sources in the consuming plugin. Keep lease tokens out of logs and UI state.
