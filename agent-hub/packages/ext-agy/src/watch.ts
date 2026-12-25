import { normalizeRoomId, type HubMessage } from "@agent-hub/core";
import { ensureHub, HubClientError, HubHttpClient } from "@agent-hub/sdk";
import { formatInboxMessages } from "./format.ts";

const DEFAULT_POLL_INTERVAL_MS = 25_000;
const DEFAULT_RETRY_DELAY_MS = 500;

export interface WatchInboxOptions {
  workspace: string;
  agentId?: string;
  hubHome?: string;
  daemonEntry?: string;
  pollIntervalMs?: number;
  retryDelayMs?: number;
  signal?: AbortSignal;
}

export type WatchInboxResult =
  | { status: "messages"; messages: HubMessage[]; formatted: string }
  | { status: "disconnected"; reason: string }
  | { status: "aborted" };

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function resolveAgentId(
  http: HubHttpClient,
  room: string,
  explicitAgentId: string | undefined,
  signal?: AbortSignal,
): Promise<{ agentId: string } | { reason: string }> {
  if (explicitAgentId) {
    return { agentId: explicitAgentId };
  }
  const agents = await http.listAgents(room, signal);
  const onlineAgy = agents.filter((agent) => agent.harness === "agy" && agent.status !== "offline");
  if (onlineAgy.length === 0) {
    return { reason: `No online agy agent found in room "${room}".` };
  }
  if (onlineAgy.length > 1) {
    return {
      reason: `Multiple online agy agents found in room "${room}" (${onlineAgy.map((a) => a.agentId).join(", ")}); pass --agent-id explicitly.`,
    };
  }
  return { agentId: onlineAgy[0]!.agentId };
}

export async function watchInboxOnce(options: WatchInboxOptions): Promise<WatchInboxResult> {
  const room = normalizeRoomId(options.workspace);
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const signal = options.signal;

  let http: HubHttpClient | undefined;
  let targetAgentId: string | undefined = options.agentId;

  while (!signal?.aborted) {
    try {
      if (!http) {
        const conn = await ensureHub({
          ...(options.hubHome !== undefined ? { hubHome: options.hubHome } : {}),
          ...(options.daemonEntry !== undefined ? { daemonEntry: options.daemonEntry } : {}),
        });
        if (signal?.aborted) return { status: "aborted" };
        http = new HubHttpClient({ baseUrl: conn.baseUrl, token: conn.metadata.token });
      }

      if (!targetAgentId) {
        const resolved = await resolveAgentId(http, room, options.agentId, signal);
        if ("reason" in resolved) {
          return { status: "disconnected", reason: resolved.reason };
        }
        targetAgentId = resolved.agentId;
      }

      const messages = await http.waitInbox(targetAgentId, {
        unackedOnly: true,
        waitMs: pollIntervalMs,
        ...(signal !== undefined ? { signal } : {}),
      });
      if (signal?.aborted) {
        return { status: "aborted" };
      }
      if (messages.length === 0) {
        continue;
      }

      const sorted = [...messages].sort((a, b) => a.seq - b.seq);
      for (const message of sorted) {
        await http.ackMessage(message.messageId);
      }
      return {
        status: "messages",
        messages: sorted,
        formatted: formatInboxMessages(sorted),
      };
    } catch (error) {
      if (signal?.aborted) {
        return { status: "aborted" };
      }
      if (error instanceof HubClientError && error.code === "AGENT_NOT_FOUND") {
        return { status: "disconnected", reason: error.message };
      }
      http = undefined;
      if (!options.agentId) {
        targetAgentId = undefined;
      }
      await sleep(retryDelayMs, signal);
    }
  }

  return { status: "aborted" };
}
