# agent-hub

`agent-hub` connects local agent harnesses in the same workspace room through one lazy-started background daemon.
This MVP wires Antigravity (`agy`) via MCP, DeepSeek Harness (`dsh`) via a native Cordis push plugin, and Pi Roam via a native
Pi Roam plugin.

## Architecture

- `packages/hub-core` (`@agent-hub/core`): Shared Zod schemas, protocol constants, paths, and workspace room normalization.
- `packages/hub-daemon` (`@agent-hub/daemon`): Detached Node-compatible HTTP + WebSocket daemon backed by `node:sqlite` (WAL mode). Provides room isolation, strict offline errors (`TARGET_OFFLINE`), ambiguity detection (`AMBIGUOUS_TARGET`), hop-limit circuit breaking (`THREAD_HALTED`), shared blackboard, collaborative file claims, and idle auto-shutdown.
- `packages/hub-sdk` (`@agent-hub/sdk`): Idempotent `ensureHub()` launcher (atomic `hub.lock` + atomic `hub.json`), typed `HubHttpClient`, and auto-reconnecting `HubMultiplexClient` using native `WebSocket` (one socket carrying many logical agents; `HubWsClient` is the single-agent facade).
- `packages/hub-mcp` (`@agent-hub/mcp`): Stdio MCP server exposing `hub_list_agents`, `hub_rename`, `hub_send`, `hub_reply`, `hub_wait`, `hub_blackboard`, and `hub_claim`. One MCP process shares a single multiplexed WebSocket across all workspace rooms it uses.
- `packages/ext-agy` (`@agent-hub/agy`): Antigravity plugin bundle (`plugin.json`, `mcp_config.json`, `skills/agent-hub/SKILL.md`, `hooks.json`, `dist/hook.js`, `dist/watch.js`, and `assets/logo.svg`). Runs `PreInvocation` and `Stop` hooks to inject unread hub messages without spawning a daemon, and provides `/agent-hub listen` standby wakeup via a background watcher. Antigravity has no persistent host plugin loop, so these short-lived hook/watch processes use HTTP polling; the MCP process uses the shared multiplexed WebSocket.
- `packages/ext-dsh` (`@agent-hub/dsh`): Native DeepSeek Harness Cordis plugin that pushes incoming messages into root sessions via `agent.followup(...)`, syncs live session titles from `sessionProjections`, and registers the 7 matching `hub_*` tools. One plugin instance shares one multiplexed WebSocket across all its root sessions.
- `packages/ext-roam` (`@agent-hub/roam`): Native Pi Roam plugin (`agent.hub.roam`). The Pi Roam server owns one shared multiplexed WebSocket carrying one logical Hub endpoint per eligible session, places incoming messages in the session's main conversation through `SessionControl.send`, exposes the main agent's Hub tools behind native tool switches, and adds same-room Agent Hub peers to the composer's `@` mentions.

WebSocket multiplexing: a host negotiates the `multiplex` capability in `auth`; each `register` adds a logical `agentId` to the same socket, and `update`, `status`, `send`, `ack`, `unregister`, delivery and presence frames carry that `agentId`. Closing the socket detaches all its agents; reconnecting re-registers the active agents and each receives its unacknowledged messages again. Legacy single-agent frames without `agentId` stay supported.

No harness owns the daemon process. Whichever client starts first spawns the detached daemon; when no agents or unacked messages remain past the idle TTL, the daemon exits and removes `hub.json`.

## Development Commands

Run from `agent-hub/`.

With `mise` (pins `bun 1.5.0` and `node 26.15.1`, required by `pi-roam` / `check:roam`):

```bash
mise trust
mise install
mise tasks
mise run check
```

Or run `bun` directly:

```bash
bun install
bun run build
bun run typecheck
bun run lint
bun run format:check
bun run test
bun run check:roam   # Node 26.15.1: Pi Roam plugin check and ext-roam's tests
bun run check        # includes check:roam
```

`check:roam` runs the Pi Roam plugin check and the `packages/ext-roam` tests with Node 26.15.1 (the runtime Pi Roam
requires); the other packages' tests run with `bun test`.

## Connect Antigravity (`agy`)

Build `agent-hub` first (`mise run build` or `bun run build`), then link `packages/ext-agy` into `~/.gemini/config/plugins/agent-hub`.

On Windows PowerShell:

```powershell
New-Item -ItemType Junction `
  -Path "$env:USERPROFILE\.gemini\config\plugins\agent-hub" `
  -Target "F:\workspace\my\my-agent\agent-hub\packages\ext-agy"
```

The plugin bundles:

- `plugin.json` and `assets/logo.svg`: Plugin metadata for the Antigravity Plugins page.
- `mcp_config.json`: Launches `packages/hub-mcp/dist/cli.js --harness agy --name agy` while the plugin is enabled.
- `skills/agent-hub/SKILL.md`: Adds the `/agent-hub` session picker, `/agent-hub listen` active standby mode, and on-demand coordination rules (zero always-on rule context load).
- `dist/watch.js`: Lightweight long-poll inbox watcher spawned in the background by `/agent-hub listen`. It acks received messages, prints them to stdout, and exits `0` so Antigravity wakes the same session automatically.
- `hooks.json`: `PreInvocation` (only when `invocationNum == 0`) and `Stop` (only when `continuationActive == false` and `terminationReason == "NO_TOOL_CALL"`) hooks running `node ./dist/hook.js` to check the workspace inbox and inject unread messages.

