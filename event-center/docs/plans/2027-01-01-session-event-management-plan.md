# Implementation Plan

**Goal:** Let a session manage its subscriptions, diagnose missing events and perform two explicitly authorized repairs.

**Inputs:** Julian's M1–M4 decisions, baseline `598c949`, `event-center/api/openapi.yaml`, and the existing Pi Roam session tools.

**Assumptions:** Keep SDK and provider callers compatible. Retire three agent verbs, not the `subscribe` switch. Do not alter existing user switches. Scope this iteration to the adapter and SDK. No production changes.

**Architecture:** The worker publishes closed, typed inputs and structured results. The worker-only broker derives the consumer, verifies subscription ownership, and uses generated SDK operations. Native switches control visibility and execution. Two independent server opt-ins keep shared hook edits and replay off even for existing installations.

**Tech Stack:** TypeScript, Pi Roam, Node tests, Bun, generated OpenAPI client, GitHub REST and gh.

---

## File Map and Handoff

Paths are relative to `event-center/adapters/pi-roam/` unless specified. Each owner edits only the files listed for that task. The main agent checks integration and commits. Use existing confirmed seams: tool declarations and real session calls, including their HTTP boundaries.

- SDK: `../../sdk/typescript/src/{client,agent-tools}.ts`, new `../../sdk/typescript/tests/session-management.test.ts`. Add `previewSubscription(input)`, `getEvent(id)`, `listDeliveries(queryObject)`, `replayEvent(eventId, subscriptionId, idempotencyKey)` and `tools.events_ensure_subscription({consumer_id,source_id,filter?})` returning `{changed,subscription,pending_repair?}`. Preserve `events_subscribe` and authorization. Sync only changed ignored SDK file copies for adapter tests.
- M1: `subscription-tools.server.ts`, `subscription-schemas.ts`, `tests/tools.test.ts`, `tests/go-e2e.test.ts`. M2: `hook-tools.server.ts`, `hook-schemas.ts`, `github.server.ts`, `tests/hook-tools.test.ts`. M3–M4: `delivery-tools.server.ts`, `delivery-schemas.ts`, `tests/delivery-tools.test.ts`.
- Integration: `contract.ts`, `worker.ts`, `server.ts`, `tool-schemas.ts`, `messages.ts`, `web.tsx`, `tests/tool-schemas.test.ts`, `tests/web.test.tsx`. Usage: `README.md`.

### Shared interfaces

For every new snake_case verb export `<lowerCamelVerb>Parameters`, `<lowerCamelVerb>Result`, `<lowerCamelVerb>Description` from the corresponding schema file. Use Pi Roam v1 schemas, reuse the exported `SubscriptionFilter`, `Subscription`, `PendingRepair`, `SubscriptionRule`, `SubscriptionCondition` and `Event` from `tool-schemas.ts`. Use no server imports in schema files. Export async handlers named `<lowerCamelVerb>(args, deps)` from the corresponding server module. Integrator creates `session-tools.server.ts` exporting type `SessionTools` = `{ client: EventCenterClient; tools: ReturnType<typeof createAgentTools>; consumerId: string; ownedSubscription(id: string): Promise<Subscription>; github?: {github?: string; githubUrl?: string} }`. Import that type only. The integrator resolves a single context per call, passes GitHub config only to M2, checks write gates before provisioning, and validates broker inputs. Do not return credentials. Test command `T` below means `node --import @earendil-works/pi-roam/v1/testing/register --test --test-force-exit` in the adapter. Use TDD: run each named test before the change, verify the specified failure, then rerun until green. Use only local HTTP fixtures and disposable test databases.

## Tasks

### SDK boundary

- [x] Run `bun test tests/session-management.test.ts` from `event-center/sdk/typescript` for each missing method, then implement it. Check URL/query/body/header, safe errors, rules health negotiation, idempotency, authorization and exact create vs reuse (including 409 recovery). No generated edits.

### M1 — Session subscription lifecycle

- [x] `T tests/tools.test.ts`: replace old verb calls with `manage_subscription`. First observe missing action. Implement strict action-specific inputs. `create` takes `source_id, filter?`, uses the ensure result and never overwrites. `update` requires `subscription_id, filter`, a nonempty patch of `rules` OR legacy `conditions`, plus optional `exclude_actors`, or exclusions alone. No `types` in patches. Reject mixed forms, nulls and empty rules. Preserve omitted fields, replace arrays, allow [] to clear conditions/exclusions. Rules remove top-level types and conditions; refuse conditions on rule filters. Preserve scope, ownership and enabled state. One PATCH at most; no writes for identical state. `pause`/`resume` accept only `subscription_id` besides action and patch enabled only. Return `{action,changed,subscription,pending_repair?}`. Fail foreign or missing IDs identically. Keep `unsubscribe` separate.
- [x] `T tests/tools.test.ts`: add `get_subscription({subscription_id})` and `preview_subscription` failures then implement. Preview takes `{source_id,filter,event_id?}` or `{subscription_id,filter?,event_id?}`. Derive owned source and saved filter when omitted, preserve legacy scope, use native preview response and reasons. No filter writes or delivery. Migrate `T tests/go-e2e.test.ts` and verify real Go handling and no cross-session changes.

