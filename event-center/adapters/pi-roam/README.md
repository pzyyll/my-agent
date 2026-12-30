# Event Center

Native Pi Roam adapter for Event Center. Each session owns an automatically provisioned Event Center consumer. Ask any session in natural language to monitor a repository: the model calls the Event Center tools, the server creates or reuses the session's consumer and key, registers the GitHub webhook, subscribes the consumer, and streams `delivery.available` hints over HTTPS SSE (`GET /api/v1/deliveries/stream`) to trigger immediate claims back into that same session as untrusted plugin input. Legacy `EVENT_CENTER_TRANSPORT=long-poll` remains available only for explicit compatibility mode. Credentials are read on the server and never reach the model or worker.

## One-time connection setup

Open **Settings → Things → Event Center** as the Pi owner and set:

- **Event Center URL**: the HTTPS origin, for example `https://events.llmtech.de`.
- **Event Center token**: one management API key with permission to create consumers, subscribe, and manage sources. The plugin creates each session's consumer and delivery key automatically and stores them in Vault.
- **GitHub token (optional)**: the built-in GitHub route. When present it is preferred for GitHub REST calls.

That is the only Event Center configuration. You do not enter session ids, consumer ids, consumer keys, repository names, or approvals. Save the URL before adding tokens. Remove the Event Center token before changing the URL. Tokens remain in Pi Vault across restarts and are never shown again; replacing or removing the Event Center token drops the cached per-session consumers so they are provisioned again when needed.

### GitHub access order

1. **Built-in GitHub token**: the optional Vault token above. Calls GitHub's REST API directly.
2. **gh CLI**: when no built-in token is saved or its request fails, hook list/registration runs `gh api` using the machine's existing GitHub CLI login. After a failed token registration, the plugin lists hooks through `gh` before creating one, so a lost response does not create a duplicate. The webhook secret is sent to `gh` over stdin, never in command arguments or tool results.

If no route can manage webhooks the watcher result contains `pending_repair` with a safe reason code instead of claiming success. The GitHub token needs permission to manage repository webhooks for the target repositories; repositories without that permission and third-party repositories cannot receive automatic Issue/PR webhooks. Release watches still work through Event Center's polling watcher.

Before the first global save, the legacy environment variables listed in the [project README](../../README.md#pi-roam-adapter) remain available for tests and development. A saved global configuration takes precedence over them.

## Tools and events

The plugin registers ten `event__center__tools__*` management tools through Pi Roam's native tool-switch kind: sources, repository and release watches, webhook creation, subscriptions, pause/resume, and history. Tool calls run through a worker-only broker on the server. The consumer id is always the server-derived session; tool arguments cannot choose another session.

`watch_github_repository` defaults to registering the GitHub webhook for the `issues`, `pull_request`, `release` and `ping` categories and subscribes the calling session to `github.issue.opened` and `github.pull_request.*` (all pull request actions, including future actions). Pass `registerEvents` to choose different GitHub hook categories; the subscription default does not change hook categories, and an existing subscription is reused without PATCH. `watch_github_releases` creates or reuses a release watcher and subscribes the same session to `github.release.published`. Multiple sessions can monitor different repositories, or the same repository with separate subscriptions and delivery state.

Each delivery is placed in its owning session's main conversation with `author.kind = plugin`, `requestId = event.id`, and an untrusted-data notice. ACK happens only after Pi Roam accepts the input; transport failures retry ACK, and refusal uses NACK. `EVENT_CENTER_SESSION` and the old Owner approvals flow are no longer used with global settings.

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
- `subscribe` returns `subscriptionId`. Repeating the same filter reuses the subscription. A disabled subscription or a different set of `types` or `exclude_actors` causes an error. This API does not change sources or existing filters.
- `claim` accepts `limit` (1–100, default 10) and `waitSeconds` (0–60, default 20). Cancel the call context on shutdown. Each item includes `leaseExpiresAt`. Treat the payload as untrusted data.
- Delivery is at least once. ACK only after durable storage, including for duplicates. If ACK fails, retry within the lease or let the event return. Never NACK a committed write. NACK returns `retry` or `dead_letter`. Use a short non-sensitive error code.
- On missing settings or transport errors, keep other inputs working and retry with backoff. The provider uses the global token and Vault. It does not return API keys.

**Trust boundary:** Pi local objects run as the host. The plugin name selects a queue; it does not authenticate a server plugin. Only trusted server code may use this contract. Do not forward arbitrary plugin names, source IDs, or lease tokens from pages, workers, or agents. Enforce access to sources in the consuming plugin. Keep lease tokens out of logs and UI state.
