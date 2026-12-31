# Implementation Plan

**Goal:** Show and control Event Center subscriptions in the current Pi Roam session.

**Inputs:** Julian's Routines design, the exact Widget v2 export below, and `F:/workspace/my/pi-myagent/.stitch/DESIGN.md`.

**Assumptions:**

- One subscription is one routine. Use the current session's existing consumer. No global management or new database.
- The widget footer, samples, scenarios and reset are review aids only. Ship no simulated state. Use the existing session side area, not a replacement shell.

**Architecture:** The web facet opens a session-scoped server remote. The server authorizes the caller and combines subscriptions, sources, consumer state, delivery history and in-memory transport observations. Use read-only GitHub inspection on demand. Keep toggles independent of health.

**Tech Stack:** Pi Roam v1 extensions, React, Elanor, TypeScript SDK, Node test runner, Bun.

---

## File Map

Paths below use `event-center/adapters/pi-roam/` as the base.

- Create `routines.ts` (shared remote and DTOs), `routines.server.ts` (authorized aggregation and actions), `tests/routines.test.ts`.
- Modify `server.ts`, `settings.server.ts` for runtime observations and non-provisioning lookup. Reuse `github.server.ts`.
- Modify `../../sdk/typescript/src/consumer.ts`, `client.ts` and `stream.ts` in that SDK directory as needed. Test in `../../sdk/typescript/tests/stream.test.ts`.
- Modify `web.tsx`, `messages.ts`, `plugin.json` as required. Create `routines-panel.tsx`, `routines.module.css`, `tests/routines.test.tsx`. Update `README.md`.

## Seams

- EventConsumer.run: report actual transport changes, not UI layout.
- EventCenterRoutines remote: test session isolation, safe reads and writes, not pixels.
- SessionParts / rendered panel: test navigation and state, not upstream availability.
- Browser comparison: verify geometry and interaction against the export, not live GitHub configuration.

## Tasks

Follow the TDD skill. For each step run its command before and after the minimal change. Expect the named missing behavior first, then a pass. Do not bypass failed checks.

### 1. Observe consumption

- [x] Through EventConsumer.run, test idle stream open, EOF and retry, fatal auth, and abort. Add optional status notifications at the real transport boundary. Keep claim, ACK, NACK and provider behavior unchanged. Do not infer connection from a recent delivery.
- [x] Run `(cd ../../sdk/typescript && bun test tests/stream.test.ts)` for each cycle.

### 2. Read the current session

- [x] Exercise EventCenterRoutines.list with a reader and an unknown session. Deny unauthorized access; return an empty list without provisioning for an authorized unbound session. Distinguish missing configuration and API failure.
- [x] Test two consumers sharing one source. Filter and paginate by consumer. Derive current status from the active runner, discard stale observations on configuration changes. Load source, effective filters, excluded actors, delivery summary and failure state. Return safe fields only.
- [x] Run `node --import @earendil-works/pi-roam/v1/testing/register --test --test-force-exit tests/routines.test.ts` for each cycle.

### 3. Inspect and control a subscription

- [x] Test detail, check and recent delivery records. Verify source identity and registration using a read-only GitHub lookup when possible. Never report success on missing evidence. Show event type, receipt and ACK times when known, attempts and safe errors. Do not treat ACK as agent completion.
- [x] Test editor vs reader, missing and foreign IDs. Recheck ownership on every call. PATCH only enabled or DELETE only the owned subscription. Never pause or delete the source. No global credential or payload in the page.
- [x] Repeat the Task 2 command per behavior.

### 4. Present the session panel

- [x] Test opening a single Routines sidePart, list refresh, independent switches, failure and empty states. Use the native kit, semantic tokens and en/zh messages. Refresh active data without creating another consumer or stream. Disable duplicate submissions and handle failures.
- [x] Test detail, check, recent activity, failed delivery, technical IDs and filters, back navigation, cancel and confirm removal. Never show action success before the server accepts it. Keep the view scoped to the active session.
- [x] Run `node --import @earendil-works/pi-roam/v1/testing/page --test --test-force-exit tests/routines.test.tsx` per behavior.

## Final Validation

- [x] From the adapter run `bun run check:plugin`, `bun run test:plugin`, `(cd ../../sdk/typescript && bun test)` and `git diff --check`. Check resolved Pi Roam versions. Report baseline failures separately.
- [x] Compare the actual component with the HTML below using identical representative test data in a browser. Inspect light and dark, narrow (320/375) and wide (817/1024), list, details and failure/empty states. Check 48 px header, 30 px controls, status shapes, 15 px lane, 11 px cards, 8 px gaps, 12–14 px inset, native switch, actual text hierarchy, detail collapse at 640 px and no horizontal overflow. Exclude prototype controls. Document deviations, fix material differences and repeat.
- [x] Review the changed implementation against the seams and inspect authorization, ownership, partial failures and real data paths. Commit only scoped files locally.

## Failure Behavior

Keep unknown, disconnected, stale, paused and no events distinct. Never assume a webhook is active from SSE alone. A failed detail lookup must not mutate data. Show retryable feedback and preserve the last confirmed toggle state.

## Privacy and Security

Use the host's authenticated session access. Never trust a client-selected consumer, expose Vault values, webhook URLs, secrets, lease tokens, raw errors or unrelated events. No live test mutations.

## Rollout Notes

No migration or installation changes. Do not publish, push, reload the running plugin or alter credentials. Exclude repair, replay, instructions, scheduling and global controls.

