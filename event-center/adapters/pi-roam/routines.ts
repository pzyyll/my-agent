// Routines contract shared by the server and the web facet. One Event Center subscription is one routine of a
// session. The server authorizes the caller on the current session, filters the read-only directory by each target
// session's read tick, and checks subscription ownership before it reads details or changes anything.
import { arr, bool, int, method, obj, oneOf, opt, str, union, SessionId, type Static, Server } from "@earendil-works/pi-roam/v1";
import { eventCenterPlugin } from "./plugin.ts";

/** Transport state observed from the session's active consumer runner, or unknown without one. */
export const RoutineStream = oneOf("connecting", "connected", "reconnecting", "disconnected", "unknown");
export type RoutineStream = Static<typeof RoutineStream>;

/** One summary condition of a subscription filter: the top-level summary `field` equals any listed value. */
export const RoutineCondition = obj({
  field: str(),
  operator: oneOf("in"),
  values: arr(union([str(), bool(), int()])),
});
export type RoutineCondition = Static<typeof RoutineCondition>;

/** One event rule of a rules filter: one event type with all its summary conditions. */
export const RoutineRule = obj({
  type: str(),
  conditions: arr(RoutineCondition),
});
export type RoutineRule = Static<typeof RoutineRule>;

export const Routine = obj({
  subscriptionId: str(),
  sourceId: str(),
  consumerId: str(),
  name: str(),
  repository: str(),
  kind: oneOf("github", "watcher", "webhook"),
  enabled: bool(),
  sourceStatus: str(),
  consumerStatus: str(),
  types: arr(str()),
  conditions: arr(RoutineCondition),
  rules: arr(RoutineRule),
  excludeActors: arr(str()),
  scopeMode: str(),
  intervalSeconds: opt(int()),
  lastReceivedAt: opt(str()),
  lastDeliveredAt: opt(str()),
  failed: bool(),
});
export type Routine = Static<typeof Routine>;

export const RoutineDelivery = obj({
  id: str(),
  type: str(),
  status: str(),
  receivedAt: opt(str()),
  deliveredAt: opt(str()),
  attempts: int(),
  maxAttempts: int(),
  error: opt(str()),
});
export type RoutineDelivery = Static<typeof RoutineDelivery>;

export const RoutineSnapshot = obj({
  configured: bool(),
  canEdit: bool(),
  stream: RoutineStream,
  // The session's bound Consumer ID, shown in the session settings for Event Center MCP calls (consumer_id).
  consumerId: opt(str()),
  items: arr(Routine),
});
export type RoutineSnapshot = Static<typeof RoutineSnapshot>;

export const RoutineDirectoryEntry = obj({
  session: SessionId,
  total: int({ min: 1 }),
  enabled: int({ min: 0 }),
  paused: int({ min: 0 }),
});
export type RoutineDirectoryEntry = Static<typeof RoutineDirectoryEntry>;

export const RoutineDirectory = obj({
  configured: bool(),
  items: arr(RoutineDirectoryEntry),
});
export type RoutineDirectory = Static<typeof RoutineDirectory>;

export const RoutineDetail = obj({ routine: Routine, deliveries: arr(RoutineDelivery) });
export type RoutineDetail = Static<typeof RoutineDetail>;

export const RoutineCheck = obj({
  status: oneOf("verified", "inactive", "missing", "unknown"),
  events: arr(str()),
});
export type RoutineCheck = Static<typeof RoutineCheck>;

export const EventCenterRoutines = eventCenterPlugin.remote("routines", {
  version: 1,
  params: { session: str({ min: 1 }) },
  hostAddress: () => Server(),
  admission: obj({}),
  state: { stream: RoutineStream },
  methods: {
    list: method(obj({}), RoutineSnapshot),
    directory: method(obj({}), RoutineDirectory),
    detail: method(obj({ subscriptionId: str({ min: 1 }) }), RoutineDetail),
    check: method(obj({ subscriptionId: str({ min: 1 }) }), RoutineCheck),
    setEnabled: method(obj({ subscriptionId: str({ min: 1 }), enabled: bool() })),
    remove: method(obj({ subscriptionId: str({ min: 1 }) })),
  },
});
