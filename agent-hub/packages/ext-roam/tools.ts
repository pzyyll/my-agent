// The Agent Hub tools a session's main agent gets through `HubToolsKind` (native switches, main scope only). Each
// tool forwards to the server broker as this session's own worker; the broker derives session and room from the
// authenticated caller, so nothing here can name another session or room.

import { agentTool, arr, described, int, obj, oneOf, opt, str } from "@earendil-works/pi-roam/v1";
import { chord } from "@earendil-works/pi-roam/v1/worker";
import { answered, defineTool } from "@earendil-works/pi-roam/v1/worker/harness";
import {
  HubAgent,
  HubBlackboard,
  HubBroker,
  HubClaim,
  HubMessage,
  HubSendResult,
  HubSelf,
  HubToolsKind,
} from "./contract.ts";

/** Removes keys whose value is `undefined` before a broker call (absent, never `undefined`, on the wire). */
function defined<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}

const AGENTS_RESULT = obj({ self: HubSelf, agents: arr(HubAgent) });
const RENAME_RESULT = obj({ agent: HubAgent });
const WAIT_RESULT = obj({ messages: arr(HubMessage) });
const BLACKBOARD_RESULT = obj({ blackboard: HubBlackboard });
const CLAIM_RESULT = obj({ claims: arr(HubClaim) });

const AGENTS_DESCRIPTION =
  "List the agents known in this session's Agent Hub room, with this session's own Hub identity. " +
  "Fails when this session is not connected to Agent Hub.";

/** The message kinds a send may carry. */
const SEND_KINDS = ["task", "reply", "question", "progress", "system"] as const;

/** The Agent Hub tools, in the order `HUB_SWITCHES` names them. */
export function hubTools() {
  return [
    defineTool({
      name: agentTool(HubToolsKind.name, "list-agents"),
      description: AGENTS_DESCRIPTION,
      parameters: obj({}),
      structuredOutputSchema: AGENTS_RESULT,
      scope: "main",
      replay: "safe",
      execute: async (_args, _api, context) =>
        answered(
          await chord(async (ctx) => {
            const broker = await ctx.get(HubBroker, {});
            return broker.listAgents({}, ctx);
          }, context),
        ),
    }),
    defineTool({
      name: agentTool(HubToolsKind.name, "send"),
      description:
        "Send a structured task, question or message to another agent in this session's Agent Hub room. " +
        "Fails with TARGET_OFFLINE when the recipient is not online (default strict policy). " +
        "For a peer mention `@[title](agent-hub:<agentId>)`, pass the agent id as `to`.",
      parameters: obj({
        to: described(
          str({ min: 1 }),
          "Target agentId, short name, session title, harness or harness:keyword.",
        ),
        summary: described(str({ min: 1 }), "Short one-line summary."),
        body: described(str({ min: 1 }), "Full structured instructions."),
        kind: opt(oneOf(...SEND_KINDS)),
        files: opt(arr(str())),
        acceptance_criteria: opt(str()),
        thread_id: opt(str()),
        offline_policy: opt(oneOf("strict", "enqueue")),
      }),
      structuredOutputSchema: HubSendResult,
      scope: "main",
      execute: async (args, _api, context) =>
        answered(
          await chord(async (ctx) => {
            const broker = await ctx.get(HubBroker, {});
            return broker.send(defined(args), ctx);
          }, context),
        ),
    }),
    defineTool({
      name: agentTool(HubToolsKind.name, "reply"),
      description:
        "Reply to an existing Agent Hub thread. The recipient is the thread's other party; pass the " +
        "`thread_id` carried by the incoming message or returned by `send`.",
      parameters: obj({
        thread_id: described(str({ min: 1 }), "Thread id to reply in."),
        summary: described(str({ min: 1 }), "Short summary of the reply."),
        body: described(str({ min: 1 }), "Reply content."),
        kind: opt(oneOf("reply", "question", "progress")),
        files: opt(arr(str())),
      }),
      structuredOutputSchema: HubSendResult,
      scope: "main",
      execute: async (args, _api, context) =>
        answered(
          await chord(async (ctx) => {
            const broker = await ctx.get(HubBroker, {});
            return broker.reply(defined(args), ctx);
          }, context),
        ),
    }),
    defineTool({
      name: agentTool(HubToolsKind.name, "rename"),
      description:
        "Update this session's short Agent Hub name or display title so other agents can address it easily. " +
        "Provide at least one of `name` or `title`.",
      parameters: obj({
        name: opt(described(str({ min: 1 }), "Optional short alias (for example reviewer).")),
        title: opt(str()),
      }),
      structuredOutputSchema: RENAME_RESULT,
      scope: "main",
      execute: async (args, _api, context) =>
        answered(
          await chord(async (ctx) => {
            const broker = await ctx.get(HubBroker, {});
            return broker.rename(defined(args), ctx);
          }, context),
        ),
    }),
    defineTool({
      name: agentTool(HubToolsKind.name, "wait"),
      description:
        "Wait for incoming Agent Hub messages in this session's inbox (unacknowledged messages are also " +
        "placed in the main conversation and acknowledged once accepted). With `after_seq`, reads history " +
        "instead and delivers nothing.",
      parameters: obj({
        thread_id: opt(str()),
        wait_ms: opt(int({ min: 0, max: 60_000 })),
        after_seq: opt(int({ min: 1 })),
      }),
      structuredOutputSchema: WAIT_RESULT,
      scope: "main",
      execute: async (args, _api, context) =>
        answered(
          await chord(async (ctx) => {
            const broker = await ctx.get(HubBroker, {});
            return broker.wait(defined(args), ctx);
          }, context),
        ),
    }),
    defineTool({
      name: agentTool(HubToolsKind.name, "blackboard"),
      description:
        "Read (`get`) or update (`patch`) the shared structured blackboard of this session's Agent Hub room.",
      parameters: obj({
        action: oneOf("get", "patch"),
        goal: opt(str()),
        decisions: opt(arr(str())),
        active_files: opt(arr(str())),
        verification: opt(str()),
        notes: opt(str()),
      }),
      structuredOutputSchema: BLACKBOARD_RESULT,
      scope: "main",
      execute: async (args, _api, context) =>
        answered(
          await chord(async (ctx) => {
            const broker = await ctx.get(HubBroker, {});
            return broker.blackboard(defined(args), ctx);
          }, context),
        ),
    }),
    defineTool({
      name: agentTool(HubToolsKind.name, "claim"),
      description:
        "List (`list`), claim (`claim`) or release (`release`) collaborative soft file locks in this " +
        "session's Agent Hub room to avoid overlapping edits.",
      parameters: obj({
        action: oneOf("list", "claim", "release"),
        files: opt(arr(str())),
        reason: opt(str()),
      }),
      structuredOutputSchema: CLAIM_RESULT,
      scope: "main",
      execute: async (args, _api, context) =>
        answered(
          await chord(async (ctx) => {
            const broker = await ctx.get(HubBroker, {});
            return broker.claim(defined(args), ctx);
          }, context),
        ),
    }),
  ];
}

/** The installed name of one of the Agent Hub tools (for tests and messages): `agentTool(HubToolsKind.name, verb)`. */
export function hubToolName(verb: string): string {
  return agentTool(HubToolsKind.name, verb);
}
