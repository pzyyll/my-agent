// Global Event Center connection and automatic per-session delivery identities. The connection has one Event Center
// API key (management scopes plus deliveries:consume) in Pi Vault and, from older versions, an optional legacy GitHub
// token that stays untouched and is never read for active GitHub operations. The plugin creates each session's or
// server plugin's Event Center consumer and stores only its id; delivery clients reuse the global key with that
// consumer id. Session settings ensure this binding on read and expose the copyable Consumer ID for MCP targeting.
// No per-consumer key ever enters a thing state read by a page or agent.
import { type Ctx, type FacetHost, type PiRoamPrincipal, type Static, arr, method, nul, obj, str, union, invalid, query } from "@earendil-works/pi-roam/v1";
import { admitOwner, OneThing, thingServer } from "@earendil-works/pi-roam/v1/server";
import { Secrets, withSecret } from "@earendil-works/pi-roam/v1/server/secrets";
import { EventCenterClient, type ConsumerState } from "@event-center/sdk";
import { EventCenterSettings, EventCenterSettingsKind } from "./contract.ts";
import { eventCenterPlugin } from "./plugin.ts";

type Context = Ctx<PiRoamPrincipal>;
type Slot = "token" | "github";
const fields = { baseUrl: str(), session: str(), consumerId: str(), admin: str(), consumer: str(), github: str() };
const Row = obj(fields);
type Config = Static<typeof Row>;
const Table = eventCenterPlugin.table("connection", { version: 1, columns: { id: str(), ...fields }, key: ["id"] });
const Store = eventCenterPlugin.local("connection-store", {
  version: 1, params: {}, members: { read: method(obj({}), union([Row, nul()])), save: method(Row, nul()) },
});

// Session IDs are UUIDs. Provider queues share this mapping table but never feed SessionControl.
// `token` stays in the table schema so rows written by older versions survive upgrades. New rows store an empty
// string; old per-consumer Vault tokens are deleted when found and are never read or used for delivery.
const PROVIDER_PREFIX = "plugin:";
const ConsumerRow = obj({ session: str(), baseUrl: str(), consumerId: str(), token: str() });
type SessionConsumer = Static<typeof ConsumerRow>;
const SessionsTable = eventCenterPlugin.table("session-consumers", {
  version: 1, columns: { session: str(), baseUrl: str(), consumerId: str(), token: str() }, key: ["session"],
});
const SessionStore = eventCenterPlugin.local("session-consumers", {
  version: 1, params: {}, members: {
    list: method(obj({}), arr(ConsumerRow)), get: method(obj({ session: str() }), union([ConsumerRow, nul()])),
    put: method(ConsumerRow, nul()), remove: method(obj({ session: str() }), nul()),
  },
});

function environment(): Config {
  const env = process.env;
  return {
    baseUrl: env.EVENT_CENTER_URL?.trim().replace(/\/+$/, "") ?? "", session: env.EVENT_CENTER_SESSION?.trim() ?? "",
    consumerId: env.EVENT_CENTER_CONSUMER_ID?.trim() ?? "", admin: env.EVENT_CENTER_ADMIN_KEY?.trim() ?? "",
    consumer: env.EVENT_CENTER_CONSUMER_KEY?.trim() ?? "", github: env.EVENT_CENTER_GITHUB_TOKEN?.trim() ?? "",
  };
}
function endpoint(value: string) {
  let url: URL;
  try { url = new URL(value.trim()); } catch { throw invalid("args", "Enter an HTTPS origin"); }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(local && url.protocol === "http:")) || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw invalid("args", "Use an HTTPS origin without credentials, path, query or fragment");
  }
  return url.origin;
}
function view(row: Config | null) {
  let baseUrl = row?.baseUrl ?? environment().baseUrl;
  if (!row && baseUrl) { try { baseUrl = endpoint(baseUrl); } catch { baseUrl = ""; } }
  return { configured: !!row, baseUrl, token: !!(row ? row.admin : environment().admin), github: !!(row ? row.github : environment().github) };
}
async function binding(ctx: Context) {
  const thing = (await ctx.get(OneThing, { kind: EventCenterSettingsKind.name })).thing.value;
  if (!thing) throw new Error("Event Center settings are not ready");
  return { thing, secrets: await ctx.get(Secrets, {}) };
}
async function readSecret(ctx: Context, token: string): Promise<string> {
  if (!token) return "";
  const { thing, secrets } = await binding(ctx);
  return withSecret(secrets, { thing, token }, (bytes) => new TextDecoder().decode(bytes), ctx);
}
async function putSecret(ctx: Context, value: string): Promise<string> {
  const { thing, secrets } = await binding(ctx);
  const bytes = new TextEncoder().encode(value);
  try { return await secrets.put({ thing, value: bytes }, ctx); } finally { bytes.fill(0); }
}
async function replaceSecret(ctx: Context, token: string, value: string): Promise<void> {
  const { thing, secrets } = await binding(ctx);
  const bytes = new TextEncoder().encode(value);
  try { await secrets.replace({ thing, token, value: bytes }, ctx); } finally { bytes.fill(0); }
}
async function removeSecret(ctx: Context, token: string): Promise<void> {
  if (!token) return;
  const { thing, secrets } = await binding(ctx);
  await secrets.remove({ thing, token }, ctx);
}

