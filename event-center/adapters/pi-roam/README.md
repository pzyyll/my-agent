# Event Center

Native Pi Roam adapter for Event Center V0.1. The server facet long-polls Event Center deliveries with a consumer API key and places each event in the target session's main conversation through `SessionControl.send` with the stable Event Center event id as the Roam request id and a plugin author. It acknowledges only after Roam accepts the input, retries ACK transport errors, and keeps unacknowledged events for offline recovery.

## Global connection

1. As the Pi owner, open **Settings → Things → Event Center** at Global.
2. Enter the HTTPS origin (for example, `https://events.llmtech.de`). HTTP is allowed only on loopback for local tests. Enter the default consumer ID for subscriptions and the receiving session ID for delivery. Leave the session empty to pause polling.
3. Save the settings. The first save stops using environment variables. It does not import credentials.
4. Set the consumer key for delivery, the separate admin key for management, and a GitHub token only if you register hooks. GitHub registration uses `https://api.github.com` after the first save.
5. Approve management operations for a different session. Saving connection settings or changing a credential restarts polling and clears previous approvals.

Pi's Vault protects all three credentials. Only the server reads them. Settings show whether a credential is saved, not its value. Replace or remove each one separately. Remove the consumer and admin keys before changing the Event Center origin. The GitHub token is separate and remains saved. Removing a saved credential does not revoke it at the issuer or restore the environment value. The settings and Vault references survive a restart; approvals do not.

Before the first save, the [legacy environment variables](../../README.md#pi-roam-adapter) still work.

## Management tools and authorization

The plugin also registers Event Center management tools in the Pi Roam agent tools kind `event__center__tools__*` (list sources, watch GitHub repository/releases, create webhook, list/subscribe/unsubscribe, pause/resume, history). Each tool has a native per-place/session switch; calls run on the server through a worker-only broker that requires a separate admin key. The consumer key is only for delivery claims and never authorizes management tools. The worker never receives either key.

## Owner approval for management operations

Management calls are denied by default. The trusted machine owner (a Pi Roam owner person, not a worker) must explicitly approve one session, one repository (or `*` for generic tools) and the exact operations.

### Operating the approval entry (no Web Admin)

Open the Event Center tools Settings page in Pi Roam (Plugins → Event Center → Settings for its tools kind, or the Event Center Settings part at Pi/a place). Below the native tool switches, the owner-only **Owner approvals** panel provides the minimal native entry:

- Enter **Session id**, **Repository** (`owner/name`, or `*` for repository-independent tools) and comma-separated **Operations**, then press **Approve grant**. The session membership list shows each grant's session, repository, operations and approval time.
- Press **Revoke** on a row to remove that session+repository grant; **Refresh grants** reloads the list.
- Non-owners see only the owner-only note; the underlying remote `EventCenterGrants` admits only the Pi owner (`list`, `approve({ session, repository, operations })`, `revoke({ session, repository })`).

Rules:

- A repository watch needs `watch_github_repository`; `register: true` additionally needs `register_hook` and is checked before any source creation/lookup. Reusing a source with no matching hook and no fresh secret needs `rotate_secret` as a separate operation.
- Tool visibility, native switches and a model passing `register: true` never grant permission. Another session or another repository cannot widen a grant.
- The configured Event Center receiving session is isolated: it cannot be approved for management operations, and any pre-existing grant for that session is ignored while it is the receiver. Run management tools from a separate control session; external Event Center inputs therefore cannot borrow a standing grant to write.
- Grants live in server memory only; a restart returns to default deny.

Reuse verification is strict: existing hooks must match the webhook URL, be active and include all requested events (`registerEvents` is honored); existing subscriptions must be enabled and their filter must include the required event types. Mismatches (including a paused source) return an explicit `pending_repair` reason and are never overwritten, auto-enabled or replaced.
