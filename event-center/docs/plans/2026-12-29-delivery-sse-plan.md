# Implementation Plan

**Goal:** Replace periodic delivery checks with HTTPS server-sent events (SSE). Keep durable, at-least-once delivery.

**Inputs:** Julian's requirement for push notifications without idle polling, the Event Center delivery API, the Pi Roam adapter, and the Kanban consumer in `pi-myagent`.

**Assumptions:**

- The server can use a dedicated PostgreSQL session for `LISTEN`. A transaction pool alone is not sufficient.
- Consumers can make outbound HTTPS requests. Only isolated loopback tests use HTTP.
- Existing clients can still request long polling. New clients must not silently fall back to it.

**Architecture:** PostgreSQL stores deliveries and signals committed changes. Each Go instance sends `delivery.available` hints to its connected consumers over SSE. A hint starts an immediate HTTPS claim; only a successful local commit permits ACK.

**Tech Stack:** Go, Gin, pgx, PostgreSQL, Goose, sqlc, OpenAPI, TypeScript Fetch streams, Pi Roam and Chord.

---

## File map

`my-agent` and `pi-myagent` are separate Git repositories under `F:/workspace/my/`. Kanban is **not** inside `my-agent`.

| Tasks | Working directory | Path from the `my-agent` repository root |
| --- | --- | --- |
| 1–5 and 7 (Event Center) | `F:/workspace/my/my-agent/event-center/` | `event-center/` |
| 6 (Kanban) | `F:/workspace/my/pi-myagent/` | `../pi-myagent/` |

Resolve each file below from its task's working directory. From `event-center/`, use `../../pi-myagent/` to reach the Kanban repository. Commit changes separately in each repository.

| Task | Create | Modify | Test |
| --- | --- | --- | --- |
| 1 | `server/internal/httpapi/stream.go` | `api/openapi.yaml`, `server/internal/httpapi/router.go`, `server/internal/httpapi/server.go`, `server/internal/store/deliveries.go`, `server/queries/deliveries.sql` | Create `server/tests/integration/stream_test.go` |
| 2 | `server/migrations/00005_delivery_signals.sql`, `server/internal/app/listener.go`, `server/internal/httpapi/hub.go` | `server/internal/app/app.go`, `server/internal/httpapi/stream.go` | Extend `server/tests/integration/stream_test.go` |
| 3 | `server/internal/httpapi/deadlines.go` | `server/internal/httpapi/hub.go`, `server/queries/deliveries.sql`, `server/internal/store/deliveries.go` | Extend `server/tests/integration/stream_test.go` |
| 4 | `sdk/typescript/src/stream.ts` | `sdk/typescript/src/client.ts`, `sdk/typescript/src/consumer.ts`, `sdk/typescript/src/index.ts` | Create `sdk/typescript/tests/stream.test.ts` |
| 5 | `adapters/pi-roam/availability.server.ts` | `adapters/pi-roam/server.ts`, `adapters/pi-roam/provider.server.ts`, `adapters/pi-roam/settings.server.ts`, `packages/pi-roam-provider/contract.server.ts` | Extend `adapters/pi-roam/tests/provider.test.ts`, `adapters/pi-roam/tests/go-e2e.test.ts` |
| 6 | None | `roam/kanban/integrations/event-center.server.ts`, `roam/kanban/server.ts`, `package.json`, `bun.lock` | Extend `roam/kanban/test/event-center.test.ts`, `roam/kanban/test/provider-integration.test.ts` and its provider fixture under `test/fixtures/event-center-provider/` |
| 7 | None | `docs/operations/deployment.md`, `sdk/typescript/README.md`, `adapters/pi-roam/README.md`, `packages/pi-roam-provider/README.md` | Extend `adapters/pi-roam/tests/go-e2e.test.ts` |

Regenerate outputs with `mise run generate` after contract or query changes. Do not edit generated code by hand.

## Seams

1. **HTTP stream:** `GET /api/v1/deliveries/stream` authenticates the consumer and signals existing work without leasing it.
2. **Commit to stream:** a delivery transaction on any instance wakes the correct connected consumers after commit.
3. **Time to stream:** retry and lease deadlines wake a consumer without new writes.
4. **SDK:** an availability stream starts one bounded claim loop per consumer.
5. **Pi Roam:** session delivery and plugin notifications share the transport, not credentials or queues.
6. **Kanban:** a hint leads to a durable board change before ACK, even with the browser closed.
7. **Operations:** idle traffic, restart recovery and compatibility are observable through a real deployment.

## Tasks

Use the `/tdd` red-green loop. For each scenario below, add one behavior test, run the listed command, confirm the stated failure, implement the smallest change, and rerun the same command. Require a pass before the next scenario. Use real PostgreSQL for server tests. Do not count a skipped test or a setup failure as evidence.

### 1. Open an authenticated stream and report backlog

