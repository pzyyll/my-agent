// Pure Hub peer selection and mention matching, shared by the server's peer list and the composer's mention source:
// no Node-only or server-only imports, so the web facet bundles it without the daemon SDK.

import { prepareLabel, rankPreparedLabel } from "@earendil-works/pi-roam/v1/mentions";
import type { HubPeer, HubPeerSubject } from "./contract.ts";

/** The prefix of the agent ids this plugin registers for the sessions it serves. */
export const ROAM_AGENT_PREFIX = "pi-roam-";

/** The Hub agent id of session `session`: stable for its life, so a re-registration takes the same seat. */
export function roamAgentId(session: string): string {
  return `${ROAM_AGENT_PREFIX}${session}`;
}

/** The fields of a Hub endpoint peer selection reads (an AgentEndpoint fits). */
export type PeerEndpoint = {
  readonly agentId: string;
  readonly room: string;
  readonly name: string;
  readonly title?: string;
  readonly harness: string;
  readonly status: "idle" | "busy" | "offline";
};

/** Whether `agent` is a local Roam session registered by this plugin (not every `pi` client: another harness may use `pi` too). */
export function isLocalRoamAgent(agent: Pick<PeerEndpoint, "agentId" | "harness">): boolean {
  return agent.harness === "pi" && agent.agentId.startsWith(ROAM_AGENT_PREFIX);
}

/** A Hub agent as the composer's peer suggestions show it. */
export type HubPeerCandidate = HubPeer & { readonly room: string };

/**
 * The peers of `room` a person in session `selfSession` may pick from Hub's agents: online agents in the same room,
 * leaving out this session's own registration and every local Roam session (those are native session mentions), never
 * every `pi` client. Each agent is kept once, by its stable agent id.
 */
export function selectPeers(
  agents: readonly PeerEndpoint[],
  options: { readonly room: string; readonly selfSession: string },
): HubPeerCandidate[] {
  const selfAgentId = roamAgentId(options.selfSession);
  const seen = new Set<string>();
  const peers: HubPeerCandidate[] = [];
  for (const agent of agents) {
    if (agent.room !== options.room) continue;
    if (agent.status === "offline") continue;
    if (agent.agentId === selfAgentId) continue;
    if (isLocalRoamAgent(agent)) continue;
    if (seen.has(agent.agentId)) continue;
    seen.add(agent.agentId);
    const name = agent.name.trim() || agent.agentId;
    const title = agent.title?.trim();
    peers.push({
      agentId: agent.agentId,
      name,
      ...(title !== undefined && title.length > 0 ? { title } : {}),
      harness: agent.harness,
      status: agent.status === "busy" ? "busy" : "idle",
      room: agent.room,
    });
  }
  return peers;
}

/** How many peer items the mention source reports at most (the mentions plugin's own bound per source). */
export const PEER_ITEMS_MAX = 20;

/** The lowest score a typed query lists: a substring, a word or a prefix; never letters only in order. */
export const PEER_MATCH_MIN = 50;

const preparedPeers = new WeakMap<HubPeer, ReturnType<typeof prepareLabel>[]>();

/** A peer's prepared labels (name and title), kept per peer object. */
function labelsOf(peer: HubPeer): ReturnType<typeof prepareLabel>[] {
  let labels = preparedPeers.get(peer);
  if (labels === undefined) {
    labels = [
      prepareLabel(peer.name),
      ...(peer.title !== undefined ? [prepareLabel(peer.title)] : []),
    ];
    preparedPeers.set(peer, labels);
  }
  return labels;
}

/**
 * The peer items for `query`: all peers for a bare query, else those whose name or title matches by a word, a prefix
 * or a substring, best first; duplicate titles stay distinct items by their stable agent id. At most 20.
 */
export function matchingPeers(
  peers: readonly HubPeer[],
  query: string,
): readonly {
  readonly key: string;
  readonly subject: HubPeerSubject;
  readonly label: string;
  readonly hint: string;
  readonly score: number;
}[] {
  const trimmed = query.trim();
  const bare = trimmed === "";
  const wanted = prepareLabel(trimmed);
  const found: { readonly peer: HubPeer; readonly score: number }[] = [];
  for (const peer of peers) {
    const labels = labelsOf(peer);
    let score = bare ? 1 : 0;
    if (!bare) {
      for (const label of labels) score = Math.max(score, rankPreparedLabel(wanted, label));
    }
    if (bare || score >= PEER_MATCH_MIN) found.push({ peer, score });
  }
  found.sort(
    (a, b) =>
      b.score - a.score ||
      a.peer.name.localeCompare(b.peer.name) ||
      a.peer.agentId.localeCompare(b.peer.agentId),
  );
  return found.slice(0, PEER_ITEMS_MAX).map(({ peer, score }, at) => ({
    key: peer.agentId,
    subject: { agentId: peer.agentId },
    label: peer.title ?? peer.name,
    hint:
      peer.title === undefined
        ? `${peer.harness} · ${peer.name}`
        : `${peer.harness} · ${peer.name} · ${peer.status}`,
    score: score - at / 1_000,
  }));
}

/** Plain peer suggestion scoring (exported for tests): the best of a peer's name and title. */
export function peerScore(peer: HubPeer, query: string): number {
  const trimmed = query.trim();
  if (trimmed === "") return 1;
  const wanted = prepareLabel(trimmed);
  const labels = labelsOf(peer);
  return Math.max(...labels.map((label) => rankPreparedLabel(wanted, label)));
}