export type SettingsService = ReturnType<typeof serveSettings>;
export function serveSettings(host: FacetHost<PiRoamPrincipal>, changed: () => void) {
  // Only the current runner may update the session. Clearing or replacing its entry retires its callbacks.
  type StreamListener = (state: ConsumerState | "unknown") => void;
  const observations = new Map<string, { baseUrl: string; consumerId: string; state: ConsumerState }>();
  const streamListeners = new Map<string, Set<StreamListener>>();
  function notifyStream(session: string, state: ConsumerState | "unknown") {
    const listeners = streamListeners.get(session);
    if (!listeners) return;
    for (const listener of [...listeners]) {
      try {
        listener(state);
      } catch {
        // The observer's context ended before its detach ran.
      }
    }
  }
  function markChanged() {
    observations.clear();
    for (const session of streamListeners.keys()) notifyStream(session, "unknown");
    changed();
  }
  function trackConsumer(session: string, baseUrl: string, consumerId: string) {
    const current = { baseUrl, consumerId, state: "connecting" as ConsumerState };
    observations.set(session, current);
    notifyStream(session, current.state);
    return (state: ConsumerState) => {
      if (observations.get(session) !== current || current.state === state) return;
      current.state = state;
      notifyStream(session, state);
    };
  }
  function consumerState(session: string, baseUrl: string, consumerId: string): ConsumerState | "unknown" {
    const current = observations.get(session);
    return current && current.baseUrl === baseUrl && current.consumerId === consumerId ? current.state : "unknown";
  }
  function followConsumer(session: string, onChange: StreamListener) {
    let listeners = streamListeners.get(session);
    if (!listeners) {
      listeners = new Set();
      streamListeners.set(session, listeners);
    }
    listeners.add(onChange);
    return {
      value: (observations.get(session)?.state ?? "unknown") as ConsumerState | "unknown",
      detach: () => {
        const current = streamListeners.get(session);
        if (!current) return;
        current.delete(onChange);
        if (current.size === 0) streamListeners.delete(session);
      },
    };
  }
  thingServer(host, EventCenterSettingsKind, { implement: () => ({}) });
  host.serve(Store, (_params, self) => {
    const table = self.table(Table);
    return {
      read: (_args, ctx) => self.tx(async (tx) => { const row = await tx.get(table, { id: "global" }); if (!row) return null; const { id: _id, ...rest } = row; return rest; }, ctx),
      save: (row, ctx) => self.tx(async (tx) => { tx.put(table, { id: "global", ...row }); return null; }, ctx),
    };
  }, { untraced: true });
  host.serve(SessionStore, (_params, self) => {
    const table = self.table(SessionsTable);
    return {
      list: async (_args, ctx) => { const rows = []; for await (const row of table.rows(query(SessionsTable), ctx)) rows.push(row); return rows; },
      get: ({ session }, ctx) => self.tx(async (tx) => (await tx.get(table, { session })) ?? null, ctx),
      put: (row, ctx) => self.tx(async (tx) => { tx.put(table, row); return null; }, ctx),
      remove: ({ session }, ctx) => self.tx(async (tx) => { tx.delete(table, { session }); return null; }, ctx),
    };
  }, { untraced: true });
  let previous = Promise.resolve();
  function edit<T>(fn: () => Promise<T>) { const result = previous.then(fn); previous = result.then(() => {}, () => {}); return result; }
  async function discardLegacyToken(ctx: Context, store: { put: (row: SessionConsumer, ctx: Context) => Promise<unknown> }, row: SessionConsumer) {
    if (!row.token) return;
    try { await removeSecret(ctx, row.token); } catch { /* the old credential is unused; never block the mapping on cleanup */ }
    try { await store.put({ ...row, token: "" }, ctx); } catch { /* retry cleanup on the next use */ }
  }
  async function discardLegacySecrets(ctx: Context) {
    const store = await ctx.get(SessionStore, {});
    for (const row of await store.list({}, ctx)) await discardLegacyToken(ctx, store, row);
  }
  async function clearSessionConsumers(ctx: Context) {
    const store = await ctx.get(SessionStore, {});
    for (const row of await store.list({}, ctx)) {
      if (row.token) await removeSecret(ctx, row.token).catch(() => {});
      await store.remove({ session: row.session }, ctx);
    }
  }
  async function connection(ctx: Context, slots: Slot[] = []) {
    const row = await (await ctx.get(Store, {})).read({}, ctx);
    if (!row) return { ...environment(), configured: false, token: environment().admin, githubUrl: process.env.EVENT_CENTER_GITHUB_API_URL?.trim() || undefined };
    const config = { baseUrl: row.baseUrl, admin: row.admin, github: row.github, consumer: "", consumerId: "", session: "", configured: true, githubUrl: process.env.EVENT_CENTER_GITHUB_API_URL?.trim() || undefined };
    for (const slot of slots) {
      const token = slot === "token" ? row.admin : row.github;
      const value = await readSecret(ctx, token);
      if (slot === "token") config.admin = value; else config.github = value;
    }
    return config;
  }
  const provisioning = new Map<string, Promise<{ consumerId: string }>>();
  async function ensureConsumer(ctx: Context, session: string) {
    return provision(ctx, session, await connection(ctx, ["token"]));
  }
  async function provision(ctx: Context, session: string, config: { baseUrl: string; admin: string }) {
    if (!config.baseUrl || !config.admin) throw new Error("event-center: configure the Event Center URL and token in global settings first");
    const cacheKey = `${config.baseUrl}|${session}`;
    const old = provisioning.get(cacheKey); if (old) return old;
    const work = (async () => {
      const store = await ctx.get(SessionStore, {});
      const cached = await store.get({ session }, ctx);
      if (cached && cached.baseUrl === config.baseUrl && cached.consumerId) {
        return { consumerId: cached.consumerId };
      }
      const client = new EventCenterClient({ baseUrl: config.baseUrl, apiKey: config.admin });
      const name = `pi-roam-${session}`;
      let consumer: any;
      for (let cursor: string | undefined, seen = new Set<string>(); ; ) {
        const page = await client.listConsumers(`?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
        consumer = (page.items ?? []).find((item: any) => item.name === name);
        if (consumer || !page.next_cursor || seen.has(page.next_cursor)) break;
        seen.add(page.next_cursor); cursor = page.next_cursor;
      }
      if (!consumer) {
        try { consumer = await client.createConsumer({ name }); }
        catch (error: any) {
          if (error?.status !== 409) throw error;
          const page = await client.listConsumers("?limit=100");
          consumer = (page.items ?? []).find((item: any) => item.name === name);
        }
      }
      if (!consumer?.id || consumer.status === "disabled") throw new Error("event-center: this session's consumer is unavailable");
      await store.put({ session, baseUrl: config.baseUrl, consumerId: consumer.id, token: "" }, ctx);
      if (!session.startsWith(PROVIDER_PREFIX)) markChanged();
      return { consumerId: consumer.id };
    })();
    provisioning.set(cacheKey, work);
    try { return await work; } finally { provisioning.delete(cacheKey); }
  }
  async function listSessionConsumers(ctx: Context) {
    const config = await connection(ctx, ["token"]);
    if (!config.baseUrl || !config.admin) return { configured: false as const, baseUrl: "", apiKey: "", items: [] };
    const items: { session: string; consumerId: string }[] = [];
    for (const row of await (await ctx.get(SessionStore, {})).list({}, ctx)) {
      if (row.session.startsWith(PROVIDER_PREFIX) || row.baseUrl !== config.baseUrl || !row.consumerId) continue;
      items.push({ session: row.session, consumerId: row.consumerId });
    }
    return { configured: true as const, baseUrl: config.baseUrl, apiKey: config.admin, items };
  }
  async function listConsumers(ctx: Context) {
    const listing = await listSessionConsumers(ctx);
    return listing.items.map((item) => ({ ...item, baseUrl: listing.baseUrl, apiKey: listing.apiKey }));
  }
  host.serve(EventCenterSettings, (_params, _principal, _admitted, self) => {
    const store = self.get(Store, {});
    const update = (ctx: Context, slot: Slot, input?: string) => edit(async () => {
      const row = await store.read({}, ctx);
      if (!row) throw invalid("args", "Save the Event Center URL first");
      const column = slot === "token" ? "admin" : "github";
      const token = row[column];
      if (input === undefined) {
        await store.save({ ...row, [column]: "" }, ctx);
        if (slot === "token") await discardLegacySecrets(ctx);
        markChanged();
        await removeSecret(ctx, token);
        return view({ ...row, [column]: "" });
      }
      if (!/^[!-~]+$/.test(input.trim())) throw invalid("args", "Invalid credential");
      if (token) await replaceSecret(ctx, token, input.trim());
      else await store.save({ ...row, [column]: await putSecret(ctx, input.trim()) }, ctx);
      if (slot === "token") await discardLegacySecrets(ctx);
      markChanged();
      return view(await store.read({}, ctx));
    });
    return {
      read: async (_, ctx) => view(await store.read({}, ctx)),
      save: (args, ctx) => edit(async () => {
        const before = await store.read({}, ctx);
        const baseUrl = endpoint(args.baseUrl);
        if (before && before.baseUrl !== baseUrl && before.admin) throw invalid("args", "Remove the Event Center token before changing servers");
        const row = { admin: "", github: "", ...before, baseUrl, session: "", consumerId: "", consumer: "" };
        await store.save(row, ctx);
        if (before && before.baseUrl !== baseUrl) await clearSessionConsumers(ctx);
        markChanged();
        return view(row);
      }),
      setSecret: ({ slot, value }, ctx) => update(ctx, slot, value),
      removeSecret: ({ slot }, ctx) => update(ctx, slot),
    };
  }, { admit: admitOwner, untraced: true });
  // Pin the origin and credentials to one settings snapshot. Never hold the edit lock during a long poll.
  function pluginConsumer(ctx: Context, plugin: string) {
    return edit(async () => {
      const { thing } = await binding(ctx);
      const config = await connection(ctx, ["token"]);
      const identity = await provision(ctx, `${PROVIDER_PREFIX}${thing}:${plugin}`, config);
      return { consumerId: identity.consumerId, baseUrl: config.baseUrl, apiKey: config.admin };
    });
  }
  // Non-provisioning lookup of a session's consumer: absent until a management tool or provider provisioned it.
  async function lookupSessionConsumer(ctx: Context, session: string) {
    const config = await connection(ctx, ["token"]);
    if (!config.baseUrl || !config.admin) return { configured: false as const };
    const row = await (await ctx.get(SessionStore, {})).get({ session }, ctx);
    const consumer = row && row.baseUrl === config.baseUrl && row.consumerId
      ? { baseUrl: config.baseUrl, apiKey: config.admin, consumerId: row.consumerId }
      : undefined;
    return { configured: true as const, ...(consumer ? { consumer } : {}) };
  }
  return { connection, ensureConsumer, pluginConsumer, listSessionConsumers, listConsumers, lookupSessionConsumer, trackConsumer, consumerState, followConsumer };
}
