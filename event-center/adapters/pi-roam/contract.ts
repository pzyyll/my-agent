// Data-only contracts shared by the server and web facets: the legacy per-tool switches kept for upgrade
// compatibility and the global connection settings. The plugin no longer registers generic management tools or
// serves a worker broker; agents call the external Event Center /mcp server. The management credential never enters
// the worker.
import { admin, bool, method, obj, oneOf, Server, str } from "@earendil-works/pi-roam/v1";
import { toolSwitches } from "@earendil-works/pi-roam/v1/harness";
import { eventCenterPlugin } from "./plugin.ts";
import { messages } from "./messages.ts";

/** Legacy Event Center tool switches in Settings order: stored choices stay valid after the plugin stops registering tools. */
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
] as const;

/**
 * The legacy Event Center tools kind: one native switch per retired tool, kept so upgraded installs remain readable
 * and their stored disabled choices are not reset. It registers no tools and gates nothing.
 */
export const EventCenterToolsKind = eventCenterPlugin.thing("tools", toolSwitches(EVENT_CENTER_SWITCHES, "Event Center"));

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
