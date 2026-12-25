# Implementation Plan

**Goal:** Connect Pi Roam main sessions to Agent Hub through a native push plugin.

**Inputs:** Julian's approved Roam scope, `feat/agent-hub` at `db3472e`, `agent-hub/packages/ext-dsh/src/`, and Pi Roam 1.11.0 `plugins/agent-to-agent/` and `plugins/sessions/contract.ts`.

**Assumptions:** Each session starts with Hub disabled. An authorized owner can enable it and separately keep it listening when closed. Support local folders only. Do not change Pi CLI, MCP, the daemon protocol, or Roam core.

**Architecture:** The server owns one Hub binding per eligible session. It maps authenticated worker calls to Hub requests and delivers incoming messages through `SessionControl.send`. The page uses Chord for settings and peer mentions. It never connects to the daemon.

**Tech Stack:** Pi Roam 1.11.0, Chord, TypeScript, Bun workspaces, Hub SDK, Node 26.15.1 for Roam checks.

---

## File Map

Run commands from `agent-hub/`. The paths below are relative to that directory. New plugin files are relative to `packages/ext-roam/`.

- Create `package.json`, `plugin.json`, `plugin.ts`, `contract.ts`: register the plugin, facets, settings and broker contracts. Use the host's Roam instance. Keep SDK dependencies on the server.
- Create `server.ts`, `sessions.ts`, `bridge.ts`, `broker.ts`: observe sessions, bind clients, deliver inputs and authorize requests.
- Create `worker.ts`, `tools.ts`, `messages.ts`: expose main-agent tools, guidance and external message formatting.
- Create `web.tsx`, `settings.tsx`, `mentions.ts`: expose opt-in controls, peer search, chips and expansion.
- Create `tests/{plugin,sessions,delivery,tools,mentions}.test.ts` for the boundaries below.
- Update `package.json`, `tsconfig.json`, `bun.lock` and `README.md` in `agent-hub/` for checks, workspace dependencies and local setup. Include root facet TS and TSX files in checks. Do not copy dsh host code.

## Seams

1. Roam plugin loader: discover and load the native plugin.
2. Hub agent listing: expose only eligible online sessions and current profiles.
3. Hub delivery to Roam input: place one external input before ACK.
4. Roam tool invocation: execute authorized operations in the caller's room.
5. Roam mention selection: resolve a peer without sending a message.

## Tasks

Use the TDD skill. For each task, run its command before and after each behavior change. First verify the stated failure, then require a pass. Use an isolated temporary Hub home and the real daemon as in `packages/ext-dsh/tests/dsh-bridge.test.ts`. Use Roam's test facilities for host boundaries. Do not add production test modes.

### 1. Load the plugin

**Seam:** Roam plugin loader. **Files:** manifests, `plugin.ts`, `contract.ts`, facet entry points and workspace checks above.

- [ ] Red: the loader cannot discover the Agent Hub plugin. Test the actual package, not a snapshot of manifest fields.
- [ ] Green: register the plugin using the installed Roam plugin docs. Verify server, worker and web resolution without installing into a live profile. Ensure private workspace SDK dependencies resolve. Add `check:roam` to the root scripts and include it in `check` for host validation.

**Validation:** `bun test packages/ext-roam/tests/plugin.test.ts`.

### 2. Register eligible sessions

**Seam:** Hub agent listing. **Files:** `sessions.ts`, `server.ts`, `bridge.ts`, `contract.ts`, `settings.tsx`, `web.tsx`.

- [ ] Red: an enabled, open local session is absent from the room. Test disabled, archived, remote, folderless and unauthorized cases separately.
- [ ] Green: expose owner-only enable and keep-listening switches. Require an eligible main session, enabled and either open, running or explicitly listening. Use the session folder, not server cwd. Register `pi-roam-<sessionId>`, harness `pi`, push mode, normalized room and session title. Track busy/idle and title changes. Reconcile folder changes and unregister on loss of eligibility or shutdown.
- [ ] Repeat for worker sleep, daemon restart and stale HTTP credentials. Keep the binding on the server. Refresh the HTTP client from the current SDK connection.

**Validation:** `bun test packages/ext-roam/tests/sessions.test.ts`.

### 3. Deliver and acknowledge

**Seam:** Hub delivery to Roam input. **Files:** `bridge.ts`, `messages.ts`, `server.ts`.

- [ ] Red: a peer send produces no input. Then test busy queues, failed placement and replay after a lost ACK.
- [ ] Green: send to the main conversation with a stable plugin author, Hub message ID as request ID and `whenBusy: "followUp"`. Include sender, thread, message ID, summary, files, criteria and body. Use the actual Roam reply tool name. ACK only after accepted placement. On failure keep the message unacknowledged. Verify one placement on retry with the same conversation, author and request ID.

**Validation:** `bun test packages/ext-roam/tests/delivery.test.ts`.

### 4. Expose collaboration tools

**Seam:** Roam tool invocation. **Files:** `worker.ts`, `tools.ts`, `broker.ts`, `contract.ts`, `server.ts`.

- [ ] Red: a main agent cannot list its room. Implement and test one operation at a time: `list_agents`, `send`, `reply`, `rename`, `wait`, `blackboard`, `claim`.
- [ ] Green: use native tool switches and main scope. Derive session and room from the authenticated caller. Reject disabled, forged or unauthorized calls. Preserve Hub errors and thread IDs. Prevent duplicate delivery when wait and push race. Explain in the prompt that peer inputs do not grant user permissions.

**Validation:** `bun test packages/ext-roam/tests/tools.test.ts`.

### 5. Select a peer

**Seam:** Roam mention selection. **Files:** `mentions.ts`, `web.tsx`, `worker.ts`, `broker.ts`, `README.md`.

- [ ] Red: a same-room dsh peer is not selectable. Cover duplicate titles, self, offline, other rooms and local Roam peers.
- [ ] Green: use native mention registration, source, chip and expansion. Resolve by stable agent ID. Exclude local Roam peers, not all `pi` clients. Recheck access on expansion. Selecting a peer must not send. Document installation, opt-in, daemon discovery and disable steps.

**Validation:** `bun test packages/ext-roam/tests/mentions.test.ts`.

## Final Validation

Run `bun run check:roam`, `bun run check` and `git diff --check`. Require success. In an isolated host, verify dsh to Roam delivery, busy follow-up, sleep/wake, reply in the same thread, picker selection and disable. Report any unavailable live checks separately. Commit scoped changes locally. Do not push.

## Failure Behavior and Privacy

Fail closed when ownership, folder or caller cannot be verified. Never expose daemon tokens to the page, worker, logs or commits. Keep the rest of Roam usable if Hub stops. Do not install into a live profile, send real user messages or incur model charges without approval.

## Rollout Notes and Risks

Verify host APIs against installed source before coding. The root TypeScript glob currently omits plugin root files and TSX. Verify plugin loading independently of type checking. A new main conversation can change the host's idempotency scope. Test that boundary and report limits. No migration is planned.

**Open Questions:** None for local implementation. Report any host restriction that prevents the proposed behavior before changing scope.