## Risks and Mitigations

An idle stream is not evidence of failure. A source may be shared. Prefer explicit unverified state to guesses. Use host controls even when their fonts or metrics differ slightly from the standalone preview.

**Open Questions:** None.

## Acceptance record

- The SDK passed 32 tests and its type check. The Pi Roam plugin check found no issues. The adapter passed 19 server tests and 23 page tests. The type check now includes TSX. It still reports the three pre-existing errors in `availability.server.ts`, `settings.server.ts` and `tests/provider.test.ts`.
- The Go and PostgreSQL test in `tests/go-e2e.test.ts` used the Pi test host and a local GitHub endpoint. It verified the real session subscription, registration check, ACK history, pause and removal. The shared source and board subscription stayed active.
- The session remote publishes stream changes through Chord, without a second consumer or polling. Subscription and delivery details update on navigation or refresh. Summaries use the newest 50 deliveries; details show up to 20. A separate query detects dead letters.
- Edge rendered the exported HTML and the React view with equivalent fixture data, actual Elanor controls and the Earendil stylesheet. This was an isolated component check, not a reload of the installed plugin. At 320 and 375 px the first card was 104 px high in both renders. At 817 and 1024 px it was 108 px. The header, header buttons, switches and status marks matched at 48, 30, 32 × 24 and 13 px respectively. No horizontal page overflow occurred.
- The detail panel stacks at 640 px and below. The implementation adds queue and deletion warnings, omits the prototype footer and shows real event types rather than invented issue numbers. These changes can affect text wrapping and section heights.

Side-by-side captures (reference on the left, component on the right): [light list](routines-list-comparison.png) and [dark detail](routines-detail-comparison.png).

## Widget v2 — standalone HTML

Save the fenced block verbatim as `routines.html` to inspect the reference offline. Do not include this script in production.

