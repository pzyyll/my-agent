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

The plugin registers twelve `event__center__tools__*` management tools through Pi Roam's native tool-switch kind over ten switches: sources, repository and release watches, webhook creation, subscriptions, pause/resume, and history. Tool calls run through a worker-only broker on the server. Watch, subscribe and subscription-edit tools bind to the server-derived session consumer; their inputs take no consumer id.

### Hook categories, subscription rules and delivery

Keep these layers separate:

- **GitHub hook categories** decide which webhook payloads GitHub sends to the shared Event Center source. `watch_github_repository` sets them with `registerEvents` (default: `issues`, `pull_request`, `release`, `workflow_run`, `ping`; `ping` verifies delivery and stores no event) and `register` (default `true`; `register: false` creates or reuses the source and session subscription without calling GitHub). The webhook belongs to the shared source, so its categories apply to every session that uses that source.
- **Subscription rules** decide which stored events are delivered to this session. A subscription belongs to one consumer and one source and matches normalized Event Center event types, not GitHub hook category names. For example, `issues` produces `github.issue.opened`, `workflow_run` produces `github.workflow_run.<action>` such as `github.workflow_run.completed`, and `pull_request` produces `github.pull_request.*` actions; the type `github.pull_request.*` matches all of them. A rule matches only events that the registered hook categories actually send. Actor exclusions apply after the type check and before conditions.
- **Delivery** is the Event Center queue for the session's consumer. Each stored event that matches an enabled subscription creates a delivery. The plugin claims deliveries after `delivery.available` SSE hints (or in explicit long-poll compatibility mode), places each one in the owning session's main conversation as untrusted plugin input, and ACKs or NACKs it. Delivery is at least once, so a lost ACK can repeat an event.

Each delivery uses `author.kind = plugin`, `requestId = event.id`, and an untrusted-data notice. ACK happens only after Pi Roam accepts the input; transport failures retry ACK, and refusal uses NACK. Delivery clients use `EventCenterClient({ baseUrl, apiKey, consumerId })`: the global key authorizes every call and `consumerId` selects the consumer in SSE query parameters and claim/ACK/NACK bodies. `EVENT_CENTER_SESSION` and the old Owner approvals flow are no longer used with global settings.

### Tool defaults and effects

