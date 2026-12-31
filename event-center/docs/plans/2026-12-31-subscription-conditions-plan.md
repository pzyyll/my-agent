# Implementation Plan

**Goal:** Let a subscriber select events by summary attributes without changing intake or defaults.

**Inputs:** Julian's failure-only workflow example and generic filter request; baseline `8b43dc4`.

**Assumptions:** Apply conditions to the whole subscription. Keep existing preview and targeted replay source limits. Do not change hooks, defaults, legacy scope, raw access or prior deliveries.

**Architecture:** Store optional `conditions` in the existing filter JSON. Evaluate the saved summary, never the raw body. Use the same decision for dispatch, preview and targeted event replay.

**Tech Stack:** Go, PostgreSQL, OpenAPI, TypeScript, Bun, React, Pi Roam.

---

## Contract

```json
{"types":["github.workflow_run.completed"],"conditions":[{"field":"conclusion","operator":"in","values":["failure"]}]}
```

- Use all existing sources. Preserve type, actor and scope checks. Require all conditions. Match any listed value by exact case and JSON type. Accept strings (1–256 characters), booleans and safe integers. Never convert a string to a number or boolean.
- Use a literal top-level summary key (1–64 ASCII letters, digits or underscores). No path traversal, scripts or regular expressions. Missing, null and composite attributes do not match. Append one `condition` reason without values.
- Allow up to 16 conditions and 1–32 values per condition. Require exactly `field`, `operator: "in"` and `values`. Reject invalid input with 400. Missing or empty conditions impose no restriction. Omitted PATCH filter preserves it. Replacing the filter replaces all its conditions.
- Adding `conclusion` to a mixed subscription also excludes PR events without that field. Warn users. A condition cannot extract fields absent from the summary.

## File map and test seams

Paths and commands start in `event-center/`. Use the TDD skill. Run each command before and after its slice. Require a behavior failure, then a pass. Use disposable databases only.

### 1. Server and contract

1. In `server/internal/filter/filter_test.go`, test the matcher in `server/internal/filter/filter.go`. Check OR values, AND conditions, typed comparisons, missing keys and old rules. Run `(cd server && mise exec -- go test ./internal/filter)`.
2. Create `server/tests/integration/subscription_conditions_test.go`. Test create, GET, PATCH and validation via HTTP. Update `api/openapi.yaml` and `server/internal/httpapi/handlers_consumers.go`. Run `mise run generate` for Go and SDK bindings. Run `(cd server && mise exec -- go test ./tests/integration -run Conditions -count=1)`.
3. Repeat that integration command for signed failure and success events. Both must persist. Only failure reaches the filtered consumer. A second unfiltered consumer gets both. Verify preview reasons, rejected replay (409), allowed replay and another source/attribute. Update `server/internal/store/deliveries.go`, `server/internal/httpapi/handlers_subscription_preview.go` and `server/internal/store/event_replay.go`. Do not log payloads.

### 2. Web editor

1. Use `web/tests/github-events.test.ts` and `(cd web && bun test tests/github-events.test.ts)` to check round trips and invalid drafts. Update `web/src/lib/github-event-selection.ts` and `web/src/components/subscriptions/subscription-form.tsx`. Preserve typed values and actor exclusions in create, edit and preview. Never silently drop a row.
2. Test add, edit and remove through the form. Add `web/src/components/subscriptions/condition-editor.tsx` for all sources. Offer a failure shortcut, custom fields and multiple typed values. Show the all-conditions rule and missing-field warning. Label the reason in `web/src/components/subscriptions/subscription-preview.tsx`. Run `(cd web && bun test)`.

### 3. Agent controls

1. Test `events_subscribe` in `sdk/typescript/tests/rework.test.ts` with `(cd sdk/typescript && bun test tests/rework.test.ts)`. Update `sdk/typescript/src/agent-tools.ts` so mismatched conditions cannot silently reuse a subscription. Do not auto-edit. Check the Pi Roam provider in `adapters/pi-roam/provider.server.ts`.
2. Test an explicit `set_subscription_conditions` tool in `adapters/pi-roam/tests/tools.test.ts`. Update `adapters/pi-roam/contract.ts`, `server.ts`, `messages.ts` and tool registration as needed. Require subscribe permission and current session ownership. Preserve the rest of the filter and scope. Require explicit `[]` to clear. Document in `adapters/pi-roam/README.md`. Run `(cd adapters/pi-roam && node --import @earendil-works/pi-roam/v1/testing/register --test tests/tools.test.ts)`.

## Independent acceptance

Run `mise run check`, `mise run test:race` and `git diff --check`. Use an isolated browser and signed requests to save, reopen and preview a failure-only rule. Compare actual deliveries with preview, verify storage of success and rejection of its replay. Check unchanged legacy behavior and session isolation. Do not deploy. Update all readers and dispatch workers before enabling writers: old binaries can ignore conditions. Do not roll back to an unaware worker with active conditional subscriptions.
