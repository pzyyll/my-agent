// Data-only contracts shared by the server, worker and web facets: the host tool switches (kept so upgraded installs
// keep their stored choices, with one switch for the platform event_connection tool), the global connection settings
// kept for Provider compatibility and the worker-only broker for a session's own connection. Management tools and
// credentials stay outside the worker.
import { admin, bool, method, obj, oneOf, opt, Server, str, type Static } from "@earendil-works/pi-roam/v1";
import { toolSwitches } from "@earendil-works/pi-roam/v1/harness";
import { eventCenterPlugin } from "./plugin.ts";
import { messages } from "./messages.ts";

/**
 * Event Center tool switches in Settings order. The retired business tool switches keep their names so stored choices
 * stay valid; they gate nothing. `event_connection` is the switch of the platform tool that pairs, inspects and
 * disconnects this session's own Event Center connection.
 */
export const EVENT_CENTER_SWITCHES = [
  "list_sources",
  "watch_github_repository",
  "watch_github_releases",
  "create_webhook",
  "list_subscriptions",
  "subscribe",
  "unsubscribe",
  "pause",
  "resume",
  "history",
  "check_github_hook",
  "add_github_hook_events",
  "list_deliveries",
  "replay_event",
  "event_connection",
] as const;

/**
 * The Event Center tools kind: host-native switches; only `event_connection` gates a tool, the retired switches stay
 * readable so earlier disabled choices are never reset.
 */
export const EventCenterToolsKind = eventCenterPlugin.thing("tools", toolSwitches(EVENT_CENTER_SWITCHES, "Event Center"));

/** A session's own connection state. Never contains the receiver token, the Vault reference or the connection link. */
export const EventConnectionStatus = obj({
  state: oneOf("unpaired", "active", "revoked"),
  consumerId: opt(str()),
  connectionId: opt(str()),
  pairedAt: opt(str()),
  name: opt(str()),
  legacyConsumerId: opt(str()),
});
export type EventConnectionStatus = Static<typeof EventConnectionStatus>;

export const EventCenterSettingsKind = eventCenterPlugin.thing("settings", {
  version: 1,
  seed: { name: "Event Center", input: {} },
  input: obj({}),
  ticks: { view: { label: messages.message("view"), atLeast: admin, for: "people", gives: [] } },
});

// The legacy "github" slot stays accepted so a credential saved by an older version can still be read or removed;
// the slimmed plugin never reads it for GitHub requests and offers no entry for it.
const connection = { baseUrl: str({ max: 2048 }) };
const status = obj({ ...connection, configured: bool(), token: bool(), github: bool() });
const slot = oneOf("token", "github");
export const EventCenterSettings = eventCenterPlugin.remote("settings-api", {
  version: 1, params: {}, hostAddress: () => Server(), admission: obj({}),
  methods: {
    read: method(obj({}), status),
    save: method(obj(connection), status),
    setSecret: method(obj({ slot, value: str({ min: 1, max: 8192 }) }), status),
    removeSecret: method(obj({ slot }), status),
  },
});

/**
 * Worker-only broker for the calling session's own connection. There is no session parameter: the server derives the
 * session from the worker principal, so a call cannot target another session. The management credential and the
 * receiver token never enter the worker.
 */
export const EventConnection = eventCenterPlugin.remote("connection", {
  version: 1,
  params: {},
  hostAddress: () => Server(),
  admission: obj({}),
  methods: {
    status: method(obj({}), EventConnectionStatus),
    connect: method(obj({ connectionUrl: str({ min: 1, max: 4096 }) }), EventConnectionStatus),
    disconnect: method(obj({}), EventConnectionStatus),
  },
});
