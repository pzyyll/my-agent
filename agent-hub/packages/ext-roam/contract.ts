// The Agent Hub plugin's contracts, data only: the tools kind's switches, the per-session settings and peer objects,
// the worker broker, and the peer mention type. Every facet imports them.

import {
  arr,
  bool,
  int,
  method,
  nul,
  obj,
  oneOf,
  opt,
  queries,
  Server,
  SessionId,
  str,
  type Static,
  union,
} from "@earendil-works/pi-roam/v1";
import { defineMentionType } from "@earendil-works/pi-roam/v1/mentions";
import { toolSwitches } from "@earendil-works/pi-roam/v1/harness";
import { roamHubPlugin } from "./plugin.ts";

/** The Agent Hub tools' switches, in Settings order (each the last part of its tool's name). */
export const HUB_SWITCHES = [
  "list_agents",
  "send",
  "reply",
  "rename",
  "wait",
  "blackboard",
  "claim",
] as const;

/** The Agent Hub tools kind: one switch per tool and `manage`, seeded in Pi, switched where its Settings are opened. */
export const HubToolsKind = roamHubPlugin.thing("tools", toolSwitches(HUB_SWITCHES, "Agent Hub"));

/** A per-session opt-in row: whether Agent Hub is on for the session, and whether it stays listening when closed. */
export const HubSettingsRow = obj({ session: SessionId, enabled: bool(), keepListening: bool() });

/** A per-session opt-in row (see HubSettingsRow). */
export type HubSettingsRow = Static<typeof HubSettingsRow>;

/** The settings of one session as its controls show them. */
export const HubSettingsState = obj({ enabled: bool(), keepListening: bool() });

/** The settings of one session (see HubSettingsState). */
export type HubSettingsState = Static<typeof HubSettingsState>;

/** A peer selectable in this room: an online agent that is neither this session nor another local Roam session. */
export const HubPeer = obj({
  agentId: str({ min: 1, max: 200 }),
  name: str(),
  title: opt(str()),
  harness: str(),
  status: oneOf("idle", "busy"),
});

/** A peer selectable in this room (see HubPeer). */
export type HubPeer = Static<typeof HubPeer>;

/** An agent endpoint as the Hub lists it in its room. */
export const HubAgent = obj({
  agentId: str(),
  room: str(),
  name: str(),
  title: opt(str()),
  harness: str(),
  deliveryMode: str(),
  status: oneOf("idle", "busy", "offline"),
  capabilities: arr(str()),
  lastSeenAt: str(),
  registeredAt: str(),
});

/** A Hub message as the Hub delivers it. */
export const HubMessage = obj({
  seq: int({ min: 1 }),
  messageId: str(),
  threadId: str(),
  room: str(),
  fromAgentId: str(),
  fromName: str(),
  toAgentId: str(),
  toName: str(),
  kind: oneOf("task", "reply", "question", "progress", "system"),
  summary: str(),
  body: str(),
  files: arr(str()),
  acceptanceCriteria: opt(str()),
  artifacts: arr(str()),
  hopCount: int({ min: 0 }),
  createdAt: str(),
  ackedAt: opt(str()),
});

/** A Hub message (see HubMessage). */
export type HubMessage = Static<typeof HubMessage>;

/** A Hub agent endpoint (see HubAgent). */
export type HubAgent = Static<typeof HubAgent>;

/** The room blackboard. */
export const HubBlackboard = obj({
  room: str(),
  goal: opt(str()),
  decisions: arr(str()),
  activeFiles: arr(str()),
  verification: opt(str()),
  notes: str(),
  updatedAt: str(),
  updatedBy: opt(str()),
});

/** The room blackboard (see HubBlackboard). */
export type HubBlackboard = Static<typeof HubBlackboard>;

/** A collaborative file claim. */
export const HubClaim = obj({
  room: str(),
  filePath: str(),
  agentId: str(),
  agentName: str(),
  reason: opt(str()),
  expiresAt: str(),
});

/** A collaborative file claim (see HubClaim). */
export type HubClaim = Static<typeof HubClaim>;

/** What an accepted send answers. */
export const HubSendResult = obj({
  messageId: str(),
  threadId: str(),
  toAgentId: str(),
  toName: str(),
  hopCount: int({ min: 0 }),
});

/** What an accepted send answers (see HubSendResult). */
export type HubSendResult = Static<typeof HubSendResult>;

/** The caller's own Hub identity. */
export const HubSelf = obj({
  agentId: str(),
  name: str(),
  title: opt(str()),
  room: str(),
});

