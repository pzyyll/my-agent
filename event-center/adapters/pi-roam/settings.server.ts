// Event Center global connection settings (kept for the independent Provider compatibility path and upgrades) and
// per-session receiver bindings. A session pairs by exchanging a one-time connection link for a long-lived receiver
// token; the token is stored in Pi Vault under a reference owned by that session, and the binding row keeps only the
// reference plus connection metadata. Session delivery reads only the session's own ReceiverClient. The global
// management key and old environment variables never start session consumption or provision session consumers.
import { type Ctx, type FacetHost, type PiRoamPrincipal, type Static, arr, method, nul, obj, str, union, invalid, query } from "@earendil-works/pi-roam/v1";
import { admitOwner, OneThing, thingServer } from "@earendil-works/pi-roam/v1/server";
import { Secrets, withSecret } from "@earendil-works/pi-roam/v1/server/secrets";
import { ConnectionLinkError, EventCenterClient, EventCenterError, ReceiverClient, pairReceiverFromLink, type ConsumerState } from "@event-center/sdk";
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

// Session IDs are UUIDs. Provider queues share this legacy mapping table but never feed SessionControl.
// `token` stays in the table schema so rows written by older versions survive upgrades; new rows store an empty
// string. Old per-consumer Vault tokens are deleted when found and are never read or used for delivery.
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

// Per-session receiver bindings. `vaultRef` is this session's own Vault reference for its receiver token and is
// never returned to pages, tools or errors. Old session-consumers rows stay untouched (display-only legacy consumer
// id) and never authorize or start consumption.
const BindingRow = obj({
  session: str(), baseUrl: str(), connectionId: str(), consumerId: str(), name: str(),
  vaultRef: str(), pairedAt: str(), status: str(),
});
type Binding = Static<typeof BindingRow>;
const BindingsTable = eventCenterPlugin.table("session-bindings", {
  version: 1,
  columns: {
    session: str(), baseUrl: str(), connectionId: str(), consumerId: str(), name: str(),
    vaultRef: str(), pairedAt: str(), status: str(),
  },
  key: ["session"],
});
const BindingStore = eventCenterPlugin.local("session-bindings", {
  version: 1, params: {}, members: {
    list: method(obj({}), arr(BindingRow)), get: method(obj({ session: str() }), union([BindingRow, nul()])),
    put: method(BindingRow, nul()), remove: method(obj({ session: str() }), nul()),
  },
});

/** Safe connection state for one session: never contains the receiver token, the Vault reference or the link. */
export type ConnectionState = {
  state: "unpaired" | "active" | "revoked";
  consumerId?: string;
  connectionId?: string;
  pairedAt?: string;
  name?: string;
  /** Old plugin consumer id kept for display only; never used for authorization or delivery. */
  legacyConsumerId?: string;
};
/** Restricted receiver client for one session. The token lives only inside the ReceiverClient. */
export type SessionReceiver = {
  client: ReceiverClient;
  consumerId: string;
  connectionId: string;
  baseUrl: string;
};
/** Metadata of one active session binding, without credentials. */
export type SessionBinding = { session: string; consumerId: string; connectionId: string; baseUrl: string; pairedAt: string };

