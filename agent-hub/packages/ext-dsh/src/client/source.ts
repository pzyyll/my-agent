import {
  HUB_PEER_SOURCE_NAME,
  HUB_SESSIONS_PATH,
  formatHubSessionMention,
  parseHubPeerSessions,
  type HubPeerSession,
} from "../sessions.ts";
import type { HubPickerLocaleKey } from "./locales.ts";

const HARNESS_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  agy: "Antigravity",
  "claude-code": "Claude Code",
  codex: "Codex",
  pi: "Pi",
  custom: "Custom",
};

/** Translate one key owned by this picker source. */
export type HubPickerTranslate = (key: HubPickerLocaleKey) => string;

/** Stable identity projection handed to a trigger source. */
export interface ClientSessionContext {
  readonly sessionId: string;
}

export interface CandidateRequest {
  readonly query: string;
  readonly signal: AbortSignal;
}

export interface HubCandidate {
  readonly name: string;
  readonly label: string;
  readonly value: string;
  readonly icon: "session";
  readonly section: string;
  readonly description: string;
}

export interface HubReferenceInsert {
  readonly source: string;
  readonly ref: string;
  readonly label: string;
  readonly appearance: "session";
  readonly clipboardText: string;
}

export type HubPickOutcome = { readonly insert: HubReferenceInsert } | undefined;

export interface HubInputTriggerSource {
  readonly trigger: "@";
  readonly name: string;
  readonly order: number;
  readonly showGroupTitle: false;
  candidates(
    session: ClientSessionContext,
    request: CandidateRequest,
  ): Promise<readonly HubCandidate[]>;
  onPick(pick: {
    readonly candidate: HubCandidate;
    readonly session: ClientSessionContext;
    readonly action?: "pick" | "drill";
  }): HubPickOutcome;
  readonly codec: {
    clipboardText(ref: string): string;
    serialize(ref: string, signal: AbortSignal): Promise<string>;
  };
}

export type HubSessionLoader = (
  sessionId: string,
  signal: AbortSignal,
) => Promise<readonly HubPeerSession[]>;

export function harnessDisplayName(harness: string): string {
  return HARNESS_DISPLAY_NAMES[harness.toLowerCase()] ?? harness;
}

async function fetchHubPeerSessions(
  sessionId: string,
  signal: AbortSignal,
  fetchImpl?: typeof fetch,
): Promise<readonly HubPeerSession[]> {
  const fetcher = fetchImpl ?? globalThis.fetch;
  const response = await fetcher(`${HUB_SESSIONS_PATH}?session=${encodeURIComponent(sessionId)}`, {
    signal,
    headers: { accept: "application/json" },
    credentials: "same-origin",
  });
  if (!response.ok) return [];
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return [];
  }
  return parseHubPeerSessions(payload);
}

function matchesQuery(peer: HubPeerSession, query: string): boolean {
  if (query.length === 0) return true;
  const label = peer.title?.trim() || peer.name;
  const haystack = [label, peer.name, peer.harness, harnessDisplayName(peer.harness), peer.agentId]
    .join(" ")
    .toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter((token) => token.length > 0)
    .every((token) => haystack.includes(token));
}

/**
 * Add Hub-registered peer sessions to the composer's `@` menu. Picking one inserts an
 * atomic mention chip whose serialized text names the Hub agentId, so the local model can
 * relay the user's request through `hub_send` instead of the browser sending it directly.
 */
export function createHubSessionSource(options: {
  readonly t: HubPickerTranslate;
  readonly loadSessions?: HubSessionLoader;
}): HubInputTriggerSource {
  const loadSessions =
    options.loadSessions ?? ((sessionId, signal) => fetchHubPeerSessions(sessionId, signal));
  const t = options.t;
  return {
    trigger: "@",
    name: HUB_PEER_SOURCE_NAME,
    order: 10,
    showGroupTitle: false,
    async candidates(session, request) {
      const peers = await loadSessions(session.sessionId, request.signal);
      if (request.signal.aborted) return [];
      const query = request.query.trim();
      return peers
        .filter((peer) => matchesQuery(peer, query))
        .map((peer) => {
          const label = peer.title?.trim() || peer.name;
          return {
            name: peer.name,
            label,
            value: peer.agentId,
            icon: "session" as const,
            section: t("section.harness"),
            description: `${harnessDisplayName(peer.harness)} · ${t(
              peer.status === "busy" ? "status.busy" : "status.idle",
            )}`,
          };
        });
    },
    onPick(pick) {
      const agentId = pick.candidate.value;
      if (!agentId) return undefined;
      const label = pick.candidate.label || pick.candidate.name;
      const mention = formatHubSessionMention({ agentId, label });
      return {
        insert: {
          source: HUB_PEER_SOURCE_NAME,
          ref: mention,
          label,
          appearance: "session",
          clipboardText: mention,
        },
      };
    },
    codec: {
      clipboardText: (ref) => ref,
      serialize: async (ref, signal) => {
        signal.throwIfAborted();
        return ref;
      },
    },
  };
}
