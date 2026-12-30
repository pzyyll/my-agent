# Implementation Plan

**Goal:** Store every valid GitHub business event and let each subscription select notifications without a code change for each new action.

**Inputs:** Julian's six decisions; [original plan, §7](2026-12-28-event-center-plan.md); local baseline `2fd30b5`; the reported PR #13 incident (one synchronize and two edits).

**Assumptions:**

- Scope: GitHub webhook sources only. Keep generic webhooks, release watchers and upstream registration defaults unchanged. A subscription cannot make GitHub send a category that the hook does not request.
- Preserve the effective notification scope of existing subscriptions, not just their JSON. Use the actual deployed version to identify the old allowlist. Do not assume the local six-type repository default is live.
- Replay one stored summary to one active, matching subscription after explicit confirmation. Raw bytes are not required. Do not rerun ingestion, create cards or send automatic backfills.

**Architecture:** Verify the request and repository. Commit the original bytes, normalized event and dispatch job together. The worker evaluates subscription filters after commit. No source-level action filter exists.

**Tech Stack:** Go, PostgreSQL, sqlc, River, OpenAPI, TypeScript, Bun, React, mise.

---

## File Map

Paths below start at `event-center/`. Each task references these file groups. Modify existing files unless marked new.

- **Contract:** `api/openapi.yaml`, `server/internal/httpapi/router.go`, `server/internal/httpapi/handlers_consumers.go`. Regenerate Go and SDK bindings; do not edit generated files.
- **Scope:** `server/internal/filter/filter.go`, `server/internal/store/subscriptions.go`, `server/queries/subscriptions.sql`, `server/internal/store/deliveries.go`, new `server/migrations/00006_github_subscription_scope.sql`.
- **Intake:** `server/internal/webhook/webhook.go`, `server/internal/httpapi/handlers_webhook.go`, `server/internal/store/events.go`, `server/queries/events.sql`, new `server/migrations/00007_github_raw_events.sql`.
- **History:** new `server/internal/httpapi/handlers_event_history.go`, `server/internal/worker/worker.go`, `server/queries/deliveries.sql`, `server/internal/httpapi/handlers_deliveries.go`.
- **Client:** `sdk/typescript/src/agent-tools.ts`, `web/src/routes/subscriptions.tsx`, `web/src/routes/sources/$sourceId.tsx`, `web/src/routes/events/$eventId.tsx`, new `web/src/lib/github-event-selection.ts`.
- **Tests:** new `server/tests/integration/github_events_test.go` (HTTP and PostgreSQL), `server/internal/webhook/webhook_test.go` (normalization), `sdk/typescript/tests/rework.test.ts` (subscription creation), new `web/tests/github-events.test.ts` (form and display behavior).

## Seams

1. Subscription create, read, patch and subsequent delivery claims: match rules and isolation.
2. GitHub webhook and event history: authenticity, durability, deduplication and summary fidelity.
3. Admin raw read and cleanup job: authorization and expiry.
4. SDK repository subscription tool: defaults on creation, no edits on reuse.
5. Subscription preview and Web Admin: identical match decisions without side effects.
6. Event replay and delivery claim: one selected recipient, no duplicate work.

## Tasks

Confirm these seams before implementation. Follow `/tdd`. Run commands from `event-center/`. For each row, write the named behavior test first in the indicated test file. Run the command before and after the minimal change. Red must show the stated behavior gap, not a missing tool or failed database startup. Green must pass. For each contract or SQL change, run `mise run generate` before green. Use disposable PostgreSQL containers only. API paths below use `/api/v1`.

### Iteration 1 — Protect existing subscriptions before expanding intake

**1.1 · Seam 1 · Scope + Contract · Integration test `TestGitHubLegacyScope`**

- [ ] Red: upgrade a database with absent, empty, explicit and previously inert wildcard filters. A newly stored action must not reach any old subscriber that could not receive it before. Include an unrelated PATCH and a repeated upgrade. Run `(cd server && go test ./tests/integration -run '^TestGitHubLegacyScope$' -count=1)`.
- [ ] Green: add a persisted compatibility marker for existing GitHub webhook subscriptions only. Capture the deployed receiver's eligibility rules, including draft exclusions, not just the SDK defaults. Intersect them with the unchanged old exact filter. Expose effective scope on GET. Preserve it on unrelated edits. Require an explicit scope-upgrade confirmation to remove it. Keep new subscriptions independent. Repeat the command.

**1.2 · Seam 1 · Scope + Contract · Integration test `TestGitHubFilterAPI`**

