---
name: agent-hub
description: >-
  List online agent-hub peer sessions in the active workspace and let the user
  pick one interactively. Trigger on `/agent-hub` or when the user asks to list
  and select an online agent-hub session to delegate work to.
---

# Agent Hub Session Picker

1. Call `hub_list_agents` with `workspace` set to the active workspace root directory.
2. Filter `agents` to online peers by excluding `self.agentId` and any entry with `status === "offline"`.
3. If zero online peers remain, report the current room status (`self` and any offline peers) and state that no peer harness is online. Stop.
4. Call `ask_question` (single-select) with one option per online peer formatted as `<harness> · <title || name> (<status>) — <name>`. Prefix the first `idle` peer option with `(Recommended)`.
5. Handle the selected peer:
   - If the user included a task after `/agent-hub`, call `hub_send` targeting the selected peer's exact `agentId`, then call `hub_wait` if a reply is expected.
   - Otherwise, confirm the selected session (`name`, `title`, `agentId`) as the target and wait for the user's task.
