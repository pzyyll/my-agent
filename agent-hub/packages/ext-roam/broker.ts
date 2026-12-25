// The collaboration operations behind the Roam worker's Agent Hub tools: each derives the session from the
// authenticated worker caller, acts through that session's server-owned Hub binding, and keeps Hub failures
// recognizable (a Hub error becomes a PluginError with the same code, message and details).

import type {
  AgentEndpoint,
  Blackboard,
  FileClaim,
  HubMessage,
  SendMessageRequest,
  ThreadInfo,
} from "@agent-hub/core";
import { HubClientError } from "@agent-hub/sdk";
import {
  type Ctx,
  invalid,
  type JsonValue,
  type PiRoamPrincipal,
  PluginError,
  type SessionId,
} from "@earendil-works/pi-roam/v1";
import type { RoamHubBinding, RoamHubBridge } from "./bridge.ts";
import type { HubAgent, HubSendResult } from "./contract.ts";

/** The Hub endpoint fields the tools expose (the Hub's own metadata stays on the server). */
function agentView(agent: AgentEndpoint): HubAgent {
  return {
    agentId: agent.agentId,
    room: agent.room,
    name: agent.name,
    ...(agent.title !== undefined && agent.title.length > 0 ? { title: agent.title } : {}),
    harness: agent.harness,
    deliveryMode: agent.deliveryMode,
    status: agent.status,
    capabilities: [...agent.capabilities],
    lastSeenAt: agent.lastSeenAt,
    registeredAt: agent.registeredAt,
  };
}

/** A Hub call's failure with its code kept for the model (Chord's PluginError); other errors pass through. */
function hubFailure(error: unknown): never {
  if (error instanceof HubClientError) {
    // Keep the Hub's code in the message too: tools report the message to the model as their error text.
    throw new PluginError(
      error.code,
      `[${error.code}] ${error.message}`,
      error.details as JsonValue | undefined,
    );
  }
  throw error;
}

/** Runs a Hub-backed operation, mapping a HubClientError to a PluginError. */
async function hubCall<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    return hubFailure(error);
  }
}

/** The connectable state of one worker operation: the bridge and the worker's own session. */
export type BrokerScope = { readonly bridge: RoamHubBridge; readonly session: SessionId };

/** What `sendMessage` answers, as the tools return it. */
function sent(message: HubMessage): HubSendResult {
  return {
    messageId: message.messageId,
    threadId: message.threadId,
    toAgentId: message.toAgentId,
    toName: message.toName,
    hopCount: message.hopCount,
  };
}

/** The Hub's thread `threadId`; the peer of `binding` in it is the other party of its newest message. */
function peerOf(thread: ThreadInfo, ownAgentId: string): string | undefined {
  for (let i = thread.messages.length - 1; i >= 0; i--) {
    const message = thread.messages[i];
    if (message === undefined) continue;
    if (message.fromAgentId !== ownAgentId) return message.fromAgentId;
    if (message.toAgentId !== ownAgentId) return message.toAgentId;
  }
  return undefined;
}

/** Lists the room's known agents beside this session's own identity. */
export async function listAgents(
  { bridge, session }: BrokerScope,
  _context: Ctx<PiRoamPrincipal>,
): Promise<{
  self: { agentId: string; name: string; title?: string; room: string };
  agents: HubAgent[];
}> {
  const binding = bridge.requireBinding(session);
  const agents = await hubCall(() => bridge.http(session, (http) => http.listAgents(binding.room)));
  const self = binding.endpoint;
  return {
    self: {
      agentId: binding.hubAgentId,
      name: self.name,
      ...(binding.endpoint.title !== undefined && binding.endpoint.title.length > 0
        ? { title: binding.endpoint.title }
        : {}),
      room: binding.room,
    },
    agents: agents.map(agentView),
  };
}

/** Sends a message from this session's own Hub identity in its room. */
export async function sendMessage(
  { bridge, session }: BrokerScope,
  args: {
    readonly to: string;
    readonly summary: string;
    readonly body: string;
    readonly kind?: "task" | "reply" | "question" | "progress" | "system";
    readonly files?: readonly string[];
    readonly acceptance_criteria?: string;
    readonly thread_id?: string;
    readonly offline_policy?: "strict" | "enqueue";
  },
  ctx: Ctx<PiRoamPrincipal>,
): Promise<HubSendResult> {
  const binding = bridge.requireBinding(session);
  const payload: SendMessageRequest = {
    fromAgentId: binding.hubAgentId,
    room: binding.room,
    to: args.to,
    summary: args.summary,
    body: args.body,
    kind: args.kind ?? "task",
    ...(args.files !== undefined ? { files: [...args.files] } : {}),
    ...(args.acceptance_criteria !== undefined
      ? { acceptanceCriteria: args.acceptance_criteria }
      : {}),
    ...(args.thread_id !== undefined ? { threadId: args.thread_id } : {}),
    offlinePolicy: args.offline_policy ?? "strict",
  };
  const message = await hubCall(() =>
    bridge.http(session, (http) => http.sendMessage(payload, ctx.abortSignal)),
  );
  return sent(message);
}

