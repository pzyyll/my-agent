# agent-hub

`agent-hub` connects local agent harnesses in the same workspace room through one lazy-started background daemon.
This MVP wires Antigravity (`agy`) via MCP and DeepSeek Harness (`dsh`) via a native Cordis push plugin.

## Architecture

- `packages/hub-core` (`@agent-hub/core`): Shared Zod schemas, protocol constants, paths, and workspace room normalization.
- `packages/hub-daemon` (`@agent-hub/daemon`): Detached Node-compatible HTTP + WebSocket daemon backed by `node:sqlite` (WAL mode). Provides room isolation, strict offline errors (`TARGET_OFFLINE`), ambiguity detection (`AMBIGUOUS_TARGET`), hop-limit circuit breaking (`THREAD_HALTED`), shared blackboard, collaborative file claims, and idle auto-shutdown.
- `packages/hub-sdk` (`@agent-hub/sdk`): Idempotent `ensureHub()` launcher (atomic `hub.lock` + atomic `hub.json`), typed `HubHttpClient`, and auto-reconnecting `HubWsClient` using native `WebSocket`.
- `packages/hub-mcp` (`@agent-hub/mcp`): Stdio MCP server exposing `hub_list_agents`, `hub_send`, `hub_reply`, `hub_wait`, `hub_blackboard`, and `hub_claim`.
- `packages/ext-dsh` (`@agent-hub/dsh`): Native DeepSeek Harness Cordis plugin that pushes incoming messages into root sessions via `agent.followup(...)` and registers the 6 matching `hub_*` tools.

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

Build `agent-hub` first (`bun run build`), then add `agent-hub` to `~/.gemini/config/mcp_config.json`:

```json
{
  "mcpServers": {
    "agent-hub": {
      "command": "node",
      "args": [
        "F:/workspace/my/my-agent/agent-hub/packages/hub-mcp/dist/cli.js",
        "--harness",
        "agy",
        "--name",
        "agy"
      ]
    }
  }
}
```

Pass `--cwd <workspace>` or `workspace` on individual tool calls if your MCP launcher does not inherit the project directory.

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

## Environment Variables

- `AGENT_HUB_HOME`: Overrides state directory (defaults to `~/.agent-hub`). Stores `hub.json`, `hub.lock`, `hub.db`, and `hub.log`.
- `AGENT_HUB_DAEMON_ENTRY`: Overrides the daemon JS entry path used by `ensureHub()`.
- `AGENT_HUB_IDLE_TTL_MS`: Daemon idle shutdown timeout in milliseconds (default `600000`).
- `AGENT_HUB_LEASE_TTL_MS`: Pull-client heartbeat lease timeout in milliseconds (default `60000`).