/** Host hooks the runner manager provides: global settings changed, one session binding changed, stop one runner. */
export type SettingsEvents = {
  settingsChanged(): void;
  bindingChanged(session: string): void;
  stopSession(session: string): Promise<void>;
};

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
export function serveSettings(host: FacetHost<PiRoamPrincipal>, events: SettingsEvents) {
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
    events.settingsChanged();
  }
  function resetConsumer(session: string) {
    observations.delete(session);
    notifyStream(session, "unknown");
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
  function consumerState(session: string, baseUrl?: string, consumerId?: string): ConsumerState | "unknown" {
    const current = observations.get(session);
    if (!current) return "unknown";
    if (baseUrl !== undefined && current.baseUrl !== baseUrl) return "unknown";
    if (consumerId !== undefined && current.consumerId !== consumerId) return "unknown";
    return current.state;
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
  host.serve(BindingStore, (_params, self) => {
    const table = self.table(BindingsTable);
    return {
      list: async (_args, ctx) => { const rows = []; for await (const row of table.rows(query(BindingsTable), ctx)) rows.push(row); return rows; },
      get: ({ session }, ctx) => self.tx(async (tx) => (await tx.get(table, { session })) ?? null, ctx),
      put: (row, ctx) => self.tx(async (tx) => { tx.put(table, row); return null; }, ctx),
      remove: ({ session }, ctx) => self.tx(async (tx) => { tx.delete(table, { session }); return null; }, ctx),
    };
  }, { untraced: true });
  let previous = Promise.resolve();
  function edit<T>(fn: () => Promise<T>) { const result = previous.then(fn); previous = result.then(() => {}, () => {}); return result; }
  const sessionQueues = new Map<string, Promise<void>>();
  function withSessionLock<T>(session: string, fn: () => Promise<T>): Promise<T> {
    const previousWork = sessionQueues.get(session) ?? Promise.resolve();
    const result = previousWork.then(fn);
    const tail = result.then(() => {}, () => {});
    sessionQueues.set(session, tail);
    void tail.then(() => { if (sessionQueues.get(session) === tail) sessionQueues.delete(session); });
    return result;
  }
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

  // Provider compatibility path only: provider queues use the legacy global management credential and the shared
  // session-consumers mapping table (plugin: prefix). It never reads session bindings or receiver tokens.
  const provisioning = new Map<string, Promise<{ consumerId: string }>>();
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
      return { consumerId: consumer.id };
    })();
    provisioning.set(cacheKey, work);
    try { return await work; } finally { provisioning.delete(cacheKey); }
  }
  function pluginConsumer(ctx: Context, plugin: string) {
    return edit(async () => {
      const { thing } = await binding(ctx);
      const config = await connection(ctx, ["token"]);
      const identity = await provision(ctx, `${PROVIDER_PREFIX}${thing}:${plugin}`, config);
      return { consumerId: identity.consumerId, baseUrl: config.baseUrl, apiKey: config.admin };
    });
  }

  // Read-only lookup of the legacy mapping row kept for upgrades; display only, never used for authorization.
  async function legacyConsumer(ctx: Context, session: string): Promise<string | undefined> {
    if (session.startsWith(PROVIDER_PREFIX)) return undefined;
    try {
      const row = await (await ctx.get(SessionStore, {})).get({ session }, ctx);
      return row && row.consumerId ? row.consumerId : undefined;
    } catch {
      return undefined;
    }
  }
  function stateOf(row: Binding): ConnectionState {
    const state: ConnectionState = {
      state: row.status === "revoked" ? "revoked" : "active",
      consumerId: row.consumerId,
      connectionId: row.connectionId,
      pairedAt: row.pairedAt,
    };
    if (row.name) state.name = row.name;
    return state;
  }
  async function connectionState(ctx: Context, session: string): Promise<ConnectionState> {
    const row = await (await ctx.get(BindingStore, {})).get({ session }, ctx);
    if (row) return stateOf(row);
    const legacy = await legacyConsumer(ctx, session);
    return legacy ? { state: "unpaired", legacyConsumerId: legacy } : { state: "unpaired" };
  }
  async function receiverFor(ctx: Context, session: string): Promise<SessionReceiver | undefined> {
    const row = await (await ctx.get(BindingStore, {})).get({ session }, ctx);
    if (!row || row.status !== "active" || !row.vaultRef) return undefined;
    let token: string;
    try {
      const { thing, secrets } = await binding(ctx);
      token = await withSecret(secrets, { thing, token: row.vaultRef }, (bytes) => new TextDecoder().decode(bytes), ctx);
    } catch {
      throw new Error("event-center: session connection is unavailable");
    }
    let client: ReceiverClient;
    try { client = new ReceiverClient({ baseUrl: row.baseUrl, token }); }
    catch { throw new Error("event-center: session connection is unavailable"); }
    return { client, consumerId: row.consumerId, connectionId: row.connectionId, baseUrl: row.baseUrl };
  }
  async function listBindings(ctx: Context): Promise<SessionBinding[]> {
    const rows = await (await ctx.get(BindingStore, {})).list({}, ctx);
    return rows
      .filter((row) => row.status === "active" && !row.session.startsWith(PROVIDER_PREFIX) && row.consumerId !== "")
      .map((row) => ({ session: row.session, consumerId: row.consumerId, connectionId: row.connectionId, baseUrl: row.baseUrl, pairedAt: row.pairedAt }));
  }
  const DUPLICATE_BINDING_MESSAGE = "This Event Center Consumer is already connected to another session";
  function safePairError(error: unknown): Error {
    if (error instanceof ConnectionLinkError) return new Error("Enter a valid Event Center connection link");
    if (error instanceof EventCenterError) return new Error(`Event Center pairing failed (HTTP ${error.status})`);
    return new Error("Event Center pairing failed");
  }
  async function connectSession(ctx: Context, session: string, connectionUrl: string): Promise<ConnectionState> {
    if (session.startsWith(PROVIDER_PREFIX)) throw new Error("Event Center pairing failed");
    return withSessionLock(session, async () => {
      let paired: { baseUrl: string; connectionId: string; consumerId: string; token: string };
      try {
        paired = await pairReceiverFromLink(connectionUrl, ctx.abortSignal ? { signal: ctx.abortSignal } : {});
      } catch (error) {
        throw safePairError(error);
      }
      // Verify the freshly exchanged token before touching the current binding. Any lookup failure (network, 5xx,
      // revoked or mismatched binding) fails safely and keeps the existing binding and its runner untouched.
      let name = "";
      try {
        const probe = new ReceiverClient({ baseUrl: paired.baseUrl, token: paired.token });
        const info = await probe.getReceiver(ctx.abortSignal);
        if (info.connection_id !== paired.connectionId || info.consumer_id !== paired.consumerId || info.status !== "active") {
          throw new Error("event-center: receiver binding rejected");
        }
        name = typeof info.name === "string" ? info.name : "";
      } catch (error) {
        if (error instanceof Error && error.message === "event-center: receiver binding rejected") throw new Error("Event Center pairing failed");
        throw safePairError(error);
      }
      // Stop the session's old runner before the binding switches so no old event enters the session after the switch.
      // A failure to stop it aborts the switch; the old binding stays in effect.
      try { await events.stopSession(session); } catch {
        events.bindingChanged(session);
        throw new Error("Event Center pairing failed");
      }
      try {
        const state = await edit(async () => {
          const store = await ctx.get(BindingStore, {});
          const old = await store.get({ session }, ctx);
          // Local duplicate check under the serialized write: one origin+Consumer must never be consumed by two
          // sessions at once. Revoked records do not consume and do not block another session.
          const rows = await store.list({}, ctx);
          const duplicate = rows.find((row) => row.session !== session && row.status === "active" && row.baseUrl === paired.baseUrl && row.consumerId === paired.consumerId);
          if (duplicate) throw new Error(DUPLICATE_BINDING_MESSAGE);
          const vaultRef = await putSecret(ctx, paired.token);
          const row: Binding = {
            session, baseUrl: paired.baseUrl, connectionId: paired.connectionId, consumerId: paired.consumerId,
            name, vaultRef, pairedAt: new Date().toISOString(), status: "active",
          };
          try { await store.put(row, ctx); }
          catch (error) { await removeSecret(ctx, vaultRef).catch(() => {}); throw error; }
          if (old?.vaultRef) await removeSecret(ctx, old.vaultRef).catch(() => {});
          resetConsumer(session);
          return stateOf(row);
        });
        events.bindingChanged(session);
        return state;
      } catch (error) {
        // The previous binding row is intact; wake the host to resume it.
        events.bindingChanged(session);
        if (error instanceof Error && error.message === DUPLICATE_BINDING_MESSAGE) throw new Error(DUPLICATE_BINDING_MESSAGE);
        throw new Error("Event Center pairing failed");
      }
    });
  }
  async function disconnectSession(ctx: Context, session: string): Promise<ConnectionState> {
    return withSessionLock(session, async () => {
      // Failing to stop the old runner aborts the disconnect; the binding stays in effect.
      try { await events.stopSession(session); } catch {
        events.bindingChanged(session);
        throw new Error("Event Center disconnect failed");
      }
      try {
        await edit(async () => {
          const store = await ctx.get(BindingStore, {});
          const old = await store.get({ session }, ctx);
          if (old) {
            await store.remove({ session }, ctx);
            if (old.vaultRef) await removeSecret(ctx, old.vaultRef).catch(() => {});
          }
          resetConsumer(session);
        });
      } catch {
        events.bindingChanged(session);
        throw new Error("Event Center disconnect failed");
      }
      events.bindingChanged(session);
      return connectionState(ctx, session);
    });
  }
  async function markRevoked(ctx: Context, session: string, connectionId: string): Promise<void> {
    let changed = false;
    await edit(async () => {
      const store = await ctx.get(BindingStore, {});
      const row = await store.get({ session }, ctx);
      if (!row || row.connectionId !== connectionId || row.status === "revoked") return;
      await store.put({ ...row, status: "revoked" }, ctx);
      resetConsumer(session);
      changed = true;
    });
    if (changed) events.bindingChanged(session);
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

  return {
    connection, pluginConsumer,
    connectionState, receiverFor, listBindings, connectSession, disconnectSession, markRevoked,
    trackConsumer, consumerState, followConsumer,
  };
}