/** Replies in `thread_id`: the recipient is the thread's other party, never taken from the caller. */
export async function reply(
  { bridge, session }: BrokerScope,
  args: {
    readonly thread_id: string;
    readonly summary: string;
    readonly body: string;
    readonly kind?: "reply" | "question" | "progress";
    readonly files?: readonly string[];
  },
  ctx: Ctx<PiRoamPrincipal>,
): Promise<HubSendResult> {
  const binding = bridge.requireBinding(session);
  const outcome = await hubCall(async () => {
    const thread = await bridge.http(session, (http) =>
      http.getThread(args.thread_id, ctx.abortSignal),
    );
    const peer = peerOf(thread, binding.hubAgentId);
    if (peer === undefined) {
      throw invalid(
        "args",
        `agent-hub: could not determine the peer of thread "${args.thread_id}"`,
      );
    }
    const payload: SendMessageRequest = {
      fromAgentId: binding.hubAgentId,
      room: binding.room,
      to: peer,
      threadId: args.thread_id,
      kind: args.kind ?? "reply",
      summary: args.summary,
      body: args.body,
      ...(args.files !== undefined ? { files: [...args.files] } : {}),
    };
    return bridge.http(session, (http) => http.sendMessage(payload, ctx.abortSignal));
  });
  return sent(outcome);
}

/** Renames this session's short Hub name or display title. */
export async function rename(
  { bridge, session }: BrokerScope,
  args: { readonly name?: string; readonly title?: string },
  ctx: Ctx<PiRoamPrincipal>,
): Promise<{ agent: HubAgent }> {
  if (args.name === undefined && args.title === undefined) {
    throw invalid("args", "agent-hub: provide at least one of name or title");
  }
  const binding = bridge.requireBinding(session);
  const updated = await hubCall(() =>
    bridge.http(session, (http) =>
      http.updateAgent(
        binding.hubAgentId,
        {
          ...(args.name !== undefined ? { name: args.name } : {}),
          ...(args.title !== undefined ? { title: args.title } : {}),
        },
        ctx.abortSignal,
      ),
    ),
  );
  bridge.syncEndpoint(session, updated);
  return { agent: agentView(updated) };
}

/**
 * Waits for unacknowledged inbox messages (or reads the thread's history after `after_seq`). Unacknowledged messages
 * go through the same placement and acknowledgement as WebSocket push, so a message that races push is delivered once.
 */
export async function waitInbox(
  { bridge, session }: BrokerScope,
  args: { readonly thread_id?: string; readonly wait_ms?: number; readonly after_seq?: number },
  ctx: Ctx<PiRoamPrincipal>,
): Promise<{ messages: HubMessage[] }> {
  const binding = bridge.requireBinding(session);
  const waitMs = Math.min(Math.max(0, args.wait_ms ?? 25_000), 60_000);
  const messages = await hubCall(() =>
    bridge.http(session, (http) =>
      http.waitInbox(binding.hubAgentId, {
        ...(args.thread_id !== undefined ? { threadId: args.thread_id } : {}),
        ...(args.after_seq !== undefined ? { afterSeq: args.after_seq } : {}),
        unackedOnly: args.after_seq === undefined,
        waitMs,
        ...(ctx.abortSignal !== undefined ? { signal: ctx.abortSignal } : {}),
      }),
    ),
  );
  if (args.after_seq === undefined) {
    for (const message of messages) await bridge.deliverMessage(session, message);
  }
  return { messages };
}

/** Reads or patches the room's shared blackboard. */
export async function blackboard(
  { bridge, session }: BrokerScope,
  args: {
    readonly action: "get" | "patch";
    readonly goal?: string;
    readonly decisions?: readonly string[];
    readonly active_files?: readonly string[];
    readonly verification?: string;
    readonly notes?: string;
  },
  ctx: Ctx<PiRoamPrincipal>,
): Promise<{ blackboard: Blackboard }> {
  const binding = bridge.requireBinding(session);
  const board = await hubCall(() =>
    bridge.http(session, (http) => {
      if (args.action === "get") return http.getBlackboard(binding.room, ctx.abortSignal);
      return http.patchBlackboard(
        {
          room: binding.room,
          ...(args.goal !== undefined ? { goal: args.goal } : {}),
          ...(args.decisions !== undefined ? { decisions: [...args.decisions] } : {}),
          ...(args.active_files !== undefined ? { activeFiles: [...args.active_files] } : {}),
          ...(args.verification !== undefined ? { verification: args.verification } : {}),
          ...(args.notes !== undefined ? { notes: args.notes } : {}),
          updatedBy: binding.endpoint.name,
        },
        ctx.abortSignal,
      );
    }),
  );
  return { blackboard: board };
}

/** Lists, claims or releases this session's collaborative file claims in its room. */
export async function claim(
  { bridge, session }: BrokerScope,
  args: {
    readonly action: "list" | "claim" | "release";
    readonly files?: readonly string[];
    readonly reason?: string;
  },
  ctx: Ctx<PiRoamPrincipal>,
): Promise<{ claims: FileClaim[] }> {
  const binding = bridge.requireBinding(session);
  if (args.action === "claim" && (args.files === undefined || args.files.length === 0)) {
    throw invalid("args", "agent-hub: files must be provided when action is 'claim'");
  }
  const claims = await hubCall(() =>
    bridge.http(session, (http) => {
      if (args.action === "list") return http.listClaims(binding.room, ctx.abortSignal);
      if (args.action === "claim") {
        return http.claimFiles(
          {
            room: binding.room,
            agentId: binding.hubAgentId,
            files: [...(args.files ?? [])],
            ...(args.reason !== undefined ? { reason: args.reason } : {}),
          },
          ctx.abortSignal,
        );
      }
      return http.releaseFiles(
        {
          room: binding.room,
          agentId: binding.hubAgentId,
          ...(args.files !== undefined ? { files: [...args.files] } : {}),
        },
        ctx.abortSignal,
      );
    }),
  );
  return { claims };
}

export type { RoamHubBinding };
