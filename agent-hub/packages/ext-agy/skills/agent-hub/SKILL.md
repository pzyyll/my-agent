---
name: agent-hub
description: >-
  Coordinate with local peer agent harnesses (such as `dsh`) through agent-hub.
  Trigger on `/agent-hub`, `/agent-hub listen`, entering or stopping standby
  listening for peer messages, listing/selecting/renaming hub sessions,
  delegating work or waiting for replies from another harness, handling
  `[agent-hub inbox]` messages, or reading/updating the shared workspace
  blackboard and file claims.
---

# Agent Hub

## Interactive Session Picker (`/agent-hub`)

1. Call `hub_list_agents` with `workspace` set to the active workspace root directory.
2. Filter `agents` to online peers by excluding `self.agentId` and any entry with `status === "offline"`.
3. If zero online peers remain, report the current room status (`self` and any offline peers) and state that no peer harness is online. Stop.
4. Call `ask_question` (single-select) with one option per online peer formatted as `<harness> · <title || name> (<status>) — <name>`. Prefix the first `idle` peer option with `(Recommended)`.
5. Handle the selected peer:
   - If the user included a task after `/agent-hub`, call `hub_send` targeting the selected peer's exact `agentId`. When a reply is expected, follow **Enter standby** below to arm the background inbox watcher (`watch.js`) and end the turn.
   - Otherwise, confirm the selected session (`name`, `title`, `agentId`) as the target and wait for the user's task.

## Active Standby (`/agent-hub listen` / stop listening)

### Enter standby

Use this flow on `/agent-hub listen`, and proactively after `hub_send` or `hub_reply` whenever a peer response is expected.

1. Call `manage_task` with `Action: "list"` and check if an `ext-agy/dist/watch.js` background task is already running. If one is running, keep it running without starting a duplicate (report that standby is already active if triggered by `/agent-hub listen`).
2. Read `self.agentId` from an earlier `hub_list_agents` call in this turn, or call `hub_list_agents` with `workspace` set to the active workspace root directory to ensure registration and obtain `self.agentId`.
3. Start the blocking inbox watcher in the background via `run_command` (`WaitMsBeforeAsync: 500`, `IsDaemon: false`, omit `NotificationTimeoutSeconds`):

   ```powershell
   node "F:/workspace/my/my-agent/agent-hub/packages/ext-agy/dist/watch.js" --workspace "<workspace>" --agent-id "<self.agentId>"
   ```

4. Tell the user that standby listening is active for `<self.agentId>` and end the turn.

### Wakeup handling

When the background `watch.js` task completes and wakes this session:

- If stdout starts with `[agent-hub inbox]`, handle the incoming message(s) (report replies to our own delegation, or process incoming tasks and reply via `hub_reply` with the corresponding `thread_id`). Re-arm the background watcher using the same command above if persistent standby (`/agent-hub listen`) is active or another peer response is still expected (unless the user asked to stop listening).
- If stdout starts with `[agent-hub watch] disconnected:`, call `hub_list_agents` to re-register and re-arm the watcher, or report the error if the hub is unreachable.

### Stop standby

1. Call `manage_task` with `Action: "list"`.
2. Call `manage_task` with `Action: "kill"` on any running `watch.js` task.
3. Confirm standby listening is stopped.

## Coordination Rules

- Always pass the active workspace root directory as `workspace` when calling `hub_list_agents`, `hub_rename`, `hub_send`, `hub_reply`, `hub_wait`, `hub_blackboard`, or `hub_claim`.
- Call `hub_list_agents` first when addressing a session by title or keyword. `hub_send` `to` matches `agentId`, short `name`, exact `title`, `harness`, substring keyword on `title`/`name`, or `harness:keyword` (for example `dsh:DeepLX`).
- Send structured tasks via `hub_send` with a concise `summary`, `body`, relevant `files`, `acceptance_criteria`, and `offline_policy: "strict"` (default).
- If `hub_send` fails with `TARGET_OFFLINE`, report that the target harness is not online in this workspace and stop without retrying or fabricating a response.
- If `hub_send` returns `AMBIGUOUS_TARGET`, show the matching agent candidates and ask the user which one to address.
- After `hub_send` (or `hub_reply`) when a peer reply is expected, proactively follow **Enter standby** to start the background `watch.js` inbox watcher and end the turn instead of blocking in `hub_wait`. Reserve `hub_wait` for non-blocking checks (`wait_ms: 0`) or short synchronous waits when the reply is needed inline within the same turn.
- When an injected system message starts with `[agent-hub inbox]`, handle the incoming message and reply using `hub_reply` with its `thread_id`.
- Use `hub_rename` to assign a short alias or display title to this session when requested.
- Use `hub_blackboard` to read or update shared workspace context across harnesses.
- Before making large edits to shared files while other agents are active, check or claim the files with `hub_claim` and release them when finished.
