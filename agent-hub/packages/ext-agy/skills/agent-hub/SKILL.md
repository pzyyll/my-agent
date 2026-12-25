---
name: agent-hub
description: >-
  Coordinate with local peer agent harnesses (such as `dsh`) through agent-hub.
  Trigger on `/agent-hub`, listing/selecting/renaming hub sessions, delegating
  work or waiting for replies from another harness, handling `[agent-hub inbox]`
  messages, or reading/updating the shared workspace blackboard and file claims.
---

# Agent Hub

## Interactive Session Picker (`/agent-hub`)

1. Call `hub_list_agents` with `workspace` set to the active workspace root directory.
2. Filter `agents` to online peers by excluding `self.agentId` and any entry with `status === "offline"`.
3. If zero online peers remain, report the current room status (`self` and any offline peers) and state that no peer harness is online. Stop.
4. Call `ask_question` (single-select) with one option per online peer formatted as `<harness> · <title || name> (<status>) — <name>`. Prefix the first `idle` peer option with `(Recommended)`.
5. Handle the selected peer:
   - If the user included a task after `/agent-hub`, call `hub_send` targeting the selected peer's exact `agentId`, then call `hub_wait` if a reply is expected.
   - Otherwise, confirm the selected session (`name`, `title`, `agentId`) as the target and wait for the user's task.

## Coordination Rules

- Always pass the active workspace root directory as `workspace` when calling `hub_list_agents`, `hub_rename`, `hub_send`, `hub_reply`, `hub_wait`, `hub_blackboard`, or `hub_claim`.
- Call `hub_list_agents` first when addressing a session by title or keyword. `hub_send` `to` matches `agentId`, short `name`, exact `title`, `harness`, substring keyword on `title`/`name`, or `harness:keyword` (for example `dsh:DeepLX`).
- Send structured tasks via `hub_send` with a concise `summary`, `body`, relevant `files`, `acceptance_criteria`, and `offline_policy: "strict"` (default).
- If `hub_send` fails with `TARGET_OFFLINE`, report that the target harness is not online in this workspace and stop without retrying or fabricating a response.
- If `hub_send` returns `AMBIGUOUS_TARGET`, show the matching agent candidates and ask the user which one to address.
- After delegating a task when the user expects a result, call `hub_wait` with the returned `threadId` to collect the reply.
- When an injected system message starts with `[agent-hub inbox]`, handle the incoming message and reply using `hub_reply` with its `thread_id`.
- Use `hub_rename` to assign a short alias or display title to this session when requested.
- Use `hub_blackboard` to read or update shared workspace context across harnesses.
- Before making large edits to shared files while other agents are active, check or claim the files with `hub_claim` and release them when finished.