- [ ] **Red:** `TestStreamOpen` receives a missing route instead of a flushed event for a pre-existing delivery. Add denial cases for missing credentials, admin-only keys, disabled consumers and insufficient scope.
- [ ] **Green:** Register the route once through the strict API. Use a streaming response visitor that writes to the HTTP writer, not a buffered JSON response. Require a consumer key with `deliveries:consume`. Derive identity from the principal, never from query parameters. Reuse the claim authorization checks.
- [ ] Send `Content-Type: text/event-stream`, `Cache-Control: no-store, no-transform` and `X-Accel-Buffering: no`. Flush an opening comment. Emit `event: delivery.available` followed by `data: {}` and a blank line. Never send event bodies, lease tokens, keys or consumer IDs. Do not use SSE IDs as delivery cursors.
- [ ] Check readiness without locking or leasing. Include due `pending` and `retry` rows and expired leases. Verify that opening the stream does not change attempts. A second consumer receives no hint.

Run twice: `(cd server && go test ./tests/integration -run '^TestStreamOpen$' -count=1)`.

### 2. Notify only after commit and recover listener gaps

- [ ] **Red:** `TestStreamCommit` opens an empty stream on instance A. A signed webhook on B creates a delivery but no hint arrives. Also test rollback, replay, duplicate inserts and concurrent connection setup.
- [ ] **Green:** Add a reversible Goose migration. An `AFTER INSERT OR UPDATE` trigger calls `pg_notify` on a fixed channel with only the consumer UUID when status, retry time or lease expiry changes, or on insertion. A notification means **recompute**, not **claim**. Skip unrelated updates. Confirm that notification failure cannot produce a partially committed delivery. Monitor PostgreSQL notification queue pressure.
- [ ] Start one dedicated listener per instance. Commit `LISTEN` before accepting streams. Register each stream before its initial state query. Serialize refreshes per consumer and retain a dirty flag if another change arrives during a query. Fan out hints only to that consumer. Keep one pending hint per stream; do not block the listener on socket writes.
- [ ] Disconnect the listener during a commit. Mark streaming unavailable, close affected streams, and reject new streams with 503 until `LISTEN` is restored. Reconnect with bounded jittered backoff. A new stream must find the missed delivery without another write. Apply the same recovery on a state-query failure. Cancel listeners and writers before HTTP shutdown.
- [ ] Send comment heartbeats every 15 seconds, with a bounded write deadline. Do not query deliveries on heartbeat. Revalidate key and consumer access before each hint and close revoked sessions. Reject redirects carrying credentials. Bound concurrent streams per consumer and instance; return 429 before writing headers when full.

Run twice: `(cd server && go test ./tests/integration -run '^TestStreamCommit$' -count=1)`.

### 3. Wake delayed retries and expired leases

Today `ClaimDeliveries` sleeps for 150 ms between unsuccessful checks. `ExpireLeases` runs inside the claim transaction. A notification on insert alone would strand work when no new events arrive.

- [ ] **Red:** `TestStreamDeadline` NACKs one item with a delay. With no other writes, the stream never signals the retry. Repeat for an abandoned lease, the last allowed attempt, and a restart before the deadline.
- [ ] **Green:** For connected consumers only, query due work and the earliest future `next_attempt_at` or `lease_expires_at` using database time. Arm one one-shot timer per consumer. Recompute on connection, change or timer expiry. Replace stale timers and cancel on last disconnect. Do not run a periodic scan. Check the query plan against existing indexes before adding an index.
- [ ] Signal due work once per refresh. Never rearm a zero-delay timer for an already due row. Let the immediate claim run `ExpireLeases` and `FOR UPDATE SKIP LOCKED` as today. An exhausted lease can cause one empty claim as it moves to `dead_letter`. ACK and dead letters must not restart a loop. Verify that an earlier deadline replaces a later one and ACK cancels the old wake.
- [ ] Test concurrent claims and rollback of a locked row. A transient lock must not lose the only wake. If an immediate claim skips all rows while a nonlocking check still sees due work, schedule a bounded contention retry; on exhaustion close the affected stream for recovery. Never retry an empty, idle queue.

Run twice: `(cd server && go test ./tests/integration -run '^TestStreamDeadline$' -count=1)`.

### 4. Make SSE the SDK default

- [ ] **Red:** A local HTTP test server holds the stream open. The current SDK issues a claim before the first hint. After the change, expect zero idle claims, including across comment heartbeats.
- [ ] **Green:** Expose `watchAvailability(signal)` as an async iterable. Use authenticated Fetch with redirect refusal and an SSE parser that supports split UTF-8 chunks, CRLF, comments and multiline data. Bound frame size. Reject invalid media types. A reader must keep receiving hints while work runs.
- [ ] Coalesce hints into one dirty flag. Use one drain per consumer. POST `claim` with explicit `wait_seconds: 0`. Process each batch with existing ACK/NACK rules. Continue on a full batch or dirty flag. Stop on a short or empty batch with no new hint. Test more than two batches, duplicates and a hint during the final claim.
- [ ] Abort on shutdown. On transient claim failure, retain the wake and retry with capped jitter. On EOF, heartbeat loss, 429 or 5xx, reconnect with backoff and respect `Retry-After`. On 401/403 stop until credentials change. Report unsupported endpoints without starting long polling. Keep explicit `transport: 'long-poll'` only for compatibility. Document the default change at release.

