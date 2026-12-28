# Event Center

Native Pi Roam adapter for Event Center V0.1. The server facet long-polls Event Center deliveries with a consumer API key and places each event in the target session's main conversation through `SessionControl.send` with the stable Event Center event id as the Roam request id and a plugin author. It acknowledges only after Roam accepts the input, retries ACK transport errors, and keeps unacknowledged events for offline recovery.

Configuration is read from the environment each poll: `EVENT_CENTER_URL`, `EVENT_CENTER_CONSUMER_KEY`, `EVENT_CENTER_SESSION`. Optional: `EVENT_CENTER_WAIT_SECONDS` (default 20), `EVENT_CENTER_LIMIT` (default 10), `EVENT_CENTER_POLL_INTERVAL_MS` (default 300).

## Management tools and authorization

The plugin also registers Event Center management tools in the Pi Roam agent tools kind `event__center__tools__*` (list sources, watch GitHub repository/releases, create webhook, list/subscribe/unsubscribe, pause/resume, history). Each tool has a native per-place/session switch; calls run on the server through a worker-only broker that requires the separate `EVENT_CENTER_ADMIN_KEY`. `EVENT_CENTER_CONSUMER_KEY` is only for delivery claims and never authorizes management tools. The worker never receives either key.

Additional tool environment: `EVENT_CENTER_ADMIN_KEY` (management, required for tools), `EVENT_CENTER_CONSUMER_ID` (default subscription consumer), `EVENT_CENTER_GITHUB_TOKEN` and optional `EVENT_CENTER_GITHUB_API_URL` (GitHub hook registration/verification; point at a local fake in tests).

## Owner approval for management operations

Management calls are denied by default. The trusted machine owner (a Pi Roam owner person, not a worker) must explicitly approve one session, one repository (or `*` for generic tools) and the exact operations through the plugin's owner-only `event-center.grants` remote API:

- `approve({ session, repository, operations })` replaces the grant for that session+repository; `revoke` removes it; `list` shows current grants.
- A repository watch needs `watch_github_repository`; `register: true` additionally needs `register_hook`; a reused source that has no matching hook and needs a fresh secret additionally needs `rotate_secret`.
- Tool visibility, native switches and a model passing `register: true` never grant permission. Another session, another repository or an external Event Center input cannot widen a grant.
- Grants live in server memory only; a restart returns to default deny.

Reuse verification is strict: existing hooks must match the webhook URL, be active and include all requested events (`registerEvents` is honored); existing subscriptions must be enabled and their filter must include the required event types. Mismatches (including a paused source) return an explicit `pending_repair` reason and are never overwritten, auto-enabled or replaced.