```html
<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Routines</title>
<style>:root {
color-scheme: light dark;
--primitive-color-black: oklch(17.76% 0 0);
--primitive-color-cerulian-blue-300: oklch(74.2% 0.077 231.49);
--primitive-color-cerulian-blue-400: oklch(65.56% 0.0959 231.49);
--primitive-color-cerulian-blue-500: oklch(56.88% 0.0921 231.49);
--primitive-color-cerulian-blue-600: oklch(48.15% 0.075 231.49);
--primitive-color-coral-red-300: oklch(74.2% 0.1087 25);
--primitive-color-coral-red-600: oklch(48.15% 0.1571 25);
--primitive-color-cream-yellow-200: oklch(82.81% 0.1101 82.36);
--primitive-color-cream-yellow-600: oklch(48.15% 0.0971 82.36);
--primitive-color-graphite-10: oklch(99.14% 0 0);
--primitive-color-graphite-60: oklch(94.85% 0 0);
--primitive-color-graphite-100: oklch(91.41% 0 0);
--primitive-color-graphite-300: oklch(74.2% 0 0);
--primitive-color-graphite-400: oklch(65.56% 0 0);
--primitive-color-graphite-500: oklch(56.88% 0 0);
--primitive-color-graphite-600: oklch(48.15% 0 0);
--primitive-color-graphite-700: oklch(39.29% 0 0);
--primitive-color-graphite-800: oklch(30.15% 0 0);
--primitive-color-graphite-880: oklch(22.27% 0 0);
--primitive-color-turquoise-green-300: oklch(74.2% 0.0946 158.68);
--primitive-color-turquoise-green-600: oklch(48.15% 0.0826 158.68);
--primitive-color-white: oklch(97.31% 0 0);
--primitive-cubic-bezier-ease-out: cubic-bezier(0, 0, 0.58, 1);
--primitive-cubic-bezier-ease-out-cubic: cubic-bezier(0.33, 1, 0.68, 1);
--primitive-dimension-50: 0.125rem;
--primitive-dimension-75: 0.1875rem;
--primitive-dimension-200: 0.5rem;
--primitive-dimension-300: 0.75rem;
--primitive-dimension-400: 1rem;
--primitive-dimension-600: 1.5rem;
--primitive-dimension-800: 2rem;
--primitive-dimension-19200: 48rem;
--primitive-dimension-font-size-200: 0.75rem;
--primitive-dimension-font-size-300: 0.875rem;
--primitive-dimension-font-size-700: 1.5rem;
--primitive-dimension-radius-200: 0.375rem;
--primitive-dimension-radius-full: 100rem;
--primitive-duration-0: 0ms;
--primitive-duration-150: 150ms;
--primitive-duration-200: 200ms;
--primitive-font-family-mono: "Niphra Mono", "SFMono-Regular", ui-monospace, "Menlo", "Monaco", "Consolas", monospace;
--primitive-font-family-serif: "Niphra Serif", "Niphra Serif Fallback", "Georgia", serif;
--primitive-font-weight-400: 400;
--primitive-font-weight-500: 500;
--primitive-font-weight-550: 550;
--primitive-number-layer-below: -1;
--primitive-number-line-height-200: 1.333333;
--primitive-number-line-height-300: 1.428571;
--primitive-number-line-height-700: 1.333333;
--primitive-number-opacity-400: 0.4;
--semantic-color-background-canvas: var(--primitive-color-graphite-10);
--semantic-color-background-fill-secondary: var(--primitive-color-graphite-60);
--semantic-color-background-fill-selected: var(--primitive-color-cerulian-blue-500);
--semantic-color-background-switch: var(--primitive-color-graphite-500);
--semantic-color-background-switch-knob: var(--primitive-color-white);
--semantic-color-background-switch-selected: var(--semantic-color-background-fill-selected);
--semantic-color-border-edge: oklch(17.76% 0 0 / 0.1);
--semantic-color-border-information: var(--primitive-color-cerulian-blue-500);
--semantic-color-border-secondary: var(--primitive-color-graphite-100);
--semantic-color-focus-halo: oklch(56.88% 0.0921 231.49 / 0.35);
--semantic-color-text-link: var(--primitive-color-cerulian-blue-600);
--semantic-color-text-negative: var(--primitive-color-coral-red-600);
--semantic-color-text-on-secondary-fill-warning: var(--primitive-color-cream-yellow-600);
--semantic-color-text-positive: var(--primitive-color-turquoise-green-600);
--semantic-color-text-primary: var(--primitive-color-black);
--semantic-color-text-secondary: var(--primitive-color-graphite-600);
--semantic-dimension-border-width-focus-halo: var(--primitive-dimension-75);
--semantic-dimension-radius-full: var(--primitive-dimension-radius-full);
--semantic-dimension-radius-medium: var(--primitive-dimension-radius-200);
--semantic-dimension-size-max-width-content-medium: var(--primitive-dimension-19200);
--semantic-dimension-size-medium: var(--primitive-dimension-800);
--semantic-dimension-size-small: var(--primitive-dimension-600);
--semantic-dimension-size-x-small: var(--primitive-dimension-400);
--semantic-dimension-space-gap-small: var(--primitive-dimension-200);
--semantic-dimension-space-padding-large: var(--primitive-dimension-300);
--semantic-dimension-space-padding-xx-small: var(--primitive-dimension-50);
--semantic-dimension-space-padding-xxx-large: var(--primitive-dimension-800);
--semantic-font-family-code: var(--primitive-font-family-mono);
--semantic-font-family-ui: var(--primitive-font-family-serif);
--semantic-number-layer-background: var(--primitive-number-layer-below);
--semantic-number-opacity-disabled: var(--primitive-number-opacity-400);
--semantic-transition-feedback: var(--semantic-transition-feedback-duration) var(--semantic-transition-feedback-delay) var(--semantic-transition-feedback-timing-function);
--semantic-transition-feedback-delay: var(--primitive-duration-0);
--semantic-transition-feedback-duration: var(--primitive-duration-150);
--semantic-transition-feedback-timing-function: var(--primitive-cubic-bezier-ease-out);
--semantic-transition-movement-indicator: var(--semantic-transition-movement-indicator-duration) var(--semantic-transition-movement-indicator-delay) var(--semantic-transition-movement-indicator-timing-function);
--semantic-transition-movement-indicator-delay: var(--primitive-duration-0);
--semantic-transition-movement-indicator-duration: var(--primitive-duration-200);
--semantic-transition-movement-indicator-timing-function: var(--primitive-cubic-bezier-ease-out-cubic);
--semantic-typography-code-secondary: var(--semantic-typography-code-secondary-font-weight) var(--semantic-typography-code-secondary-font-size)/var(--semantic-typography-code-secondary-line-height) var(--semantic-typography-code-secondary-font-family);
--semantic-typography-code-secondary-font-family: var(--semantic-font-family-code);
--semantic-typography-code-secondary-font-size: var(--primitive-dimension-font-size-300);
--semantic-typography-code-secondary-font-weight: var(--primitive-font-weight-400);
--semantic-typography-code-secondary-line-height: var(--primitive-number-line-height-300);
--semantic-typography-heading-app-4: var(--semantic-typography-heading-app-4-font-weight) var(--semantic-typography-heading-app-4-font-size)/var(--semantic-typography-heading-app-4-line-height) var(--semantic-typography-heading-app-4-font-family);
--semantic-typography-heading-app-4-font-family: var(--semantic-font-family-ui);
--semantic-typography-heading-app-4-font-size: var(--primitive-dimension-font-size-700);
--semantic-typography-heading-app-4-font-weight: var(--primitive-font-weight-550);
--semantic-typography-heading-app-4-line-height: var(--primitive-number-line-height-700);
--semantic-typography-ui-label-font-weight: var(--primitive-font-weight-550);
--semantic-typography-ui-secondary: var(--semantic-typography-ui-secondary-font-weight) var(--semantic-typography-ui-secondary-font-size)/var(--semantic-typography-ui-secondary-line-height) var(--semantic-typography-ui-secondary-font-family);
--semantic-typography-ui-secondary-font-family: var(--semantic-font-family-ui);
--semantic-typography-ui-secondary-font-size: var(--primitive-dimension-font-size-300);
--semantic-typography-ui-secondary-font-weight: var(--primitive-font-weight-500);
--semantic-typography-ui-secondary-line-height: var(--primitive-number-line-height-300);
--semantic-typography-ui-tertiary: var(--semantic-typography-ui-tertiary-font-weight) var(--semantic-typography-ui-tertiary-font-size)/var(--semantic-typography-ui-tertiary-line-height) var(--semantic-typography-ui-tertiary-font-family);
--semantic-typography-ui-tertiary-font-family: var(--semantic-font-family-ui);
--semantic-typography-ui-tertiary-font-size: var(--primitive-dimension-font-size-200);
--semantic-typography-ui-tertiary-font-weight: var(--primitive-font-weight-550);
--semantic-typography-ui-tertiary-line-height: var(--primitive-number-line-height-200);
}
:root[data-color-scheme="light"] {
color-scheme: light;
}
@media (prefers-color-scheme: dark) {
:root:not([data-color-scheme]) {
color-scheme: dark;
--semantic-color-background-canvas: var(--primitive-color-graphite-880);
--semantic-color-background-fill-secondary: var(--primitive-color-graphite-800);
--semantic-color-background-fill-selected: var(--primitive-color-cerulian-blue-500);
--semantic-color-background-switch: var(--primitive-color-graphite-400);
--semantic-color-background-switch-knob: var(--primitive-color-black);
--semantic-color-background-switch-selected: var(--semantic-color-background-fill-selected);
--semantic-color-border-edge: oklch(97.31% 0 0 / 0.12);
--semantic-color-border-information: var(--primitive-color-cerulian-blue-400);
--semantic-color-border-secondary: var(--primitive-color-graphite-700);
--semantic-color-focus-halo: oklch(65.56% 0.0959 231.49 / 0.5);
--semantic-color-text-link: var(--primitive-color-cerulian-blue-300);
--semantic-color-text-negative: var(--primitive-color-coral-red-300);
--semantic-color-text-on-secondary-fill-warning: var(--primitive-color-cream-yellow-200);
--semantic-color-text-positive: var(--primitive-color-turquoise-green-300);
--semantic-color-text-primary: var(--primitive-color-white);
--semantic-color-text-secondary: var(--primitive-color-graphite-300);
}
}
:root[data-color-scheme="dark"] {
color-scheme: dark;
--semantic-color-background-canvas: var(--primitive-color-graphite-880);
--semantic-color-background-fill-secondary: var(--primitive-color-graphite-800);
--semantic-color-background-fill-selected: var(--primitive-color-cerulian-blue-500);
--semantic-color-background-switch: var(--primitive-color-graphite-400);
--semantic-color-background-switch-knob: var(--primitive-color-black);
--semantic-color-background-switch-selected: var(--semantic-color-background-fill-selected);
--semantic-color-border-edge: oklch(97.31% 0 0 / 0.12);
--semantic-color-border-information: var(--primitive-color-cerulian-blue-400);
--semantic-color-border-secondary: var(--primitive-color-graphite-700);
--semantic-color-focus-halo: oklch(65.56% 0.0959 231.49 / 0.5);
--semantic-color-text-link: var(--primitive-color-cerulian-blue-300);
--semantic-color-text-negative: var(--primitive-color-coral-red-300);
--semantic-color-text-on-secondary-fill-warning: var(--primitive-color-cream-yellow-200);
--semantic-color-text-positive: var(--primitive-color-turquoise-green-300);
--semantic-color-text-primary: var(--primitive-color-white);
--semantic-color-text-secondary: var(--primitive-color-graphite-300);
}
[data-text-context="ui"] {
}
[data-text-context="prose"] {
}
@media (prefers-reduced-motion: reduce) {
:root {
--semantic-transition-movement-indicator: var(--semantic-transition-movement-indicator-duration) var(--semantic-transition-movement-indicator-delay) var(--semantic-transition-movement-indicator-timing-function);
--semantic-transition-movement-indicator-delay: var(--primitive-duration-0);
--semantic-transition-movement-indicator-duration: var(--primitive-duration-0);
--semantic-transition-movement-indicator-timing-function: var(--primitive-cubic-bezier-ease-out-cubic);
}
}

*{box-sizing:border-box}
:root{--bg:var(--semantic-color-background-canvas);--sub:var(--semantic-color-text-secondary);--edge:var(--semantic-color-border-edge);--fill:var(--semantic-color-background-fill-secondary);--link:var(--semantic-color-text-link);--neg:var(--semantic-color-text-negative);--gap:var(--semantic-dimension-space-gap-small);--pad:clamp(var(--semantic-dimension-space-padding-large),2.2vw,var(--semantic-dimension-space-padding-xxx-large))}
body{margin:0;background:var(--bg);color:var(--semantic-color-text-primary);font:var(--semantic-typography-ui-secondary);font-variant-numeric:tabular-nums}
main{max-width:var(--semantic-dimension-size-max-width-content-medium);margin:auto;min-width:0;padding-bottom:16px}
button,select{font:inherit;font-variant-numeric:tabular-nums;color:inherit;background:none;border:0;cursor:pointer;padding:0;text-align:left;transition:background var(--semantic-transition-feedback)}
button:hover{background:var(--fill)}button:focus-visible,select:focus-visible{outline:2px solid var(--semantic-color-border-information);outline-offset:-2px}
svg{width:18px;height:18px;fill:currentColor;flex:none;color:var(--sub)}
header,.row,.note,footer,.ico,.status,.summary,.meta,.line,h2{display:flex;align-items:center;gap:var(--gap)}
header{height:48px;border-bottom:1px solid var(--edge);padding:0 var(--pad);background:var(--bg);position:sticky;top:0;z-index:2}
h1{font:var(--semantic-typography-ui-secondary);font-weight:600;margin:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ico{width:30px;height:30px;flex:none;justify-content:center;border-radius:var(--semantic-dimension-radius-medium)}
.content{padding:var(--pad)}.spacer{flex:1}
h2{font-size:15px;line-height:1.4;font-weight:600;margin:24px 0 8px}.content>h2:first-child{margin-top:0}
small,.note,footer,.value,.meta,.summary,.status,.count{font:var(--semantic-typography-ui-tertiary);font-variant-numeric:tabular-nums;color:var(--sub);line-height:1.4}
.note{margin-top:12px;line-height:1.6;overflow-wrap:anywhere}.content>.note:first-child{margin:0 0 12px}
.status,.count{border-radius:9999px;padding:3px 8px;gap:4px;white-space:nowrap;background:var(--fill);font-weight:var(--semantic-typography-ui-label-font-weight)}
.status{display:inline-flex;background:color-mix(in oklch,currentColor 11%,transparent)}
.ok{color:var(--semantic-color-text-positive)}.warn{color:var(--semantic-color-text-on-secondary-fill-warning)}.bad,.danger{color:var(--neg)}.muted{color:var(--sub)}
.mark{width:13px;height:13px;display:inline-grid;place-items:center;border-radius:50%;flex:none;border:2px solid currentColor}.ok .mark{background:currentColor;border:0}.mark svg{width:12px;height:12px;color:var(--bg)}.muted .mark{border-style:dotted}.bad .mark{border:0}.bad .mark svg{width:13px;height:13px;color:inherit}
.summary{margin:0 0 12px;gap:8px;flex-wrap:wrap}.summary b{color:var(--semantic-color-text-primary);font-weight:600}
.lane{background:var(--fill);border-radius:15px;padding:10px;display:grid;gap:8px;grid-template-columns:minmax(0,1fr)}
.card,.list{background:var(--bg);border:1px solid var(--edge);border-radius:11px;min-width:0;position:relative}
.card:hover{border-color:var(--semantic-color-border-secondary)}.card:focus-within{border-color:var(--semantic-color-border-information)}
.entry{display:grid;width:100%;padding:14px;gap:8px;border-radius:10px}.entry:hover{background:color-mix(in oklch,var(--link) 4%,transparent)}
.line{padding-right:44px;min-width:0}.line b{font-size:15px;line-height:1.4;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.preview{font-size:13px;line-height:1.4;white-space:nowrap;text-overflow:ellipsis;overflow:hidden;color:var(--sub)}
.meta{gap:8px;min-width:0}.age{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.meta>svg{margin-left:auto;width:16px;height:16px}
.slot{position:absolute;right:10px;top:4px;width:40px;height:40px;display:grid;place-items:center}
.list{border-radius:12px}.item{position:relative}.item+.item{border-top:1px solid var(--edge)}
.row{width:100%;min-height:40px;padding:10px 12px;border-radius:8px}.body{flex:1;min-width:0;overflow-wrap:anywhere}.title{display:block;overflow-wrap:anywhere}small{display:block;margin-top:4px}.value{max-width:60%;overflow-wrap:anywhere;text-align:right}.action{color:var(--link)}.action svg,.bad svg,.warn svg{color:inherit}.danger{color:var(--neg)}.alert{padding:8px 12px;border-radius:8px;color:var(--neg);background:color-mix(in oklch,currentColor 10%,transparent);margin-bottom:12px;font-size:13px}
footer{border-top:1px solid var(--edge);margin:8px var(--pad) 0;padding:12px 0 0;flex-wrap:wrap}footer button,select{color:var(--link);padding:0 8px;height:30px;border-radius:8px}select{border:1px solid var(--semantic-color-border-secondary)}option{color:var(--semantic-color-text-primary);background:var(--bg)}footer button{margin-left:auto}
.mono{font:var(--semantic-typography-code-secondary);overflow-wrap:anywhere;user-select:all}
.empty{display:grid;justify-items:center;align-content:center;gap:16px;text-align:center;min-height:calc(100dvh - 190px);max-width:360px;margin:auto;padding-bottom:6%;color:var(--sub)}
.empty svg{width:44px;height:44px;padding:11px;border-radius:12px;color:var(--link);background:color-mix(in oklch,currentColor 12%,transparent)}.empty b{font:var(--semantic-typography-heading-app-4);color:var(--semantic-color-text-primary)}.empty p{margin:0;font-size:14px;line-height:1.7}
.detailTitle{font-size:clamp(22px,2.4vw,28px);line-height:1.3;letter-spacing:-.02em;font-weight:600;margin:0 0 12px;overflow-wrap:anywhere}
.detailGrid{display:grid;grid-template-columns:minmax(0,1fr) clamp(180px,28vw,240px);gap:24px}.detailGrid aside h2:first-child{margin-top:0}
@media(max-width:640px){:root{--pad:12px}.detailGrid{display:flex;flex-direction:column;gap:20px}.entry{padding:12px}.slot{top:2px}.row{padding:10px}.meta{gap:5px}.detailGrid aside{order:0}}
@media(pointer:coarse){.row{min-height:48px}}

.native-root{align-items:center;background:transparent;block-size:var(--semantic-dimension-size-small);border:0;border-radius:var(--semantic-dimension-radius-full);box-sizing:border-box;cursor:pointer;display:inline-flex;flex:none;inline-size:var(--semantic-dimension-size-medium);isolation:isolate;padding:0;position:relative;touch-action:manipulation}.native-root:before{background:var(--semantic-color-background-switch);block-size:var(--semantic-dimension-size-x-small);border-radius:inherit;content:"";inline-size:var(--semantic-dimension-size-medium);inset-inline-start:0;position:absolute;z-index:var(--semantic-number-layer-background)}.native-root[data-checked]:before{background:var(--semantic-color-background-switch-selected)}.native-root:focus-visible{outline:0}.native-root:focus-visible:before{outline:var(--semantic-dimension-border-width-focus-halo) solid var(--semantic-color-focus-halo);outline-offset:0}.native-root[data-disabled]{cursor:not-allowed;opacity:var(--semantic-number-opacity-disabled)}.native-thumb{background:var(--semantic-color-background-switch-knob);block-size:calc(var(--semantic-dimension-size-x-small) - var(--semantic-dimension-space-padding-xx-small)*2);border-radius:var(--semantic-dimension-radius-full);inline-size:calc(var(--semantic-dimension-size-x-small) - var(--semantic-dimension-space-padding-xx-small)*2);inset-inline-start:var(--semantic-dimension-space-padding-xx-small);position:absolute}.native-root[data-checked] .native-thumb{inset-inline-start:calc(var(--semantic-dimension-space-padding-xx-small) + var(--semantic-dimension-size-medium) - var(--semantic-dimension-size-x-small))}.native-root:before{transition:background-color var(--semantic-transition-feedback)}.native-thumb{transition:inset-inline-start var(--semantic-transition-movement-indicator)}</style>
<main><section id="panel"></section><footer><span>原型 · 示例数据</span><select id="scenario" aria-label="预览场景"><option value="normal">默认场景</option><option value="retry">连接重试</option><option value="offline">连接中断</option><option value="empty">暂无订阅</option><option value="setup">未配置</option></select><button data-a="reset">重置</button></footer></main>
<script>
// Google Material Symbols, renamed and repackaged by Elanor. Apache-2.0. https://www.apache.org/licenses/LICENSE-2.0
const paths={"code":"M336-240 96-480l240-240 51 51-189 189 189 189-51 51Zm288 0-51-51 189-189-189-189 51-51 240 240-240 240Z","link":"M432-288H288q-79.68 0-135.84-56.23Q96-400.45 96-480.23 96-560 152.16-616q56.16-56 135.84-56h144v72H288q-50 0-85 35t-35 85q0 50 35 85t85 35h144v72Zm-96-156v-72h288v72H336Zm192 156v-72h144q50 0 85-35t35-85q0-50-35-85t-85-35H528v-72h144q79.68 0 135.84 56.23 56.16 56.22 56.16 136Q864-400 807.84-344 751.68-288 672-288H528Z","history":"M480-144q-140 0-238-98t-98-238h72q0 109 77.5 186.5T480-216q109 0 186.5-77.5T744-480q0-109-77.5-186.5T480-744q-62 0-114.55 25.6Q312.91-692.8 277-648h107v72H144v-240h72v130q46-60 114.5-95T480-816q70 0 131.13 26.6 61.14 26.6 106.4 71.87 45.27 45.26 71.87 106.4Q816-550 816-480t-26.6 131.13q-26.6 61.14-71.87 106.4-45.26 45.27-106.4 71.87Q550-144 480-144Zm100-200L444-480v-192h72v162l115 115-51 51Z","cloud-sync":"M216-192v-72h74q-45-40-71.5-95.67Q192-415.35 192-480q0-100.52 61-177.26T408-758v75q-63 23-103.5 77.5T264-480q0 48.41 19.5 89.21Q303-350 336-321v-63h72v192H216Zm420 0q-45 0-76.5-31.5T528-300q0-45 31.5-76.5T636-408q14-31 44.4-51.5t68.51-20.5Q797-480 832-449t41 77q36 1 61.5 27.5t25.5 62.88q0 37.27-26.1 63.44Q907.8-192 870-192H636Zm55-336q-8-33-25.1-61.14Q648.8-617.29 624-639v63h-72v-192h192v72h-74q36 32 60.5 74.5T764-528h-73Zm-55 264h234q8 0 13-5t5-13q0-8-5.7-13t-13.3-5h-68v-55q0-21.96-15.53-37.48Q769.94-408 747.97-408T711-392.48q-15 15.52-15 37.48v19h-60q-15.3 0-25.65 10.29Q600-315.42 600-300.21t10.35 25.71Q620.7-264 636-264Zm108-72Z","check":"M389-267 195-460l51-52 143 143 325-324 51 51-376 375Z","warning":"m48-144 432-720 432 720H48Zm127-72h610L480-724 175-216Zm304.79-48q15.21 0 25.71-10.29t10.5-25.5q0-15.21-10.29-25.71t-25.5-10.5q-15.21 0-25.71 10.29t-10.5 25.5q0 15.21 10.29 25.71t25.5 10.5ZM444-384h72v-192h-72v192Zm36-86Z","arrow-back":"m330-444 201 201-51 51-288-288 288-288 51 51-201 201h438v72H330Z","refresh":"M480-192q-120 0-204-84t-84-204q0-120 84-204t204-84q65 0 120.5 27t95.5 72v-99h72v240H528v-72h131q-29-44-76-70t-103-26q-90 0-153 63t-63 153q0 90 63 153t153 63q84 0 144-55.5T693-456h74q-9 112-91 188t-196 76Z","chevron-right":"M522-480 333-669l51-51 240 240-240 240-51-51 189-189Z","delete":"M312-144q-29.7 0-50.85-21.15Q240-186.3 240-216v-480h-48v-72h192v-48h192v48h192v72h-48v479.57Q720-186 698.85-165T648-144H312Zm336-552H312v480h336v-480ZM384-288h72v-336h-72v336Zm120 0h72v-336h-72v336ZM312-696v480-480Z","error":"M479.79-288q15.21 0 25.71-10.29t10.5-25.5q0-15.21-10.29-25.71t-25.5-10.5q-15.21 0-25.71 10.29t-10.5 25.5q0 15.21 10.29 25.71t25.5 10.5ZM444-432h72v-240h-72v240Zm36.28 336Q401-96 331-126t-122.5-82.5Q156-261 126-330.96t-30-149.5Q96-560 126-629.5q30-69.5 82.5-122T330.96-834q69.96-30 149.5-30t149.04 30q69.5 30 122 82.5T834-629.28q30 69.73 30 149Q864-401 834-331t-82.5 122.5Q699-156 629.28-126q-69.73 30-149 30Zm-.28-72q130 0 221-91t91-221q0-130-91-221t-221-91q-130 0-221 91t-91 221q0 130 91 221t221 91Zm0-312Z"};
const icon=n=>'<svg aria-hidden="true" viewBox="0 -960 960 960"><path d="'+paths[n]+'"/></svg>';
const samples=[
{n:'pi-x-ide',repo:'balaenis/pi-x-ide',on:true,types:['github.issue.opened','github.pull_request.*'],events:'Issue 新建 · PR 全部操作',age:'3 分钟前投递',logs:[['PR #128 · 新建','3 分钟前','github.pull_request.opened','14:32:04','14:32:06'],['Issue #127 · 新建','1 小时前','github.issue.opened','13:35:12','13:35:13'],['PR #126 · 关闭','2 小时前','github.pull_request.closed','12:35:00','12:35:01']]},
{n:'langnext-app',repo:'balaenis/langnext-app',on:true,types:['github.issue.opened','github.pull_request.*'],events:'Issue 新建 · PR 全部操作',age:'尚无投递',logs:[]},
{n:'facebook/react',repo:'facebook/react',on:true,types:['github.release.published'],events:'版本发布 · 每 15 分钟轮询',age:'12 分钟前',logs:[['版本发布 · v19.x','12 分钟前','github.release.published','14:23:00',null]]},
{n:'部署通知',repo:'Production',on:false,types:['deploy.succeeded'],events:'Webhook · 部署成功',age:'昨天投递',logs:[['部署成功','昨天','deploy.succeeded','昨天 09:31:10','昨天 09:31:11']]}];
let rows,id=-1,view='list',scene='normal',idx=0,stamp='',feedback='',verified=false;
const panel=document.querySelector('#panel'),picker=document.querySelector('#scenario');
function reset(s){scene=s;picker.value=s;rows=['empty','setup'].includes(s)?[]:samples.map((r,i)=>({...r,i}));id=-1;view='list';feedback=stamp='';verified=false;draw()}
const signal=()=>scene==='retry'?['重连中','warn']:scene==='offline'?['连接中断','bad']:['已连接','ok'];
const health=r=>!r.on?['已暂停','muted']:scene!=='normal'?signal():r.i===2?['投递失败','bad']:['监听中','ok'];
const dot=([v,c])=>'<span class="status '+c+'"><i class="mark">'+(c==='ok'?icon('check'):c==='bad'?icon('error'):'')+'</i>'+v+'</span>';
const ib=(a,n,t)=>'<button class="ico" data-a="'+a+'" aria-label="'+t+'" title="'+t+'">'+icon(n)+'</button>';
const head=(t,back='')=>'<header>'+(back?ib(back,'arrow-back','返回'):icon('cloud-sync'))+'<h1>'+t+'</h1>'+(!back&&rows.length?dot(signal()):'')+'<span class="spacer"></span>'+ib('refresh','refresh','刷新')+'</header>';
const note=t=>'<div class="note">'+t+'</div>';
const group=(h,body)=>(h?'<h2>'+h+'</h2>':'')+'<div class="list">'+body+'</div>';
const item=s=>'<div class="item">'+s+'</div>';
const label=(l,d='')=>'<span class="body"><span class="title">'+l+'</span>'+(d?'<small>'+d+'</small>':'')+'</span>';
function row(l,v='',d='',a='',n=''){let tag=a?'button':'div';return item('<'+tag+' class="row" '+(a?'data-a="'+a+'"':'')+'>'+(n?icon(n):'')+label(l,d)+'<span class="value">'+v+'</span>'+(a?icon('chevron-right'):'')+'</'+tag+'>')}
const act=(a,l,n='',bad=false)=>item('<button class="row action '+(bad?'danger':'')+'" data-a="'+a+'">'+(n?icon(n):'')+l+'</button>');
function sw(r,full=false){
const toggle='<button type="button" class="native-root" role="switch" aria-label="启用 '+r.n+'" aria-checked="'+r.on+'" '+(r.on?'data-checked':'')+' data-a="toggle:'+r.i+'"><span class="native-thumb"></span></button>';
if(full)return item('<div class="row">启用订阅<span class="spacer"></span>'+toggle+'</div>');
return '<article class="card"><button class="entry" data-a="open:'+r.i+'"><span class="line">'+icon(['code','code','history','link'][r.i])+'<b>'+r.n+'</b></span><span class="preview">'+r.events+'</span><span class="meta">'+dot(health(r))+'<span class="age">'+r.age+'</span>'+icon('chevron-right')+'</span></button><div class="slot">'+toggle+'</div></article>'}
function list(){
let on=rows.filter(r=>r.on).length,setup=scene==='setup';
if(!rows.length)return head('Routines')+'<div class="empty">'+icon('cloud-sync')+'<b>'+(setup?'尚未配置 Event Center':'当前会话没有订阅')+'</b><p>'+(setup?'请联系 Pi 所有者，在设置中连接 Event Center。':'会话订阅事件后，来源、连接状态和最近投递将显示在这里。')+'</p></div>';
return head('Routines')+
(scene==='retry'?note('事件流正在自动重连，订阅仍保持启用。'):scene==='offline'?'<div class="alert" role="alert">消费连接已停止，请检查 Event Center 凭据。</div>':'')+
'<div class="summary"><b>当前会话</b><span class="count">'+rows.length+'</span><span class="spacer"></span>'+on+' 已启用 · '+(rows.length-on)+' 已暂停</div>'+
'<section class="lane">'+rows.map(r=>sw(r)).join('')+'</section>'+
(rows.some(r=>r.i===2)?group('需要关注',row('facebook/react','查看','1 条投递已用尽重试次数','failed','warning')):'')+
note('开关只影响当前会话，不会暂停共享事件源。')}
function detail(r){let gh=r.i<2,fail=r.i===2,last=r.logs[0];return head('订阅详情','list')+'<div class="detailTitle">'+r.n+'</div>'+note(r.repo)+'<div style="height:16px"></div><div class="detailGrid"><div>'+group('',sw(r,true)+row('运行状态',dot(health(r)))+row('触发方式',gh?'GitHub Webhook':fail?'每 15 分钟轮询':'Webhook')+row('最近接收',last?last[1]:'暂无')+row('最近成功投递',last&&last[4]?last[1]:'暂无'))+
group('本会话订阅',r.types.map((t,j)=>row(gh?['Issue · 新建','PR · 全部操作'][j]:fail?'版本发布':'部署成功','','<span class="mono">'+t+'</span>')).join('')+row('排除的用户','无'))+
'</div><aside>'+group('连接诊断',(gh?row('GitHub Webhook',verified?'已核验':'未核验',verified?'已注册：issues、pull_request、release、ping':'尚未读取 GitHub 的注册配置'):'')+row('事件源','正常')+row('订阅',r.on?'已启用':'已暂停')+row('Consumer','可用')+row('事件流 · SSE',dot(signal()))+act('check','检查连接','refresh'))+
(feedback?note(feedback):'')+
'</aside></div>'+group('最近投递',r.logs.length?r.logs.map((l,i)=>row(l[0],l[1],l[4]?'会话已接收':'<span class="bad">投递失败 · 已停止重试</span>','log:'+i,l[4]?'check':'error')).join(''):row('尚无投递','','没有匹配事件不代表连接异常。'))+
group('管理',row('技术详情','','','tech','code')+act('remove','移除订阅','delete',true))}
function draw(){let r=rows.find(q=>q.i===id),s;if(view==='list')s=list();else if(view==='detail')s=detail(r);else if(view==='tech')s=head('技术详情','detail')+note(r.n)+group('', ['Consumer','Source','Subscription'].map((t,j)=>row(t+' ID','','<span class="mono">demo-'+t.toLowerCase()+'-'+(j?100+r.i:72)+'</span>')).join('')+row('传输方式','SSE')+row('事件过滤器','','<span class="mono">'+JSON.stringify({types:r.types})+'</span>'))+note('点击 ID 文本可选中复制。');else if(view==='log'){let l=r.logs[idx];s=head('投递详情','detail')+note(r.n)+group('',row(l[0],l[4]?'已投递':'<span class="bad">已失败</span>')+row('事件类型','','<span class="mono">'+l[2]+'</span>')+row('接收时间',l[3])+row('会话接收确认',l[4]||'无')+row('尝试次数',l[4]?'1':'5 / 5')+(l[4]?'':row('失败原因','','会话未接受输入，已达到重试上限。')))+note('投递成功只表示会话已接收，不代表 Agent 已完成处理。')}else s=head('移除订阅？','detail')+note('当前会话将不再接收「'+r.n+'」的新事件。共享事件源、Webhook 和其他会话不受影响。')+group('',act('confirm','确认移除','delete',true)+act('detail','取消'));
panel.innerHTML=s.replace('</header>','</header><div class="content">'+(stamp?note(stamp):''))+'</div>'}
function handle(a){let [k,num]=a.split(':'),before=view;feedback='';stamp='';if(k==='reset')return reset('normal');if(k==='toggle'){let r=rows.find(x=>x.i===+num);r.on=!r.on}else if(k==='open'||k==='failed'){id=k==='failed'?2:+num;view=k==='failed'?'log':'detail';idx=0;verified=false}else if(k==='log'){idx=+num;view='log'}else if(k==='refresh')stamp='示例数据已刷新 · '+new Date().toLocaleTimeString();else if(k==='check'){verified=true;feedback='模拟检查完成 · 事件流'+signal()[0]+'。'+(id===2?'历史失败记录仍保留。':'')}else if(k==='confirm'){rows=rows.filter(r=>r.i!==id);view='list';stamp='已移除示例订阅。'}else view=k;draw();if(before!==view){window.scrollTo(0,0)}else if(k==='toggle')panel.querySelector('[data-a="'+a+'"]').focus({preventScroll:true})}
document.addEventListener('click',e=>{let b=e.target.closest('[data-a]');if(b)handle(b.dataset.a)});picker.onchange=()=>reset(picker.value);reset('normal');
</script></html>
```