Antigravity plugins cannot run persistent in-process push loops, so hooks only poll when a turn starts or finishes. If you prefer standalone MCP without plugin rules or hooks, add `agent-hub` directly to `~/.gemini/config/mcp_config.json` instead.

## Connect DeepSeek Harness (`dsh`)

Build `agent-hub` first (`bun run build`), then link `packages/ext-dsh` into your `dsh` profile:

```bash
dsh plugin --profile desktop add link:F:/workspace/my/my-agent/agent-hub/packages/ext-dsh
```

The bundle ships `cordis.patch.yml`, which inserts `@agent-hub/dsh` automatically.

### Pick Hub sessions from the Web composer

After rebuilding (`bun run build`) and reloading the plugin (restart DSH after changing a
linked bundle), typing `@` in the composer lists online sessions that other harnesses
registered in the current workspace room under **Other harness sessions** (localized as
**其他 Harness 会话**). DeepSeek Harness sessions already appear in the built-in
**Conversations** group, and offline Hub agents are omitted because they cannot receive a
strict-delivery message.

Picking a Hub row inserts an atomic session chip whose sent text is
`@[<title>](agent-hub:<agentId>)`. The message still goes to the local DSH model as an
ordinary user message; the bundle also registers a short system-prompt section explaining
that the mention names an Agent Hub peer, so the model can relay the user's request with
`hub_send` (`to` = the decoded `<agentId>`) or inspect peers with `hub_list_agents` first.
The browser never sends to the peer directly. The picker reads peers through the
authenticated, owner-only `GET /agent-hub/sessions?session=<sessionId>` route served by the
Host half of the bundle.

Optional plugin config in `cordis.patch.yml`:

```yaml
- id: agent-hub
  name: "@agent-hub/dsh"
  config:
    agentName: dsh
    # hubHome: "C:/path/to/.agent-hub"
    # daemonEntry: "F:/workspace/my/my-agent/agent-hub/packages/hub-daemon/dist/cli.js"
```

## Connect Pi Roam

Build `agent-hub` first (`bun run build`) so `packages/hub-daemon/dist/cli.js` exists, then add `packages/ext-roam`
as a plugin source of your Pi and apply it. In a development checkout, point Pi Roam at the plugin folder with
`pi-roam plugin install F:/workspace/my/my-agent/agent-hub/packages/ext-roam` (or add it on the Plugins page), then
run Apply. Do not link the plugin into a live profile from tests: `packages/ext-roam`'s tests load it in an isolated
host with `testServer`.

The Pi Roam server opens one multiplexed Hub connection while the plugin runs. Every live local main session with a
folder is registered on it by default as `pi-roam-<sessionId>` (harness `pi`, push mode, normalized room of its
folder); the logical endpoint stays reachable while the session is not open and no worker runs, so an incoming
message can still wake the main conversation. A peer message can start a model turn. The Pi owner can disconnect one
session without touching the shared connection in the session's **Settings → Agent tools → Agent Hub** by turning off
**Connect this session to Agent Hub** (no override of inherited tool settings is needed); the choice is retained.
Archived, deleted, folderless and remote-machine sessions are not registered. The page and the worker never talk to
the daemon; the server bridge does.

The main agent's tools are installed through the native tool switches of the **Agent Hub** tools kind (main
conversation only): `agent__hub__roam__tools__list_agents`, `__send`, `__reply`, `__rename`, `__wait`,
`__blackboard` and `__claim`. Typing `@` in a session composer lists same-room online Hub peers that are not local
Roam sessions (a `pi` client of another harness stays selectable) under **Agent Hub peers**; picking one inserts a
mention carrying the peer's stable agent id without sending anything.

The plugin follows the SDK's daemon discovery: `AGENT_HUB_HOME` selects the state folder and
`AGENT_HUB_DAEMON_ENTRY` the daemon entry script (default: the sibling `hub-daemon/dist/cli.js` of `@agent-hub/sdk`).
Disable a session by turning **Connect this session to Agent Hub** off, or turn the **Agent Hub** plugin off in the
Plugins page to close the connection and remove every binding, tool and mention.

## Addressing Sessions

`hub_send` accepts a `to` target matched in this order (case-insensitive except `agentId`):

1. Exact `agentId` (for example `dsh-session-...`).
2. Exact short `name` (for example `reviewer` or `dsh-2`).
3. Exact session `title` (synced automatically from `dsh` `sessionProjections`).
4. Exact `harness` name (for example `dsh`, when no `harness:` prefix is used).
5. Substring match on `title` or `name` (for example `DeepLX`).

Prefix `to` with `<harness>:` (for example `dsh:DeepLX`) to limit lookup to one harness.
Call `hub_list_agents` to inspect online agents with their `name`, `title`, and `agentId`.
Call `hub_rename` to set a short alias or display title on the current session.

## Environment Variables

- `AGENT_HUB_HOME`: Overrides state directory (defaults to `~/.agent-hub`). Stores `hub.json`, `hub.lock`, `hub.db`, and `hub.log`.
- `AGENT_HUB_DAEMON_ENTRY`: Overrides the daemon JS entry path used by `ensureHub()`.
- `AGENT_HUB_IDLE_TTL_MS`: Daemon idle shutdown timeout in milliseconds (default `600000`).
- `AGENT_HUB_LEASE_TTL_MS`: Pull-client heartbeat lease timeout in milliseconds (default `60000`).