- [ ] Red: `github.pull_request.*` misses a future PR action today. Run `(cd server && go test ./tests/integration -run '^TestGitHubFilterAPI$' -count=1)`.
- [ ] Green: extend POST `/subscriptions` and PATCH `/subscriptions/{id}`. Match exact types, `*`, or a terminal whole action segment such as `github.pull_request.*`. Match neither `github.pull_request_review.submitted` nor bare `github.pull_request` with that pattern. Accept unknown exact actions. Empty or omitted types on creation mean all; omitted filter on PATCH means unchanged; explicit `types: []` means all within effective scope. Reject null and malformed wildcards with 400. Apply actor exclusions last. Verify two subscribers on one source can disagree. Repeat the command.

**Exit:** Existing recipients do not gain events. No source action setting or automatic filter rewrite. Do not enable expanded ingestion before this gate passes.

### Iteration 2 — Store first, then dispatch

**2.1 · Seam 2 · Intake · Webhook test `TestGitHubDynamicTypes`**

- [ ] Red: a previously unknown action returns `ignored`. Run `(cd server && go test ./internal/webhook -run '^TestGitHubDynamicTypes$' -count=1)`.
- [ ] Green: derive `github.<event>[.<action>]`; map `issues` to `issue`. Use `github.push` for a push without an action. Validate segment syntax, not membership in a known list. Preserve existing summaries and PR timestamps. Fall back to repository, actor, action and receive time when optional enrichment is absent. Test draft releases, new categories and unknown actions. Repeat the command.

**2.2 · Seam 2 · Intake · Integration test `TestGitHubDurableReceipt`**

- [ ] Red: send signed requests with three distinct delivery IDs for one synchronize and two edits on the same PR. Add an unknown action with no matching subscription. Verify all four exact bodies and summaries exist; current storage cannot return the bodies. Run `(cd server && go test ./tests/integration -run '^TestGitHubDurableReceipt$' -count=1)`.
- [ ] Green: enforce the configured body limit, signature, delivery ID, valid JSON and source repository identity before business-event storage. Treat verified `ping` as connection validation only. Add a separate table keyed by event ID with `bytea`, receive-based expiry and an expiry index. Keep the existing `(source_id, external_id)` conflict rule. Insert raw bytes and enqueue dispatch only for a new row in the same transaction. Fail closed if enqueue is unavailable. Return success only after commit. Repeat the command with concurrent duplicate delivery IDs and forced enqueue failure. Expect one event/job per distinct ID, no partial writes and no duplicate notifications.

**2.3 · Seam 3 · History + Intake + Contract · Integration test `TestGitHubRawExpiry`**

- [ ] Red: authorized GET `/events/{id}/raw` cannot return the original bytes. Run `(cd server && go test ./tests/integration -run '^TestGitHubRawExpiry$' -count=1)`.
- [ ] Green: require administrator access. Return exact bytes as a non-cacheable attachment. Enforce expiry at read time, 30 days after receipt, independent of provider time and delivery retention. Extend periodic cleanup to remove expired bodies in batches. Check just before and at expiry, legacy rows without raw data, denied consumer access and cleanup retries. Summaries remain readable. Repeat the command.

**Exit:** A valid unrecognized action appears in history even with zero deliveries. Duplicate requests do not refresh raw retention. Invalid requests create no events.

### Iteration 3 — Configure and preview notifications

**3.1 · Seam 4 · Client · SDK test in `sdk/typescript/tests/rework.test.ts`**

- [ ] Red: a new repository subscription still enumerates PR actions. Run `(cd sdk/typescript && bun test tests/rework.test.ts)`.
- [ ] Green: use `github.issue.opened` and `github.pull_request.*` for new repository subscriptions. Keep explicit caller choices and release defaults. Reuse existing subscriptions without PATCH. Do not change GitHub hook categories when editing a notification filter. Repeat the command.

**3.2 · Seam 5 · Contract + History + Scope · Integration test `TestGitHubFilterPreview`**

- [ ] Red: POST `/subscriptions/preview` is unavailable. Run `(cd server && go test ./tests/integration -run '^TestGitHubFilterPreview$' -count=1)`.
- [ ] Green: accept source ID, candidate filter and optional subscription ID and scope-upgrade flag. Authorize source and subscription together. Use the same matcher as dispatch on the latest 50 source events. Return sample size, matches and reasons for exclusions (legacy scope, type, actor). Return no raw data. Verify no subscription or delivery writes and parity with actual claims. Repeat the command.

**3.3 · Seam 5 · Client · Web test in `web/tests/github-events.test.ts`**

