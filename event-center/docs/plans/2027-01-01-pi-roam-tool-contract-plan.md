# Implementation Plan

**Goal:** Make all 12 Event Center tools usable from their declarations and prevent cross-session unsubscribe.

**Inputs:** Tool audit at `035c77e`, `event-center/api/openapi.yaml`, and `event-center/sdk/typescript/src/agent-tools.ts`.

**Assumptions:** Keep 10 switches, existing names, query strings and default list arrays. Add `page: true` for cursor access. Keep shared source controls.

**Architecture:** The worker describes calls and results. The server checks ownership with the session consumer before delete. Existing SDK calls keep their default behavior.

**Tech Stack:** TypeScript, Pi Roam 1.11, Node test runner.

---

## File Map

Paths below start at `event-center/adapters/pi-roam/`.

- Modify `worker.ts` and create `tool-schemas.ts` for agent contracts.
- Modify `contract.ts` and `server.ts` for paging and ownership. Use `../../sdk/typescript/src/agent-tools.ts` only if needed to retain authorization.
- Create `tests/tool-schemas.test.ts` and extend `tests/tools.test.ts` for host calls.
- Extend `../../sdk/typescript/tests/rework.test.ts` for pagination and authorization.
- Modify `README.md` for examples and effects.

## Seams

- `eventCenterTools()` exposes machine-readable input and output contracts. This does not test live registration.
- Pi Roam session calls exercise authorization, broker forwarding and returned data. This does not verify a production server.

## Tasks

Use the TDD skill. Confirm seams before tests. Run the listed command before and after each change. Expect the stated failure first and a pass after the fix.

### 1. Describe and constrain calls

**Seam:** `eventCenterTools()` in `worker.ts`, `tool-schemas.ts`, `tests/tool-schemas.test.ts`.

- [x] Red: grouped `rules[].types` currently passes. Green: accept single-type rules and top-level filters separately. Reject mixed forms, empty rules and invalid condition values without dropping fields. Preserve `conditions: []`.
- [x] Red: result types and defaults are missing. Green: describe actual results, including partial success and both page modes. Keep dynamic summary data open. Check valid payloads against schemas. Document defaults, limits, effects, query keys and repair actions in agent-visible text.

Run: `node --import @earendil-works/pi-roam/v1/testing/register --test --test-force-exit tests/tool-schemas.test.ts`.

### 2. Protect deletion

**Seam:** session `unsubscribe` in `server.ts` and `tests/tools.test.ts`.

- [x] Red: foreign subscription reaches DELETE. Green: use the existing ownership check before calling the authorized delete path. Verify own deletion and foreign refusal.

Run: `node --import @earendil-works/pi-roam/v1/testing/register --test --test-force-exit tests/tools.test.ts`.

### 3. Return optional pages

**Seam:** session `list_sources`, `list_subscriptions`, `history` in `worker.ts`, `contract.ts`, `server.ts`, `tests/tools.test.ts`.

- [x] Red: the first page loses its cursor. Green: forward optional `page` and return `{items, next_cursor?}` when true. Follow the cursor through `query`; verify omitted and false still return arrays. Keep authorization intact.

Run: `node --import @earendil-works/pi-roam/v1/testing/register --test --test-force-exit tests/tools.test.ts`.

### 4. Explain workflows

**Seam:** published usage in `README.md`. Compare each example against the tool contracts and SDK defaults.

- [x] Separate hook categories, subscription rules and delivery. Show mixed workflow failure filtering, pagination, repair handling, global effects and unsupported operations.

## Final Validation

Run `npm run check:plugin` and `npm run test:plugin` from the adapter. Expect no plugin errors or test failures. Check `git diff --check` at the root. Run SDK checks if changed.

## Failure Behavior

Reject malformed rules rather than expanding scope. Keep existing subscriptions on mismatch and report repair reasons. Deny deletion if ownership cannot be established.

## Privacy and Security

Never expose credentials or raw events. Pause and resume still affect shared sources. Do not change live hooks, subscriptions or databases.

## Rollout Notes

Ship worker and broker together. No migration. Defer preview, subscription pause, exclusion edits, hook repair and new admin tools.

## Risks and Mitigations

Check schema decoding for dropped fields and output compatibility. Verify the old array path explicitly.

## Handoff

Julian confirmed both test seams. `ec-schema` owns the worker and schema tests. `ec-broker` owns the broker, SDK and session tests. `ec-usage` owns the usage guide. The main agent verifies the integrated changes and commits locally.

## Acceptance

All 38 SDK tests and 73 adapter tests passed, including the isolated Go and PostgreSQL delivery test. Both TypeScript checks and the plugin check passed. No live settings were changed.
