# Agent Hub

Connect a Pi Roam session's main agent to other agent-harness sessions in the same workspace room through Agent Hub.

## Install

1. Build `agent-hub` (`bun run build` in `agent-hub/`) so the daemon bundle `packages/hub-daemon/dist/cli.js` exists.
2. Add this folder to Pi Roam as a plugin source: `pi-roam plugin install F:/workspace/my/my-agent/agent-hub/packages/ext-roam`,
   or **Add plugin** on the Plugins page with the same folder, then apply.
3. Pi Roam 1.11.0 or newer is required. The plugin's private `@agent-hub/core` and `@agent-hub/sdk` workspace
   dependencies resolve from the `agent-hub` workspace's `node_modules`; keep this folder inside the workspace.

## What it adds

- The main agent's Agent Hub tools, behind the native tool switches of the **Agent Hub** tools kind (main conversation
  only): `list_agents`, `send`, `reply`, `rename`, `wait`, `blackboard` and `claim`.
- Incoming Agent Hub messages placed in the session's main conversation as plugin inputs, acknowledged only after
  Pi Roam accepts the placement. Peer inputs tell the agent that they do not grant user permissions.
- Same-room Agent Hub peers in the composer's `@` mentions, resolving by stable Agent Hub agent id. Local Roam sessions
  stay native session mentions; another harness's `pi` client stays selectable.

## Connection and opt out

The Pi Roam server keeps one multiplexed Agent Hub WebSocket while the plugin runs and registers every live local
main session on it by default as `pi-roam-<sessionId>` (harness `pi`, push mode, the session's title, idle/busy
status, normalized room of its folder). A registered session stays reachable while no page shows it and its worker is
asleep, so an incoming message can still wake its main conversation. A folder change moves its logical endpoint to the
new room; archived, deleted, folderless and remote-machine sessions are not registered.

Open the session's **Settings → Agent tools → Agent Hub** to turn off **Connect this session to Agent Hub** for one
session. The owner-only choice is retained and unregisters only that session's logical endpoint; the shared
connection stays up for the other sessions.

## Daemon discovery

The plugin uses the Agent Hub SDK on the Pi Roam server. It starts or finds the daemon through the SDK's usual rules:
`AGENT_HUB_HOME` selects the state folder (default `~/.agent-hub`) and `AGENT_HUB_DAEMON_ENTRY` selects the daemon
entry script (default: the sibling `hub-daemon/dist/cli.js` of `@agent-hub/sdk`). The page and the worker never
connect to the daemon.

## Limits

Delivery leaves the conversation out, so the input goes to the main conversation of the moment. Pi Roam scopes a send's
idempotency by conversation: within one main conversation the Hub message id places once, but if the main conversation
changes between a failed acknowledgement and its redelivery, the retry can be placed again in the new main
conversation. The session folder is the agent thing's current `location`; a session on another machine is never bound.

## Disable

Switch **Connect this session to Agent Hub** off in the session's Settings to unregister that session's logical
endpoint. Turning the **Agent Hub** plugin off in the Plugins page closes the shared connection and removes every
binding, the tools and the peer mentions.