- [ ] Red: the form cannot round-trip a wildcard and custom action without narrowing the selection. Run `(cd web && bun test tests/github-events.test.ts)`.
- [ ] Green: add group selection including future actions, individual and custom types, explicit all-events mode, preview and a scope-change warning. Never serialize an accidental empty selection as all. Show observed types separately from upstream hook categories; label unavailable registration data unknown. Show receipt, duplicate and delivery status separately from simulated matches. Provide an explicit admin raw download, not an automatic fetch. Repeat the command.

**Exit:** Saving and reopening preserves custom rules. The preview clearly identifies its sample and does not claim historical filter decisions. No automatic replay on save.

### Iteration 4 — Replay a stored event manually

**4.1 · Seam 6 · Contract + History + Scope · Integration test `TestGitHubTargetedReplay`**

- [ ] Red: an event that never matched has no delivery ID for the existing replay endpoint. Run `(cd server && go test ./tests/integration -run '^TestGitHubTargetedReplay$' -count=1)`.
- [ ] Green: add administrator POST `/events/{id}/replay` with `subscription_id` and an idempotency key. Validate source, active status and current filter. Under a transaction, create the missing delivery or reset a terminal delivery. Reuse the unique subscription/event pair and normal consumer wake-up path. Reject leased, pending or retrying work with 409. Return the same result for a repeated key; reject key reuse with different input. Audit actor, event, target and outcome. Repeat the command with concurrent requests, expired raw data and a second subscriber. Expect one claim for the selected subscriber only. Keep `/deliveries/{id}/replay` compatible.

**4.2 · Seam 6 · Client · Web test in `web/tests/github-events.test.ts`**

- [ ] Red: an event without deliveries offers no targeted replay. Run `(cd web && bun test tests/github-events.test.ts)`.
- [ ] Green: show event, selected subscription, match result and duplicate-effect warning. Require confirmation. Disable repeat submission and reuse the key on network retry. Show delivery ID or conflict, never report downstream card creation. Repeat the command.

**Exit:** A user can opt into a new action and then explicitly replay a stored event. A historical request discarded before storage cannot be recovered by Event Center.

## Final Validation

- Run `mise run check` with Docker available. Expect generation, lint, server and integration tests, SDK, adapter, web tests and builds to pass. Run `mise run test:race` on a supported host. Require no race reports.
- Run `mise run dev:web` against an isolated test service. Compare a legacy subscriber with a new PR wildcard subscriber. Send a signed new PR action twice with one delivery ID. Expect one history row, no legacy notification and one new notification. Preview, opt in and replay to the legacy subscriber. Expect one additional delivery only. Verify a consumer cannot read raw data.
- Run `git diff --check` from the repository root. Expect no whitespace errors. Review generated diffs and confirm no changes to live hooks or subscriptions.

## Failure Behavior

Reject invalid signatures, missing identity, invalid JSON and repository mismatch before storage. Reject oversized requests with 413. Return a retryable server error on storage or queue failure. Count validation failures, duplicates, stored events, unmatched events, dispatch errors and cleanup failures separately. Do not assume the provider will retry.

## Privacy and Security

Store the received body only, not authentication headers. Keep raw data out of summaries, logs, metrics, SDK notifications and preview responses. Audit raw access without logging content. Render untrusted fields as text. Restrict database and backup access. Verify backup retention separately; the 30-day application limit does not erase backup copies.

## Rollout Notes

1. Before release, inventory the deployed receiver version, legacy filters, overlapping subscriptions, storage capacity and backup policy. Report conflicts; do not merge or disable subscriptions automatically.
2. Apply additive migrations with intake paused or drained. Prevent old writers from creating unmarked subscriptions during cutover. Upgrade all matching workers before accepting wildcard writes or enabling dynamic intake. Release the SDK and UI last.
3. Verify a controlled source before wider rollout. Compare accepted requests, stored rows, unmatched events and deliveries. Stop expansion on missing events, unexpected recipients or raw exposure.
4. On rollback, pause affected intake and dispatch. Preserve rows, raw expiry enforcement and queued jobs. Do not run old exact-only workers against wildcard subscriptions. Resume only after compatibility and deduplication checks. Deployment, upstream changes and production replay require separate approval.

## Risks and Mitigations

- Full retention increases storage. Estimate 30 days of observed bytes plus database overhead before rollout. Alert on cleanup lag and disk pressure.
- Two subscriptions can legitimately notify the same agent. Delivery uniqueness is per subscription, not per agent. Review overlaps before manual replay.
- Do not infer successful automation from an HTTP response or a delivery acknowledgment. Downstream execution remains outside this plan.

**Open Questions:** No pending product decisions. The live compatibility baseline and capacity are release checks, not assumptions about production.