- **Read-only lists** — `list_sources`, `list_subscriptions`, and `history` accept an optional API `query` string and return an array by default, or a page with `page: true`. See [Pagination](#pagination).
- **Repository watch** — `watch_github_repository` requires `repository` (`owner/name`). Optional fields: `name` (default `GitHub <owner/name>`), `register` (default `true`), `registerEvents` (default hook categories above), and `filter` (default `{ types: ["github.issue.opened", "github.pull_request.*", "github.workflow_run.completed"] }`; `github.pull_request.*` includes all pull request actions, including future actions). It creates or reuses the shared GitHub webhook source, registers or verifies the GitHub hook and stores its id in source metadata when `register` is true, and ensures this session's subscription. The result is `{ source, created, registration?, subscription?, pending_repair? }`; `registration` is `{ id, recovered? }`. GitHub registration and verification defaults do not change when `filter` changes. A non-object explicit `filter` is rejected before creating a source or subscription.
- **Release watch** — `watch_github_releases` requires `repository`. Optional fields: `name` (default `Release <owner/name>`), `interval_seconds` (default `900`, range `30`–`86400`), and `include_prereleases` (default `false`). It creates or reuses the shared polling watcher source and ensures this session's subscription to `github.release.published`. It never touches GitHub hooks. The result contains the source, `created`, the subscription when ensured, `watcher` when available, and `pending_repair` when present.
- **Generic webhook** — `create_webhook` requires `name` and accepts `verification_type` (`hmac_sha256` default, or `bearer`). It creates a shared generic webhook source. The one-time `webhook_secret` is removed from the result before the model sees it. It does not create a subscription.
- **Subscribe** — `subscribe` requires `source_id` and accepts an optional `filter` object (default `{}`, which accepts all events for a new subscription). It ensures this session's subscription and returns the subscription. An existing compatible subscription is reused without PATCH; a disabled or incompatible one is returned unchanged with `pending_repair`.
- **Subscription edits** — `set_subscription_conditions` and `set_subscription_rules` patch only one subscription owned by the current session in place. They share the `subscribe` switch: when `subscribe` is off, all three tools are withheld. `set_subscription_conditions` requires `conditions` (pass explicit `[]` to clear) and refuses subscriptions that use `rules`; use `set_subscription_rules` for those. `set_subscription_rules` requires `rules`. Both keep `exclude_actors`, enabled state and scope (including legacy scope markers) unchanged and reject subscriptions of other sessions.
- **Delete** — `unsubscribe` requires `subscription_id`. It deletes the subscription and its delivery records (cascade) and returns `{ unsubscribed: subscription_id }`. The server denies deletion unless the subscription belongs to this session’s consumer.
- **Pause and resume** — `pause` and `resume` require `source_id` and change a shared source's status. This affects every session's subscriptions on that source, webhook intake, and release polling. Queued deliveries are not canceled. Do not pause a source to pause one session's subscription.

### Subscription conditions and rules

`set_subscription_conditions` replaces the summary conditions of one subscription without event rules. The `conditions` argument must be an array of `{ field, operator: "in", values }` objects; pass explicit `[]` to clear conditions. Each condition needs a top-level summary field of 1–64 ASCII letters, digits or underscores, operator `"in"`, and 1–32 string (1–256 characters), boolean or safe-integer values. Up to 16 conditions are allowed. The tool keeps event types, excluded actors, enabled state and scope unchanged. It rejects subscriptions that use event rules without writing.

`set_subscription_rules` replaces the event types and conditions of one subscription owned by the current session with event rules, in place. The required `rules` argument is an array of 1–64 event-rule objects `{ type, conditions? }`: each rule has one non-empty event type and optional conditions with the same validation as top-level conditions (up to 16). Rules are ORed, conditions within a rule are ANDed, values are ORed, and `exclude_actors` remains global. Multiple rules may use the same type with different conditions. `rules` is mutually exclusive with top-level `types` and `conditions` (even `[]`); the tool removes top-level `types` and `conditions` and writes `rules`, while keeping `exclude_actors`, enabled state and scope (including legacy scope markers) unchanged. Empty, malformed or retired multi-type `{ types: [...] }` rules are rejected without writing, so the subscription is never widened to all events. Creating or patching a subscription with `rules` requires the server `/healthz` to report `subscription_rules: true` and `subscription_rule_format: "single_type_v1"`; older servers, including servers that only know the retired multi-type format, are refused before a subscription write. Source or hook changes can already have occurred.

Conditions are evaluated against the saved event summary, never the raw request body. Every condition in the list must match. Values match by exact case and JSON type (string, boolean or safe integer); a missing, null or composite field does not match.

Reuse checks never rewrite a subscription or widen a filter. `subscribe` and watch tools reuse an existing subscription only when it satisfies the request: for legacy filters, conditions must be equivalent (missing and `[]` are the same; order does not matter; JSON types must match) and existing types must include the requested types (unless the request has none); event-rule filters must both use `rules` with equivalent rules and the same `exclude_actors` set. A different subscription is reported as `subscription_filter_mismatch` instead of being edited. A rules subscription and a legacy `types`/`conditions` subscription are never equivalent: after converting a subscription to rules, pass the same `filter.rules` to later `watch_github_repository` or `subscribe` calls, or they report a mismatch.

### Mixed workflow failure filtering

A top-level `conditions` list applies to the whole subscription. In a mixed subscription, a condition on `conclusion` excludes issues and pull requests because those events have no `conclusion` field. Put the condition on the workflow rule instead. For example, `set_subscription_rules` with these arguments keeps opened issues and all pull request actions, and accepts only failed workflow runs:

```json
{
  "subscription_id": "sub-id",
  "rules": [
    { "type": "github.issue.opened" },
    { "type": "github.pull_request.*" },
    {
      "type": "github.workflow_run.completed",
      "conditions": [
        { "field": "conclusion", "operator": "in", "values": ["failure", "startup_failure", "timed_out"] }
      ]
    }
  ]
}
```

To start with this filter, pass the same `{ "rules": [...] }` object as the `filter` argument of `watch_github_repository` or `subscribe`. `watch_github_repository` still registers the default hook categories, which include `workflow_run`; if you pass `registerEvents`, keep `workflow_run` or GitHub does not send workflow run events. When you convert an existing default subscription with `set_subscription_rules`, later `watch_github_repository` calls with no `filter` report `subscription_filter_mismatch` because the default `types` filter does not match a rules subscription; pass the rules filter explicitly. If the subscription carries a legacy scope marker, it is preserved and legacy scope rules still apply: newer event types such as workflow runs are excluded, wildcards are matched literally, and no tool upgrades the scope.

### Repair handling

Watch and subscribe tools never rewrite a mismatched subscription, source, or GitHub hook. When something already exists but does not match, the call keeps it and returns `pending_repair` as `{ repository, sourceId, reason, webhookUrl, subscriptionId? }` (`repository` is `"*"` for `subscribe`). Reasons are safe codes or HTTP statuses, never raw upstream bodies or secrets. One result can combine reasons with commas. `pending_repair` applies to that call only; retry after repairing the cause.

- `subscription_filter_mismatch`: the existing subscription does not satisfy the request. Repair it with `set_subscription_rules` (or `set_subscription_conditions` for a subscription without rules), or call again with the filter it already satisfies. Legacy and rules filters are not interchangeable. `exclude_actors` is not editable by tools; an exclusion mismatch requires Event Center administration or replacing the subscription.
- `subscription_disabled`: the subscription exists but is disabled. Session tools do not change enabled state; enable it outside these tools, then retry.
- `source_paused`: the shared source is paused. `watch_github_repository` and `watch_github_releases` return this without registering a hook or ensuring the subscription. Use `resume` (a global change), then retry.
- `github_hook_url_mismatch`, `github_hook_inactive`, `github_hook_events_mismatch`: an existing hook found by stored id or URL has a different URL, is inactive, or lacks requested categories. Tools never patch GitHub hooks or create a duplicate; repair the hook in GitHub, then retry.
- Registration failures use `registrar_not_configured`, `webhook_url_missing`, `hook_id_missing`, `hook_list_invalid`, `register_events_invalid`, `github_gh_not_found`, `github_gh_unavailable`, `github_command_timeout`, `github_gh_failed`, `github_list_hooks_http_<status>`, `github_register_http_<status>`, `event_center_http_<status>`, or `registration_failed`. Fix the GitHub token permission, `gh` availability, or service error, then retry. A repository watch can succeed partially: the source and subscription exist, `registration` is absent, and `pending_repair` explains the hook failure. Release watches still work through polling when GitHub hooks cannot be managed. A retry verifies existing hooks before creating one, stores `github_hook_id` after verification, reuses the existing source and subscription, and avoids a duplicate when hook listing succeeds. Creating a missing hook for an existing source rotates the webhook secret; the new secret is sent to GitHub and never returned to the model.

### Pagination

Event Center list endpoints return `{ items, next_cursor? }`. `limit` is 1–100 with default 50; `cursor` is an opaque token from `next_cursor`. Supported `query` keys are:

- `list_sources`: `limit`, `cursor`, `kind` (`webhook` or `watcher`), `status` (`active`, `paused` or `archived`). Without `status`, archived sources are omitted.
- `list_subscriptions`: `limit`, `cursor`, `consumer_id`, `source_id`.
- `history`: `limit`, `cursor`, `source_id`, `type`.

By default, each tool returns the `items` array. Set `page: true` to get `{ items, next_cursor? }`. For example, call `history` with `{ page: true, query: "limit=20" }`. If the result has `next_cursor`, repeat the call with the same filters and append `&cursor=` plus the URL-encoded cursor to the query. Stop when the cursor is absent.

### Global effects

- Shared source changes affect every session and plugin using that source: `watch_github_repository` and `watch_github_releases` create or reuse sources, `create_webhook` creates a shared generic source, and `pause`/`resume` change source status. `watch_github_repository` can register a GitHub webhook, update source metadata `github_hook_id`, and rotate the shared webhook secret when it creates a missing hook.
- Session subscription changes affect only the current session's subscription: `subscribe`, `set_subscription_conditions`, `set_subscription_rules`, and `unsubscribe`. They do not change the shared source, GitHub hook, or other sessions' subscriptions. `unsubscribe` also deletes that subscription's delivery records.
- `list_sources`, `list_subscriptions`, and `history` read shared data. Results are not restricted to this session. `history` lists stored events, not deliveries or raw payloads.

### Unsupported operations

The following operations are not available as session tools:

- Subscription preview.
- Pausing, resuming, enabling or disabling an individual subscription (Routines editors can pause or resume owned subscriptions; the `pause` and `resume` tools act on shared sources).
- Editing `exclude_actors` on an existing subscription.
- Repairing a GitHub hook (its URL, active state, or event categories) or clearing `pending_repair` automatically.
- Other administrative operations: API keys, consumers, source deletion, raw event bodies, event or delivery replay, subscription scope upgrades, watcher edits or checks, webhook verification or secret rotation, and delivery listing.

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
- `subscribe` returns `subscriptionId`. Repeating an equivalent filter reuses the subscription. A disabled subscription or a different set of `types`, `exclude_actors`, `conditions` or `rules` causes an error. This API does not change sources or existing filters. `conditions` are summary attribute conditions applied to the whole subscription: each is `{ field, operator: "in", values }` with string, boolean or safe-integer values, and all must match. `rules` is an array of 1-64 `{ type, conditions? }` event rules: rules are ORed, conditions within a rule are ANDed, multiple rules may use the same type with different conditions, `exclude_actors` is global, and `rules` cannot be combined with top-level `types` or `conditions` even when either is `[]`. Writing `rules` requires `/healthz` to report `subscription_rules: true` and `subscription_rule_format: "single_type_v1"`; older servers are refused before a subscription write.
- `claim` accepts `limit` (1–100, default 10) and `waitSeconds` (0–60, default 20). Cancel the call context on shutdown. Each item includes `leaseExpiresAt`. Treat the payload as untrusted data.
- Delivery is at least once. ACK only after durable storage, including for duplicates. If ACK fails, retry within the lease or let the event return. Never NACK a committed write. NACK returns `retry` or `dead_letter`. Use a short non-sensitive error code.
- On missing settings or transport errors, keep other inputs working and retry with backoff. The provider uses the global token and Vault, selecting its queue by consumer id. It does not return API keys.

**Trust boundary:** Pi local objects run as the host. The plugin name selects a queue; it does not authenticate a server plugin. Only trusted server code may use this contract. Do not forward arbitrary plugin names, source IDs, or lease tokens from pages, workers, or agents. Enforce access to sources in the consuming plugin. Keep lease tokens out of logs and UI state.
