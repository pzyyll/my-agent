# @pzyyll/event-center-pi-roam-provider

Server-only contract for Pi Roam plugins that consume Event Center deliveries. The package contains TypeScript declarations and no Event Center SDK, Vault code, credentials, or background work. It requires the `event.center` plugin for actual delivery and `@earendil-works/pi-roam` as a peer.

## Install from GitHub Packages

Configure the `@pzyyll` scope in the consuming repository's `.npmrc`:

```ini
@pzyyll:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${GITHUB_TOKEN}
```

The token needs `read:packages`. GitHub Packages may require authentication even for a package linked to a public repository. Do not commit a real token.

```sh
npm install @pzyyll/event-center-pi-roam-provider
```

With Bun, the same `.npmrc` applies to `bun install`. The consuming package should keep its own Pi Roam peer or development dependency; the provider package does not install a second Pi Roam version.

## Use from a server facet

Import only from server code. Treat `event.center` as optional: do not add it to the consumer's `requires` unless the consumer cannot work without it.

```ts
import { EventCenterProvider } from "@pzyyll/event-center-pi-roam-provider/contract.server";

const provider = await ctx.get(EventCenterProvider, { plugin: myPlugin.name }, { readyTimeout: 500 })
  .catch(() => undefined);
if (!provider) return; // Keep other inputs available and retry discovery later.
try {
  // Set up or recover each authorized source once, not on every poll.
  await provider.subscribe({ sourceId, filter: { types: ["github.issue.opened"] } }, ctx);
  const { items } = await provider.claim({ limit: 1, waitSeconds: 20 }, ctx);
  for (const { deliveryId, leaseToken, event } of items) {
    const lease = { deliveryId, leaseToken };
    try {
      await inbox.commitOnce(event.id, event); // Durable write and deduplication before acknowledgement.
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

- `ensureConsumer({})` returns the consumer ID. Other methods provision it automatically. The queue belongs to one Pi settings instance and one plugin name. Use one poller per queue and route by `event.source_id`.
- `subscribe` returns `subscriptionId`. Repeating an equivalent filter reuses it. A disabled subscription or different `types` / `exclude_actors` / `conditions` / `rules` causes an error; this API does not edit sources or existing filters. `conditions` are summary attribute conditions applied to the whole subscription: each is `{ field, operator: "in", values }` with string, boolean or safe-integer values, and all must match. `rules` is an array of 1-64 `SubscriptionRule` objects `{ type, conditions? }`: each rule has one non-empty event type and optional conditions using the same validation. Rules are ORed, conditions within a rule are ANDed, and `exclude_actors` stays global. Multiple rules can use the same type with different conditions. `rules` is mutually exclusive with top-level `types` and `conditions`, even when either is `[]`. Writing `rules` requires `/healthz` to report `subscription_rules: true` and `subscription_rule_format: "single_type_v1"`; an older server, including one that only knows the retired multi-type format, is refused before any write.
- `claim` takes `limit` (1–100, default 10) and `waitSeconds` (0–60, default 20). Use `waitSeconds: 0` when draining after an `EventCenterAvailability` wake signal. Cancel the call context on shutdown. Each item has a lease and an event whose payload is untrusted data.
- `EventCenterAvailability` (local contract, keyed by `plugin`) exposes `waitForChange({ after }) -> { revision }`. Use `after: ""` on the first wait, then pass the last returned `revision`. It holds the local call until an SSE hint, reconnect epoch rotation, or caller cancellation without recurring timeouts. Release the reference when stopping so unused SSE readers close. Keep `EventCenterProvider` v1 for `ensureConsumer`, `subscribe`, `claim`, `ack`, and `nack`.
- Delivery is at least once. ACK only after durable storage, including duplicates. If ACK fails, retry within the lease or let the item return. Never NACK a committed write. NACK returns `retry` or `dead_letter`; send a short non-sensitive error code.
- Missing settings or transport failures must leave other inputs working; retry with backoff. The provider uses the `event.center` plugin's global settings and Vault, and never returns API keys.
- The caller must set a bounded discovery timeout. A missing provider must not block startup or unrelated tools.

**Trust boundary:** Pi local objects run as the host. The plugin name selects a queue; it does not authenticate a server plugin. Only trusted server facets may use this contract. Never forward arbitrary plugin names, source IDs, or lease tokens from pages, workers, or agents. Enforce source authorization in the consuming plugin. Keep lease tokens out of logs and UI state.