Run twice: `(cd sdk/typescript && bun test tests/stream.test.ts)`.

### 5. Bridge notifications to Pi Roam

- [ ] **Red:** Test that a session consumer and an independent plugin consumer receive only their own notifications. The current session loop claims while idle and the v1 contract has no wake signal.
- [ ] **Green:** Use the SDK for session delivery. Preserve `SessionControl.send`, event request IDs and ACK after successful send. Replace the no-target sleep with the settings revision signal. Restart streams on Vault or settings changes. Preserve explicit legacy mode for old installations.
- [ ] Keep `EventCenterProvider` v1 unchanged. Add a separate server-only local contract `EventCenterAvailability` keyed by plugin name. Expose `waitForChange({after}) → {revision}`. Use an opaque instance epoch plus a counter. Hold the local call until a hint, epoch change or cancellation, with no recurring timeout. This is a local bridge, not an HTTP claim. Verify cancellation and call lifetime in a real Pi test host before release.
- [ ] Start the shared SSE reader before waiting. For the first call, use an empty revision. Wait for the first hint if the counter is zero. Otherwise return the current revision immediately. Return immediately for a stale nonempty revision. Retain the latest revision across local calls so that a hint during processing is not lost. Use the same settings-owned plugin consumer as v1. Close unused readers on reference disposal. Test restart, revocation, cancellation and absence of keys in responses and errors.

Run twice: `mise run test:adapter`. Require the new provider cases and the real Go-to-Pi test to execute.

### 6. Migrate Kanban after the contract is available

- [ ] **Red:** In the sibling repository, verify that a quiet configured board makes no claims. The current loop requests a 20-second wait. Add a hint during an active drain and a source change during idle time.
- [ ] **Green:** Use the new contract alongside v1. Hold references for the subscription lifetime and pass the Pi call context. After source subscription, wait for a revision, drain with `waitSeconds: 0`, then wait with the last observed revision. On source edits, cancel the wait and refresh subscriptions. If no sources exist, await a board configuration change. If the provider is unavailable, report degraded status and retry discovery with backoff, not claims.
- [ ] Preserve source rechecks, quarantine, idempotent ingest and durable wake before ACK. Verify redelivery after ACK failure creates no duplicate card. Do not change dispatch authorization or human review. Test with a local contract copy before any package release. Update the dependency and lockfile only after an approved package release.

Run twice from `F:/workspace/my/pi-myagent/`. The subshell below starts in `my-agent/event-center/` and restores that directory on exit:

```sh
(
cd ../../pi-myagent || exit 1
node --disable-warning=ExperimentalWarning --import @earendil-works/pi-roam/v1/testing/register --test --test-timeout=120000 --test-force-exit roam/kanban/test/event-center.test.ts roam/kanban/test/provider-integration.test.ts
)
```

### 7. Prove idle behavior and stage deployment

- [ ] **Red:** Extend the real Go-to-Pi test to count requests across a quiet interval and a forced stream disconnect. Run it first against the old deployment. Expect repeated claims or a missing stream.
- [ ] **Green:** Run `mise run test:adapter` against the new stack. With a healthy idle stream for 60 seconds, require zero claims and zero recurring delivery-readiness queries after setup. Heartbeats are allowed. Send a signed local webhook, verify commit before ACK, interrupt a second delivery, then confirm recovery with no new webhook. Do not describe local evidence as public GitHub delivery.
- [ ] Record stream count, reconnects, notification-to-claim latency, claims per delivery, queue age and listener errors. Use aggregate metrics without credentials, payloads or per-consumer labels. Compare identical workloads before and after. Capture the baseline before switching defaults.
- [ ] Repeat through the target HTTPS proxy before rollout. Disable response buffering and compression for the stream. Set idle timeouts above the heartbeat interval. Check first-frame flush, heartbeat visibility, slow-reader eviction, disconnect cleanup and concurrent legacy clients. Treat unverified proxy behavior as a release blocker.

## Release and rollback

1. Run `mise run generate`, `mise run test`, `mise run test:race` from `event-center/`, then run the Task 6 test command above. Review generated diffs. Confirm no recurring delivery checks in the new path. Legacy long polling, unrelated watcher schedules and River maintenance are outside this guarantee.
2. Deploy the additive migration and server first. Verify each replica has a working listener. Test the SDK and adapter in isolation before publishing the contract or enabling Kanban. Obtain approval before publishing, deploying or changing production settings.
3. Enable one test consumer, then migrate remaining consumers in stages. Stop on missed wakes, unauthorized hints, growing backlog or repeated idle claims. Roll back clients first to the explicitly selected legacy transport or previous version. Keep durable rows, subscriptions and leases intact. Remove the trigger only after all stream clients are off and the previous server is restored.
4. Do not add WebSocket, mobile push, a new broker or exactly-once guarantees. Do not remove the existing claim endpoint. Track removal of compatibility mode separately.
