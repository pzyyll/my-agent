// Data-only contracts shared by the server and worker facets: the native per-tool switches for Event Center management
// tools and the server-side admin broker the worker tools call. The management credential never enters the worker.
import { admin, arr, bool, int, unknown, method, obj, oneOf, opt, Server, SessionId, str } from "@earendil-works/pi-roam/v1";
import { toolSwitches } from "@earendil-works/pi-roam/v1/harness";
import { eventCenterPlugin } from "./plugin.ts";
import { messages } from "./messages.ts";

/** Event Center tool verbs, one switch each, in Settings order. */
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
] as const;

/** The Event Center tools kind: one native switch per management tool, seeded in Pi. */
export const EventCenterToolsKind = eventCenterPlugin.thing("tools", toolSwitches(EVENT_CENTER_SWITCHES, "Event Center"));

/** Every operation a trusted person can approve for a session and repository (or "*" for repository-independent tools). */
export const GRANT_OPERATIONS = [...EVENT_CENTER_SWITCHES, "register_hook", "rotate_secret"] as const;
const GrantOperation = oneOf(...GRANT_OPERATIONS);

/** A trusted person's explicit approval, bound to one session and one repository (or "*"). */
export const EventCenterGrant = obj({
  session: SessionId,
  repository: str({ min: 1 }),
  operations: arr(GrantOperation),
  approvedAt: str(),
});

/**
 * Owner-only approval API. A worker tool call never grants itself permission: the machine owner (a person) must
 * approve the session + repository + exact operations first. Approvals are held in server memory and default to deny.
 */
export const EventCenterGrants = eventCenterPlugin.remote("grants", {
  version: 1,
  params: {},
  hostAddress: () => Server(),
  admission: obj({}),
  methods: {
    approve: method(obj({ session: SessionId, repository: str({ min: 1 }), operations: arr(GrantOperation) }), EventCenterGrant),
    revoke: method(obj({ session: SessionId, repository: str({ min: 1 }) }), obj({ revoked: bool() })),
    list: method(obj({}), arr(EventCenterGrant)),
  },
});

/** Worker-only broker: runs management tools on the server with the separate EVENT_CENTER_ADMIN_KEY and GitHub token. */
export const EventCenterAdmin = eventCenterPlugin.remote("admin", {
  version: 1,
  params: {},
  hostAddress: () => Server(),
  admission: obj({}),
  methods: {
    listSources: method(obj({ query: opt(str()) }), unknown()),
    watchGithubRepository: method(obj({
      repository: str({ min: 1 }),
      name: opt(str()),
      register: opt(bool()),
      consumer_id: opt(str()),
      registerEvents: opt(arr(str())),
    }), unknown()),
    watchGithubReleases: method(obj({
      repository: str({ min: 1 }),
      name: opt(str()),
      interval_seconds: opt(int({ min: 30, max: 86400 })),
      include_prereleases: opt(bool()),
      consumer_id: opt(str()),
    }), unknown()),
    createWebhook: method(obj({ name: str({ min: 1 }), verification_type: opt(oneOf("hmac_sha256", "bearer")) }), unknown()),
    listSubscriptions: method(obj({ query: opt(str()) }), unknown()),
    subscribe: method(obj({ consumer_id: str(), source_id: str(), filter: opt(unknown()) }), unknown()),
    unsubscribe: method(obj({ subscription_id: str() }), unknown()),
    pause: method(obj({ source_id: str() }), unknown()),
    resume: method(obj({ source_id: str() }), unknown()),
    history: method(obj({ query: opt(str()) }), unknown()),
  },
});

export const EventCenterSettingsKind = eventCenterPlugin.thing("settings", {
  version: 1,
  seed: { name: "Event Center", input: {} },
  input: obj({}),
  ticks: { view: { label: messages.message("view"), atLeast: admin, for: "people", gives: [] } },
});

const connection = { baseUrl: str({ max: 2048 }), consumerId: str({ max: 128 }), session: str({ max: 128 }) };
const status = obj({ ...connection, configured: bool(), admin: bool(), consumer: bool(), github: bool() });
const slot = oneOf("admin", "consumer", "github");
export const EventCenterSettings = eventCenterPlugin.remote("settings-api", {
  version: 1, params: {}, hostAddress: () => Server(), admission: obj({}),
  methods: {
    read: method(obj({}), status),
    save: method(obj(connection), status),
    setSecret: method(obj({ slot, value: str({ min: 1, max: 8192 }) }), status),
    removeSecret: method(obj({ slot }), status),
  },
});
