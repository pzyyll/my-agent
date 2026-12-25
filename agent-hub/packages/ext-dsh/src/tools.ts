import {
  ToolContextUnavailableError,
  defineTool,
  type ToolDefinition,
  type ToolRunContext,
} from "@deepseek-ai/dsh-tools";
import { HubClientError } from "@agent-hub/sdk";
import type { DshHubBridge } from "./bridge.ts";

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

function toJsonValue(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function formatHubError(error: unknown): never {
  if (error instanceof HubClientError) {
    const details = error.details ? `\n${JSON.stringify(error.details, null, 2)}` : "";
    throw new Error(`[${error.code}] ${error.message}${details}`, { cause: error });
  }
  throw error;
}

async function requireBindingForExec(bridge: DshHubBridge, toolName: string, exec: ToolRunContext) {
  if (!exec.agent) {
    throw new ToolContextUnavailableError(`${toolName}: requires an active agent context.`);
  }
  return bridge.requireBinding(exec.agent);
}

const jsonOutput = {
  schema: { type: "json" as const },
  render(_args: unknown, value: unknown) {
    const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
    return [{ type: "text" as const, text }];
  },
};

export function createDshHubTools(bridge: DshHubBridge): ToolDefinition[] {
  return [
    defineTool({
      name: "hub_list_agents",
      description:
        "List online and known agents in the current workspace room, including this session's identity.",
      parameters: {},
      output: jsonOutput,
      host: "independent",
      isConcurrencySafe: () => true,
      async execute(_args, exec) {
        const binding = await requireBindingForExec(bridge, "hub_list_agents", exec);
        try {
          const agents = await binding.http.listAgents(binding.room, exec.signal);
          return toJsonValue({
            self: {
              agentId: binding.hubAgentId,
              name: binding.endpoint.name,
              ...(binding.endpoint.title !== undefined ? { title: binding.endpoint.title } : {}),
              room: binding.room,
            },
            agents,
          });
        } catch (error) {
          return formatHubError(error);
        }
      },
    }),

    defineTool({
      name: "hub_rename",
      description:
        "Update this session's short hub name or display title so other agents can address it easily.",
      parameters: {
        name: { type: "string", description: "Optional short alias (e.g. reviewer, coder)." },
        title: { type: "string", description: "Optional human-readable session title." },
      },
      output: jsonOutput,
      host: "independent",
      async execute(args, exec) {
        const binding = await requireBindingForExec(bridge, "hub_rename", exec);
        try {
          if (args.name === undefined && args.title === undefined) {
            throw new Error("Provide at least one of name or title.");
          }
          const updated = await binding.http.updateAgent(
            binding.hubAgentId,
            {
              ...(args.name !== undefined ? { name: args.name } : {}),
              ...(args.title !== undefined ? { title: args.title } : {}),
            },
            exec.signal,
          );
          bridge.updateEndpoint(binding.dshAgentId, updated);
          return toJsonValue({ agent: updated });
        } catch (error) {
          return formatHubError(error);
        }
      },
    }),

    defineTool({
      name: "hub_send",
      description:
        "Send a structured task, question, or message to another agent in the workspace room. Fails with TARGET_OFFLINE when the recipient is not online (default strict policy).",
      parameters: {
        to: {
          type: "string",
          required: true,
          description:
            "Target agentId, short name, session title (exact or keyword substring), harness kind, or harness:keyword (e.g. dsh:DeepLX). For a user mention formatted @[title](agent-hub:<agentId>), pass the decoded <agentId> from the mention.",
        },
        summary: { type: "string", required: true, description: "Short one-line summary." },
        body: { type: "string", required: true, description: "Full structured instructions." },
        kind: { type: "string", enum: ["task", "reply", "question", "progress", "system"] },
        files: { type: "array", items: { type: "string" } },
        acceptance_criteria: { type: "string" },
        thread_id: { type: "string" },
        offline_policy: { type: "string", enum: ["strict", "enqueue"] },
      },
      output: jsonOutput,
      host: "independent",
      async execute(args, exec) {
        const binding = await requireBindingForExec(bridge, "hub_send", exec);
        try {
          const message = await binding.http.sendMessage(
            {
              fromAgentId: binding.hubAgentId,
              room: binding.room,
              to: args.to,
              summary: args.summary,
              body: args.body,
              ...(args.thread_id !== undefined ? { threadId: args.thread_id } : {}),
              ...(args.kind !== undefined
                ? { kind: args.kind as "task" | "reply" | "question" | "progress" | "system" }
                : {}),
              ...(args.files !== undefined ? { files: args.files } : {}),
              ...(args.acceptance_criteria !== undefined
                ? { acceptanceCriteria: args.acceptance_criteria }
                : {}),
              offlinePolicy: (args.offline_policy as "strict" | "enqueue" | undefined) ?? "strict",
            },
            exec.signal,
          );
          return toJsonValue({
            messageId: message.messageId,
            threadId: message.threadId,
            toAgentId: message.toAgentId,
            toName: message.toName,
            hopCount: message.hopCount,
          });
        } catch (error) {
          return formatHubError(error);
        }
      },
    }),

    defineTool({
      name: "hub_reply",
      description: "Reply to an existing collaboration thread.",
      parameters: {
        thread_id: { type: "string", required: true, description: "Thread ID to reply to." },
        summary: { type: "string", required: true, description: "Short summary of the reply." },
        body: { type: "string", required: true, description: "Reply content." },
        files: { type: "array", items: { type: "string" } },
        kind: { type: "string", enum: ["reply", "question", "progress"] },
      },
      output: jsonOutput,
      host: "independent",
      async execute(args, exec) {
        const binding = await requireBindingForExec(bridge, "hub_reply", exec);
        try {
          const thread = await binding.http.getThread(args.thread_id, exec.signal);
          let peerId: string | undefined;
          for (let i = thread.messages.length - 1; i >= 0; i--) {
            const msg = thread.messages[i];
            if (!msg) continue;
            if (msg.fromAgentId !== binding.hubAgentId) {
              peerId = msg.fromAgentId;
              break;
            }
            if (msg.toAgentId !== binding.hubAgentId) {
              peerId = msg.toAgentId;
              break;
            }
          }
          if (!peerId) {
            throw new Error(`Could not determine recipient peer for thread "${args.thread_id}".`);
          }
          const message = await binding.http.sendMessage(
            {
              fromAgentId: binding.hubAgentId,
              room: binding.room,
              to: peerId,
              threadId: args.thread_id,
              kind: (args.kind as "reply" | "question" | "progress" | undefined) ?? "reply",
              summary: args.summary,
              body: args.body,
              ...(args.files !== undefined ? { files: args.files } : {}),
            },
            exec.signal,
          );
          return toJsonValue({
            messageId: message.messageId,
            threadId: message.threadId,
            toAgentId: message.toAgentId,
            toName: message.toName,
            hopCount: message.hopCount,
          });
        } catch (error) {
          return formatHubError(error);
        }
      },
    }),

    defineTool({
      name: "hub_wait",
      description:
        "Wait for incoming messages or replies in this agent's inbox and acknowledge delivered messages.",
      parameters: {
        thread_id: { type: "string" },
        wait_ms: { type: "integer", description: "Long-poll duration in ms (default 25000)." },
        after_seq: { type: "integer" },
      },
      output: jsonOutput,
      host: "independent",
      async execute(args, exec) {
        const binding = await requireBindingForExec(bridge, "hub_wait", exec);
        try {
          const messages = await binding.http.waitInbox(binding.hubAgentId, {
            ...(args.thread_id !== undefined ? { threadId: args.thread_id } : {}),
            ...(args.after_seq !== undefined ? { afterSeq: args.after_seq } : {}),
            unackedOnly: args.after_seq === undefined,
            waitMs: Math.min(Math.max(0, args.wait_ms ?? 25_000), 60_000),
            signal: exec.signal,
          });
          for (const message of messages) {
            await binding.http.ackMessage(message.messageId, exec.signal);
          }
          return toJsonValue({ messages });
        } catch (error) {
          return formatHubError(error);
        }
      },
    }),

    defineTool({
      name: "hub_blackboard",
      description: "Read or update the shared structured blackboard for the workspace room.",
      parameters: {
        action: { type: "string", required: true, enum: ["get", "patch"] },
        goal: { type: "string" },
        decisions: { type: "array", items: { type: "string" } },
        active_files: { type: "array", items: { type: "string" } },
        verification: { type: "string" },
        notes: { type: "string" },
      },
      output: jsonOutput,
      host: "independent",
      async execute(args, exec) {
        const binding = await requireBindingForExec(bridge, "hub_blackboard", exec);
        try {
          if (args.action === "get") {
            const blackboard = await binding.http.getBlackboard(binding.room, exec.signal);
            return toJsonValue({ blackboard });
          }
          const blackboard = await binding.http.patchBlackboard(
            {
              room: binding.room,
              ...(args.goal !== undefined ? { goal: args.goal } : {}),
              ...(args.decisions !== undefined ? { decisions: args.decisions } : {}),
              ...(args.active_files !== undefined ? { activeFiles: args.active_files } : {}),
              ...(args.verification !== undefined ? { verification: args.verification } : {}),
              ...(args.notes !== undefined ? { notes: args.notes } : {}),
              updatedBy: binding.endpoint.name,
            },
            exec.signal,
          );
          return toJsonValue({ blackboard });
        } catch (error) {
          return formatHubError(error);
        }
      },
    }),

    defineTool({
      name: "hub_claim",
      description:
        "List, claim, or release collaborative soft file locks in the workspace room to avoid overlapping edits.",
      parameters: {
        action: { type: "string", required: true, enum: ["list", "claim", "release"] },
        files: { type: "array", items: { type: "string" } },
        reason: { type: "string" },
      },
      output: jsonOutput,
      host: "independent",
      async execute(args, exec) {
        const binding = await requireBindingForExec(bridge, "hub_claim", exec);
        try {
          if (args.action === "list") {
            const claims = await binding.http.listClaims(binding.room, exec.signal);
            return toJsonValue({ claims });
          }
          if (args.action === "claim") {
            if (!args.files || args.files.length === 0) {
              throw new Error("files must be provided when action is 'claim'.");
            }
            const claims = await binding.http.claimFiles(
              {
                room: binding.room,
                agentId: binding.hubAgentId,
                files: args.files,
                ...(args.reason !== undefined ? { reason: args.reason } : {}),
              },
              exec.signal,
            );
            return toJsonValue({ claims });
          }
          const claims = await binding.http.releaseFiles(
            {
              room: binding.room,
              agentId: binding.hubAgentId,
              ...(args.files !== undefined ? { files: args.files } : {}),
            },
            exec.signal,
          );
          return toJsonValue({ claims });
        } catch (error) {
          return formatHubError(error);
        }
      },
    }),
  ];
}
