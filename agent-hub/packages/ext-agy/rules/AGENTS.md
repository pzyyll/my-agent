# Agent Hub Rules

Use the `agent-hub` MCP tools to coordinate with other local harnesses (for example `dsh`) in the same workspace room.

- Always pass the active workspace root directory as `workspace` when calling `hub_list_agents`, `hub_rename`, `hub_send`, `hub_reply`, `hub_wait`, `hub_blackboard`, or `hub_claim`.
- Call `hub_list_agents` first when addressing a session by title or keyword; `hub_send` `to` matches `agentId`, short `name`, exact `title`, `harness`, substring keyword on `title`/`name`, or `harness:keyword` (for example `dsh:DeepLX`).
- Use `hub_rename` if the user wants to assign a short alias or title to this session.
- When the user asks another harness to do work, call `hub_send` with a concise `summary`, structured `body`, relevant `files`, and `acceptance_criteria`. Use `offline_policy: "strict"` (default).
- If `hub_send` fails with `TARGET_OFFLINE`, report that the target harness is not online in this workspace. Do not silently retry or fabricate a response.
- If `hub_send` returns `AMBIGUOUS_TARGET`, show the matching agent candidates and ask the user which one to address.
- After delegating a task and the user expects a result, call `hub_wait` with the returned `threadId` to collect the reply.
- When an injected system message starts with `[agent-hub inbox]`, handle the incoming message and reply using `hub_reply` with its `thread_id`.
- Before making large edits to shared files while other agents are active, check or claim the files with `hub_claim` and release them when finished.
