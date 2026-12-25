import type { AgentEndpoint } from "@agent-hub/core";

export const HUB_PEER_SOURCE_NAME = "agent-hub";
export const HUB_SESSIONS_PATH = "/agent-hub/sessions";
export const HUB_MENTION_SCHEME = "agent-hub:";
export const HUB_MENTION_SYSTEM_SECTION = "agent-hub:session-mentions";

export interface HubPeerSession {
  readonly agentId: string;
  readonly name: string;
  readonly title?: string;
  readonly harness: string;
  readonly status: "idle" | "busy";
}

export function isHubPeerSession(value: unknown): value is HubPeerSession {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.agentId === "string" &&
    record.agentId.length > 0 &&
    typeof record.name === "string" &&
    (record.title === undefined || typeof record.title === "string") &&
    typeof record.harness === "string" &&
    (record.status === "idle" || record.status === "busy")
  );
}

export function parseHubPeerSessions(payload: unknown): HubPeerSession[] {
  if (typeof payload !== "object" || payload === null || !("sessions" in payload)) return [];
  const sessions = (payload as { sessions?: unknown }).sessions;
  if (!Array.isArray(sessions)) return [];
  return sessions.filter(isHubPeerSession).map((session) => {
    const title = session.title?.trim();
    return {
      agentId: session.agentId,
      name: session.name.trim() || session.agentId,
      ...(title ? { title } : {}),
      harness: session.harness,
      status: session.status,
    };
  });
}

/**
 * Pick the sessions another harness registered in this room that can receive a message now.
 * DeepSeek Harness sessions already live in the built-in conversation picker, and offline
 * sessions cannot be addressed with the default strict delivery policy.
 */
export function selectHubPeerSessions(agents: readonly AgentEndpoint[]): HubPeerSession[] {
  const seen = new Set<string>();
  const peers: HubPeerSession[] = [];
  for (const agent of agents) {
    if (agent.harness === "dsh" || agent.status === "offline") continue;
    if (seen.has(agent.agentId)) continue;
    seen.add(agent.agentId);
    const title = agent.title?.trim();
    peers.push({
      agentId: agent.agentId,
      name: agent.name.trim() || agent.agentId,
      ...(title ? { title } : {}),
      harness: agent.harness,
      status: agent.status,
    });
  }
  return peers;
}

function escapeMentionLabel(label: string): string {
  return label
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/\]/g, "\\]")
    .trim();
}

/**
 * Canonical model-facing mention for a Hub session. The agentId sits after the scheme,
 * percent-encoded, so the model can pass it straight to `hub_send.to`.
 */
export function formatHubSessionMention(input: { agentId: string; label?: string }): string {
  const agentId = input.agentId.trim();
  if (agentId.length === 0) throw new Error("agentId must not be empty");
  const label = escapeMentionLabel(input.label ?? "") || escapeMentionLabel(agentId) || "session";
  return `@[${label}](${HUB_MENTION_SCHEME}${encodeURIComponent(agentId)})`;
}

export const HUB_SESSION_MENTION_GUIDANCE = [
  "## Agent Hub peer sessions",
  "",
  "A user message can mention another local agent-harness session registered with Agent Hub as `@[title](agent-hub:<agentId>)`.",
  "Such a mention names a peer session in the current workspace room; it is not a DeepSeek Harness session reference or a file path.",
  "When the user asks to send a message, task, or question to that peer, call the `hub_send` tool with `to` set to the exact `<agentId>` carried by the mention (percent-decode it if it contains percent escapes; generated ids are usually plain text such as `agy-a1b2c3d4`).",
  "Use the user's requested content for `summary` and `body`, keep relevant details the user gave, and never claim delivery unless `hub_send` succeeds.",
  "If the tool reports an error such as `TARGET_OFFLINE` or `AMBIGUOUS_TARGET`, report it to the user instead of retrying with a guessed target.",
].join("\n");
