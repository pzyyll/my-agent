# agent-hub

`agent-hub` connects local agent harnesses in the same workspace room through one lazy-started background daemon.
This MVP wires Antigravity (`agy`) via MCP and DeepSeek Harness (`dsh`) via a native Cordis push plugin.

## Architecture

- `packages/hub-core` (`@agent-hub/core`): Shared Zod schemas, protocol constants, paths, and workspace room normalization.
- `packages/hub-daemon` (`@agent-hub/daemon`): Detached Node-compatible HTTP + WebSocket daemon backed by `node:sqlite` (WAL mode). Provides room isolation, strict offline errors (`TARGET_OFFLINE`), ambiguity detection (`AMBIGUOUS_TARGET`), hop-limit circuit breaking (`THREAD_HALTED`), shared blackboard, collaborative file claims, and idle auto-shutdown.
- `packages/hub-sdk` (`@agent-hub/sdk`): Idempotent `ensureHub()` launcher (atomic `hub.lock` + atomic `hub.json`), typed `HubHttpClient`, and auto-reconnecting `HubWsClient` using native `WebSocket`.
- `packages/hub-mcp` (`@agent-hub/mcp`): Stdio MCP server exposing `hub_list_agents`, `hub_rename`, `hub_send`, `hub_reply`, `hub_wait`, `hub_blackboard`, and `hub_claim`.
- `packages/ext-agy` (`@agent-hub/agy`): Antigravity plugin bundle (`plugin.json`, `mcp_config.json`, `rules/AGENTS.md`, `hooks.json`, and `assets/logo.svg`). Runs `PreInvocation` and `Stop` hooks to inject unread hub messages without spawning a daemon.
- `packages/ext-dsh` (`@agent-hub/dsh`): Native DeepSeek Harness Cordis plugin that pushes incoming messages into root sessions via `agent.followup(...)`, syncs live session titles from `sessionProjections`, and registers the 7 matching `hub_*` tools.

No harness owns the daemon process. Whichever client starts first spawns the detached daemon; when no agents or unacked messages remain past the idle TTL, the daemon exits and removes `hub.json`.

## Development Commands

Run from `agent-hub/`.

With `mise` (pins `bun 1.5.0` and `node 24.22.3` to match the `dsh` runtime):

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
bun run check
```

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
- `skills/agent-hub/SKILL.md`: Adds the `/agent-hub` slash command to list and interactively pick an online peer session.
- `rules/AGENTS.md`: Routing rules for delegating work, handling `TARGET_OFFLINE` / `AMBIGUOUS_TARGET`, replying via `hub_reply`, and claiming shared files.
- `hooks.json`: `PreInvocation` (only when `invocationNum == 0`) and `Stop` (only when `continuationActive == false` and `terminationReason == "NO_TOOL_CALL"`) hooks running `node ./dist/hook.js` to check the workspace inbox and inject unread messages.

Antigravity plugins cannot run persistent in-process push loops, so hooks only poll when a turn starts or finishes. If you prefer standalone MCP without plugin rules or hooks, add `agent-hub` directly to `~/.gemini/config/mcp_config.json` instead.

## Connect DeepSeek Harness (`dsh`)

Build `agent-hub` first (`bun run build`), then link `packages/ext-dsh` into your `dsh` profile:

```bash
dsh plugin --profile desktop add link:F:/workspace/my/my-agent/agent-hub/packages/ext-dsh
```

The bundle ships `cordis.patch.yml`, which inserts `@agent-hub/dsh` automatically.

Optional plugin config in `cordis.patch.yml`:

```yaml
- id: agent-hub
  name: "@agent-hub/dsh"
  config:
    agentName: dsh
    # hubHome: "C:/path/to/.agent-hub"
    # daemonEntry: "F:/workspace/my/my-agent/agent-hub/packages/hub-daemon/dist/cli.js"
```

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