### M2 — GitHub hook diagnosis and additive repair

- [x] `T tests/hook-tools.test.ts`: fail on missing `check_github_hook({source_id,subscription_id?,events?})`. Resolve GitHub webhook from Event Center, never take arbitrary repository, URL or hook ID. Check stored ID and exact URL, active state, registered/missing categories. Optional owned subscription must use the source. Infer categories conservatively (issue → issues); report indeterminate wildcards. Avoid duplicate or ambiguous matches. Never mutate on check.
- [x] Same command: first reject disabled/unconfirmed `add_github_hook_events({source_id,events,confirm:true})`. Require explicit user authorization. Only PATCH `add_events` with missing, deduplicated, valid categories. Reject `*`, inactive, mismatched or ambiguous hooks. Verify again after writing. Do not change secret, URL, other categories or subscriptions. Respect configured token/gh routes, avoid blind retries or credential leakage. Test no-op and verification failure.

### M3 — Event and delivery diagnosis

- [x] `T tests/delivery-tools.test.ts`: fail missing `get_event({event_id})`, then return normalized history detail under existing history visibility, not raw body. Treat payloads as untrusted.
- [x] Same command: fail missing `list_deliveries({subscription_id,event_id?,status?,limit?,cursor?})`, then require ownership and use scoped query, return `{items,next_cursor?}`. Allowlist safe fields, exclude leases, tokens and raw errors. Reject foreign access before lookup and mismatched rows. ACK means intake, not completion.

### M4 — Targeted replay

- [x] `T tests/delivery-tools.test.ts`: fail missing `replay_event({event_id,subscription_id,idempotency_key,confirm:true})`. Require explicit authorization, owned subscription and matching source. Delegate enabled/filter and idempotency/conflict rules to the existing targeted API. Never substitute delivery replay, broadcast, auto-retry or backfill. No secret or lease fields. Test denial, success, stable retry and 409.

### Surface and permissions

- [x] `T tests/tool-schemas.test.ts`: fail missing verbs then expose 17 total tools. Retire `subscribe`, `set_subscription_conditions`, `set_subscription_rules` from discovery. Keep `subscribe` as switch for `manage_subscription`. Reuse read switches for corresponding reads; `check_github_hook` and `list_deliveries` have independent switches. Preserve old disabled choices. Keep deletion separate. Use native independent switches for the two gated writes, plus server checks for `EVENT_CENTER_ALLOW_HOOK_EVENT_ADDITIONS=1` and `EVENT_CENTER_ALLOW_EVENT_REPLAY=1` respectively (unset means denied). Require literal `confirm:true` in addition, never treat it as proof of human approval. Test denied calls without external effects. Keep read-only replay annotations off mutations.
- [x] `npm run test:plugin`: verify switch labels, disabled guards, declaration and broker calls. Update README with migration mapping, examples for all actions and new verbs, limitations and safe authorization procedure.

## Final Validation

Run `bun test` and `./node_modules/.bin/tsc --noEmit -p tsconfig.json` from the SDK. In the adapter run `../node_modules/.bin/tsc --noEmit -p tsconfig.json`, `npm run check:plugin`, `npm run test:plugin`. Expect no failures, including isolated Go/PostgreSQL delivery tests. Check `git diff --check` and staged paths before local commit.

## Failure Behavior, Security and Rollout

Do not grant a model access to credentials or raw event bodies. Unknown or invalid fields must not silently broaden filters. New gated writes require both deployment opt-in and explicit per-call authorization. No switches, hooks or settings are changed by installation of this source patch. Upgrade SDK, broker and worker together. Existing automation calling old session verbs must migrate. SDK and provider method names remain supported.

## Risks and Mitigations

Read/merge/write is not a server-side compare-and-swap. Preserve omitted fields from the latest read and document the concurrent-editor limitation. Preview uses current settings and at most 50 historical samples, not proof of a past dispatch. Real external writes and existing databases are outside acceptance scope.

## Acceptance and handoff

- The SDK passed 57 tests. The adapter passed 80 server and worker tests plus 30 UI tests. Both TypeScript checks and the Pi Roam plugin check passed.
- `adapters/pi-roam/tests/go-e2e.test.ts` verified the session tools against an isolated Go server and PostgreSQL. A loopback GitHub endpoint recorded exactly one additive PATCH. The test verified ownership, previews, delivery diagnosis, targeted replay, a repeat with the same idempotency key, and a second ACK. It increases the API burst only in the test process.
- The broker accepts a smaller schema vocabulary than the worker. Keep action-specific validation in the worker and server handlers. Never substitute an empty filter for a missing stored filter. Preview requires both history and subscription-list permissions.
- No live GitHub write or deployment was performed. Migrate callers using `adapters/pi-roam/README.md`. The two server opt-ins are independent. A literal confirmation flag does not authenticate a person's approval. Concurrent subscription edits still require coordination.
