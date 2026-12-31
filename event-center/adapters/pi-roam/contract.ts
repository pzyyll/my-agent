// Data-only contracts shared by the server and worker facets: the native per-tool switches for Event Center management
// tools and the server-side admin broker the worker tools call. The management credential never enters the worker.
import { admin, arr, bool, int, unknown, method, obj, oneOf, opt, Server, str } from "@earendil-works/pi-roam/v1";
import { toolSwitches } from "@earendil-works/pi-roam/v1/harness";
import { eventCenterPlugin } from "./plugin.ts";
import { messages } from "./messages.ts";

// Broker parameter schemas stay on the simple builders the Go/Pi host builds contracts from. The session tool
// handlers validate the exact action shapes, filters, literal confirm and path-like arguments on the server.

/** Event Center tool switches in Settings order: the original ten keep their names so stored disabled choices stay valid. */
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

/** The Event Center tools kind: one native switch per management tool, seeded in Pi. */
export const EventCenterToolsKind = eventCenterPlugin.thing("tools", toolSwitches(EVENT_CENTER_SWITCHES, "Event Center"));

/** Worker-only broker: runs management tools with Vault credentials and the Event Center consumer owned by this session. */
export const EventCenterAdmin = eventCenterPlugin.remote("admin", {
  version: 1,
  params: {},
  hostAddress: () => Server(),
  admission: obj({}),
  methods: {
    listSources: method(obj({ query: opt(str()), page: opt(bool()) }), unknown()),
    watchGithubRepository: method(obj({
      repository: str({ min: 1 }),
      name: opt(str()),
      register: opt(bool()),
      consumer_id: opt(str()),
      registerEvents: opt(arr(str())),
      filter: opt(unknown()),
    }), unknown()),
    watchGithubReleases: method(obj({
      repository: str({ min: 1 }),
      name: opt(str()),
      interval_seconds: opt(int({ min: 30, max: 86400 })),
      include_prereleases: opt(bool()),
      consumer_id: opt(str()),
    }), unknown()),
    createWebhook: method(obj({ name: str({ min: 1 }), verification_type: opt(oneOf("hmac_sha256", "bearer")) }), unknown()),
    listSubscriptions: method(obj({ query: opt(str()), page: opt(bool()) }), unknown()),
    manageSubscription: method(obj({
      action: oneOf("create", "update", "pause", "resume"),
      source_id: opt(unknown()),
      subscription_id: opt(unknown()),
      filter: opt(unknown()),
    }), unknown()),
    subscribe: method(obj({ source_id: str(), filter: opt(unknown()) }), unknown()),
    setSubscriptionConditions: method(obj({ subscription_id: str(), conditions: arr(unknown()) }), unknown()),
    setSubscriptionRules: method(obj({ subscription_id: str(), rules: arr(unknown()) }), unknown()),
    getSubscription: method(obj({ subscription_id: str({ min: 1 }) }), unknown()),
    previewSubscription: method(obj({
      source_id: opt(unknown()),
      subscription_id: opt(unknown()),
      filter: opt(unknown()),
      event_id: opt(unknown()),
    }), unknown()),
    checkGithubHook: method(obj({
      source_id: str({ min: 1 }),
      subscription_id: opt(unknown()),
      events: opt(unknown()),
    }), unknown()),
    addGithubHookEvents: method(obj({ source_id: str({ min: 1 }), events: unknown(), confirm: unknown() }), unknown()),
    getEvent: method(obj({ event_id: str({ min: 1 }) }), unknown()),
    listDeliveries: method(obj({
      subscription_id: str({ min: 1 }),
      event_id: opt(unknown()),
      status: opt(unknown()),
      limit: opt(unknown()),
      cursor: opt(unknown()),
    }), unknown()),
    replayEvent: method(obj({
      event_id: str({ min: 1 }),
      subscription_id: str({ min: 1 }),
      idempotency_key: unknown(),
      confirm: unknown(),
    }), unknown()),
    unsubscribe: method(obj({ subscription_id: str() }), unknown()),
    pause: method(obj({ source_id: str() }), unknown()),
    resume: method(obj({ source_id: str() }), unknown()),
    history: method(obj({ query: opt(str()), page: opt(bool()) }), unknown()),
  },
});

export const EventCenterSettingsKind = eventCenterPlugin.thing("settings", {
  version: 1,
  seed: { name: "Event Center", input: {} },
  input: obj({}),
  ticks: { view: { label: messages.message("view"), atLeast: admin, for: "people", gives: [] } },
});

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