/** The caller's own Hub identity (see HubSelf). */
export type HubSelf = Static<typeof HubSelf>;

/** What a peer mention names: the peer's stable Agent Hub id. */
export const HubPeerSubject = obj({ agentId: str({ min: 1, max: 200 }) });

/** What a peer mention names (see HubPeerSubject). */
export type HubPeerSubject = Static<typeof HubPeerSubject>;

/** Agent Hub peers as composer mentions: a typed mention of another harness session in the same room. */
export const HubPeerMention = defineMentionType(roamHubPlugin.id("peer"), HubPeerSubject);

/** The plugin's own store (server only): each session's opt-in row. */
export const HubStore = roamHubPlugin.local("store", {
  version: 1,
  params: {},
  members: {
    settings: queries(HubSettingsState, { ofSession: obj({ session: SessionId }) }),
    read: method(obj({ session: SessionId }), union([HubSettingsRow, nul()])),
    list: method(obj({}), arr(HubSettingsRow)),
    setEnabled: method(obj({ session: SessionId, enabled: bool() }), HubSettingsRow),
    setKeepListening: method(obj({ session: SessionId, keepListening: bool() }), HubSettingsRow),
    forget: method(obj({ session: SessionId })),
  },
});

/** Session `session`'s Agent Hub opt-in, owner-only: its Settings controls hold this. */
export const HubSessionSettings = roamHubPlugin.remote("settings", {
  version: 1,
  params: { session: SessionId },
  hostAddress: () => Server(),
  admission: obj({}),
  state: { enabled: bool(), keepListening: bool() },
  methods: {
    setEnabled: method(obj({ enabled: bool() }), HubSettingsState),
    setKeepListening: method(obj({ keepListening: bool() }), HubSettingsState),
  },
});

/**
 * The peers a session in room may mention or reach, read on the server: listed for the composer and for mentions'
 * expansion. Admitted for people present at the session and for the session's own worker.
 */
export const HubPeers = roamHubPlugin.remote("peers", {
  version: 1,
  params: { session: SessionId },
  hostAddress: () => Server(),
  admission: obj({}),
  methods: {
    list: method(obj({}), arr(HubPeer)),
    resolve: method(obj({ agentId: str({ min: 1, max: 200 }) }), union([HubPeer, nul()])),
  },
});

/** Who may call the broker: only a session's worker (the server derives its session from the principal). */
export const HubBroker = roamHubPlugin.remote("broker", {
  version: 1,
  params: {},
  hostAddress: () => Server(),
  admission: obj({}),
  methods: {
    listAgents: method(obj({}), obj({ self: HubSelf, agents: arr(HubAgent) })),
    send: method(
      obj({
        to: str({ min: 1 }),
        summary: str({ min: 1 }),
        body: str({ min: 1 }),
        kind: opt(oneOf("task", "reply", "question", "progress", "system")),
        files: opt(arr(str())),
        acceptance_criteria: opt(str()),
        thread_id: opt(str()),
        offline_policy: opt(oneOf("strict", "enqueue")),
      }),
      HubSendResult,
    ),
    reply: method(
      obj({
        thread_id: str({ min: 1 }),
        summary: str({ min: 1 }),
        body: str({ min: 1 }),
        kind: opt(oneOf("reply", "question", "progress")),
        files: opt(arr(str())),
      }),
      HubSendResult,
    ),
    rename: method(
      obj({ name: opt(str({ min: 1 })), title: opt(str()) }),
      obj({ agent: HubAgent }),
    ),
    wait: method(
      obj({
        thread_id: opt(str()),
        wait_ms: opt(int({ min: 0, max: 60_000 })),
        after_seq: opt(int({ min: 1 })),
      }),
      obj({ messages: arr(HubMessage) }),
    ),
    blackboard: method(
      obj({
        action: oneOf("get", "patch"),
        goal: opt(str()),
        decisions: opt(arr(str())),
        active_files: opt(arr(str())),
        verification: opt(str()),
        notes: opt(str()),
      }),
      obj({ blackboard: HubBlackboard }),
    ),
    claim: method(
      obj({
        action: oneOf("list", "claim", "release"),
        files: opt(arr(str())),
        reason: opt(str()),
      }),
      obj({ claims: arr(HubClaim) }),
    ),
  },
});

/** The worker's tools' namespace line. */
export const HUB_DESCRIPTION =
  "Agent Hub: collaborate with other harness sessions in this workspace room.";
