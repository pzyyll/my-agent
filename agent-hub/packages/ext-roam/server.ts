// The Agent Hub plugin on the server: the settings store (owner-only controls), the worker broker (each call derived
// from the authenticated worker caller), the peer list for mentions, the native tool switches of `HubToolsKind`, and
// the reconciler that owns one Hub binding per eligible session for the server's life.

import {
  type Admission,
  type Admit,
  allow,
  bool,
  type Context,
  type Ctx,
  contribute,
  defineFacet,
  deny,
  eq,
  type FacetHost,
  type PiRoamPrincipal,
  PI_WORKSPACE,
  type Presence,
  query,
  SelectionList,
  SelectionRowKey,
  sessionOf,
  type Reference,
  SessionId,
  type Watchable,
  type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { switchesValue } from "@earendil-works/pi-roam/v1/harness";
import {
  admitOwner,
  callerOfPrincipal,
  givesTo,
  OneThing,
  ServerRuntime,
  type ServerRuntime as ServerRuntimeValue,
  serveSelections,
  WorkspaceKindOf,
} from "@earendil-works/pi-roam/v1/server";
import { serveToolSwitches } from "@earendil-works/pi-roam/v1/server/harness";
import { SessionRemoved } from "@earendil-works/pi-roam/v1/server/sessions";
import { SessionPresence, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { blackboard, claim, listAgents, rename, reply, sendMessage, waitInbox } from "./broker.ts";
import { RoamHubBridge } from "./bridge.ts";
import {
  HUB_SWITCHES,
  HubBroker,
  HubPeers,
  HubSessionSettings,
  type HubSettingsRow,
  HubStore,
  HubToolsKind,
} from "./contract.ts";
import { roamHubPlugin } from "./plugin.ts";
import { selectPeers } from "./peers.ts";
import { isLocalLocation, readSessionSnapshot, roomOfFolder, shouldBind } from "./sessions.ts";

/** Every live session, so sessions with no saved settings can listen by default after a server start. */
const LiveSessions = roamHubPlugin.selection("live-sessions", {
  kinds: [SessionWorkspace],
  depth: "everything",
  sort: [],
});

/** The live session ids under Pi, paged through the server's selection list. */
async function liveSessionIds(root: Ctx<PiRoamPrincipal>, context: Context): Promise<SessionId[]> {
  const found = new Set<SessionId>();
  const held = await root.get(SelectionList, {
    screen: roamHubPlugin.id("live-sessions"),
    selection: LiveSessions.name,
    workspace: PI_WORKSPACE,
  });
  const followed = await held.list.watch(context);
  followed.start(async () => {});
  try {
    const seen = new Set<SelectionRowKey>();
    while (true) {
      const { rows, moreAfter } = held.list.value;
      for (const { row } of rows) {
        if (seen.has(row)) continue;
        seen.add(row);
        found.add(sessionOf(row as WorkspaceId));
      }
      if (!moreAfter) break;
      await held.more(context);
    }
  } finally {
    await followed.stop();
  }
  return [...found];
}

/** How often the reconciler re-reads its enabled sessions when nothing woke it first. */
const RECONCILE_POLL_MS = 200;

/** HubStore's settings table: one row per session whose controls were touched. */
const SettingsTable = roamHubPlugin.table("settings", {
  version: 1,
  columns: { session: SessionId, enabled: bool(), keepListening: bool() },
  key: ["session"],
});

/** The switches value of `HubToolsKind`'s things (every switch on until written). */
const HubSwitches = roamHubPlugin.thingValue(HubToolsKind, "switches", switchesValue(HUB_SWITCHES));

/** Serves `HubStore` on `host`: the opt-in rows, read and written by its owner-only controls and the reconciler. */
function serveStore(host: FacetHost<PiRoamPrincipal>): void {
  host.serve(HubStore, (_params, self) => {
    const settings = self.table(SettingsTable);
    const bySession = self.queries(
      settings,
      {
        map: ({ enabled, keepListening }) => ({ enabled, keepListening }),
        reads: ["enabled", "keepListening"],
      },
      {
        // The key: one row or none.
        ofSession: ({ session }: { session: SessionId }) =>
          query(SettingsTable).where((row) => eq(row.session, session)),
      },
    );
    const rowOf = (row: {
      readonly session: SessionId;
      readonly enabled: boolean;
      readonly keepListening: boolean;
    }): HubSettingsRow => ({
      session: row.session,
      enabled: row.enabled,
      keepListening: row.keepListening,
    });
    return {
      settings: bySession,
      read: ({ session }, ctx) =>
        self.tx(async (tx) => {
          const row = await tx.get(settings, { session });
          return row === undefined ? null : rowOf(row);
        }, ctx),
      list: (_args, ctx) =>
        self.tx(async (tx) => {
          const rows: HubSettingsRow[] = [];
          for await (const row of tx.rows(settings, query(SettingsTable))) rows.push(rowOf(row));
          return rows;
        }, ctx),
      setEnabled: ({ session, enabled }, ctx) =>
        self.tx(async (tx) => {
          const existing = await tx.get(settings, { session });
          const next = { session, enabled, keepListening: existing?.keepListening ?? true };
          tx.put(settings, next);
          return rowOf(next);
        }, ctx),
      setKeepListening: ({ session, keepListening }, ctx) =>
        self.tx(async (tx) => {
          const existing = await tx.get(settings, { session });
          const next = { session, enabled: existing?.enabled ?? true, keepListening };
          tx.put(settings, next);
          return rowOf(next);
        }, ctx),
      forget: ({ session }, ctx) =>
        self.tx(async (tx) => {
          tx.delete(settings, { session });
          return null;
        }, ctx),
    };
  });
}

/** Serves `HubSessionSettings` on `host`: state read live from the store, writes only for the owner. */
function serveSettings(host: FacetHost<PiRoamPrincipal>, bridge: RoamHubBridge): void {
  host.serve(
    HubSessionSettings,
    ({ session }, _principal, _admitted, self) => {
      const store = self.get(HubStore, {});
      const rows = self.liveQuery(store.settings.ofSession, { session }, { first: 1 });
      return {
        enabled: self.derive([rows], ([{ rows: found }]) => found[0]?.enabled ?? true),
        keepListening: self.derive([rows], ([{ rows: found }]) => found[0]?.keepListening ?? true),
        setEnabled: async ({ enabled }, ctx) => {
          const row = await store.setEnabled({ session, enabled }, ctx);
          if (row.enabled) bridge.kick();
          else await bridge.stop(session);
          return { enabled: row.enabled, keepListening: row.keepListening };
        },
        setKeepListening: async ({ keepListening }, ctx) => {
          const row = await store.setKeepListening({ session, keepListening }, ctx);
          bridge.kick();
          return { enabled: row.enabled, keepListening: row.keepListening };
        },
      };
    },
    { admit: admitOwner },
  );
}

const ALLOW: Admission<Record<string, never>> = allow({});
const DENY_WORKER: Admission<Record<string, never>> = deny(
  "agent-hub: only a session's own worker may use these Agent Hub operations",
);
const DENY_PEERS: Admission<Record<string, never>> = deny(
  "agent-hub: no access to this session's Agent Hub peers",
);

/** `HubBroker`'s admission: only a session's worker (never a person or the server acting for one). */
const admitWorker: Admit<typeof HubBroker, PiRoamPrincipal> = (_params, principal, self) =>
  self.derive([], () => (principal.kind === "worker" ? ALLOW : DENY_WORKER));

/** Serves `HubBroker` on `host`: each worker of session S acts only as S, in S's binding room. */
function serveBroker(host: FacetHost<PiRoamPrincipal>, bridge: RoamHubBridge): void {
  host.serve(
    HubBroker,
    (_params, principal, _admitted) => {
      if (principal.kind !== "worker")
        throw new Error("agent-hub: broker admission let a non-worker in");
      const session = principal.session;
      return {
        listAgents: (_args, ctx) => listAgents({ bridge, session }, ctx),
        send: (args, ctx) => sendMessage({ bridge, session }, args, ctx),
        reply: (args, ctx) => reply({ bridge, session }, args, ctx),
        rename: (args, ctx) => rename({ bridge, session }, args, ctx),
        wait: (args, ctx) => waitInbox({ bridge, session }, args, ctx),
        blackboard: (args, ctx) => blackboard({ bridge, session }, args, ctx),
        claim: (args, ctx) => claim({ bridge, session }, args, ctx),
      };
    },
    { admit: admitWorker },
  );
}

/**
 * `HubPeers`'s admission: the session's own worker, the server, or a person present at the session (its answer there,
 * live, as the inbox's own admission reads it).
 */
const admitPeers: Admit<typeof HubPeers, PiRoamPrincipal> = ({ session }, principal, self) => {
  if (principal.kind === "server") return self.derive([], () => ALLOW);
  if (principal.kind === "worker") {
    return self.derive([], () => (principal.session === session ? ALLOW : DENY_PEERS));
  }
  const caller = callerOfPrincipal(principal);
  const kind = self.get(WorkspaceKindOf, { workspace: session }).kind;
  return self.derive([kind, givesTo(self, session, caller)], ([of, answers]) =>
    of === SessionWorkspace.name && Object.hasOwn(answers, session) ? ALLOW : DENY_PEERS,
  );
};

/** Serves `HubPeers` on `host`: the selectable peers of session `session`'s room, read through its binding. */
function servePeers(host: FacetHost<PiRoamPrincipal>, bridge: RoamHubBridge): void {
  host.serve(
    HubPeers,
    ({ session }, _principal, _admitted) => {
      const list = async (ctx: Ctx<PiRoamPrincipal>) => {
        const binding = bridge.bindingOf(session);
        if (binding === undefined) return [];
        const agents = await bridge.http(session, (http) =>
          http.listAgents(binding.room, ctx.abortSignal),
        );
        return selectPeers(agents, { room: binding.room, selfSession: session }).map(
          ({ room: _room, ...peer }) => peer,
        );
      };
      return {
        list: (_args, ctx) => list(ctx),
        resolve: async ({ agentId }, ctx) => {
          try {
            return (await list(ctx)).find((peer) => peer.agentId === agentId) ?? null;
          } catch {
            return null;
          }
        },
      };
    },
    { admit: admitPeers },
  );
}

/** The sessions people have open now: a person holding the session's presence. */
function openSessions(
  presence: Watchable<readonly Presence<typeof SessionPresence, PiRoamPrincipal>[]>,
): Set<SessionId> {
  const open = new Set<SessionId>();
  for (const reference of presence.value) {
    if (reference.principal?.kind === "person") open.add(reference.params.session);
  }
  return open;
}

/** What one reconcile pass reads: the live bridge, the server runtime, the settings store and Roam's presence list. */
type ReconcileDeps = {
  readonly bridge: RoamHubBridge;
  readonly runtime: { readonly value: ServerRuntimeValue };
  readonly store: Reference<typeof HubStore>;
  readonly workers: Watchable<readonly Presence<typeof HubBroker, PiRoamPrincipal>[]>;
  readonly presence: Watchable<readonly Presence<typeof SessionPresence, PiRoamPrincipal>[]>;
};

/**
 * Makes the bridge's bindings match the sessions that should have one now: enabled sessions working in a local
 * folder that are open, running, or listening while closed. Sessions that are not, or are gone, are unregistered.
 */
async function reconcile(
  { bridge, runtime, store, presence, workers }: ReconcileDeps,
  ctx: Ctx<PiRoamPrincipal>,
): Promise<void> {
  const open = openSessions(presence);
  await runtime.value.host.root(async (root) => {
    const live = await liveSessionIds(root, ctx);
    const settings = await store.list({}, root);
    const overrides = new Map(settings.map((row) => [row.session, row]));
    const sessions = new Set<SessionId>([...open, ...bridge.boundSessions()]);
    for (const session of live) {
      const row = overrides.get(session);
      if (row === undefined) sessions.add(session);
      else if (row.enabled && row.keepListening) sessions.add(session);
    }
    for (const row of settings) if (row.keepListening && row.enabled) sessions.add(row.session);
    for (const { principal } of workers.value) {
      if (principal?.kind === "worker") sessions.add(principal.session);
    }
    const device = await root.get(OneThing, { kind: ThisDevice.name });
    const thisDevice = device.thing.value;
    for (const session of sessions) {
      const row = overrides.get(session);
      if (row?.enabled === false) {
        await bridge.stop(session);
        continue;
      }
      try {
        const snapshot = await readSessionSnapshot(root, session, root);
        if (!shouldBind({ settings: row, snapshot, open: open.has(session), thisDevice })) {
          await bridge.stop(session);
          continue;
        }
        const location = snapshot!.location!;
        if (!isLocalLocation(location, thisDevice)) {
          await bridge.stop(session);
          continue;
        }
        await bridge.ensureBinding(session, {
          room: roomOfFolder(location),
          title: snapshot!.title,
        });
        bridge.syncTitle(session, snapshot!.title);
        bridge.syncStatus(session, snapshot!.running);
      } catch (error) {
        if (ctx.abortSignal?.aborted === true) return;
        const detail = error instanceof Error ? error.message : String(error);
        bridge.warn(`agent-hub: could not reconcile session ${session}: ${detail}`);
      }
    }
  }, ctx);
}

/** Resolves after `ms`, or when `setWake`'s wake is called, or when `ctx` aborts. */
function sleepUntilWake(
  ms: number,
  ctx: Context,
  setWake: (wake: (() => void) | undefined) => void,
): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ctx.abortSignal?.removeEventListener("abort", finish);
      setWake(undefined);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    timer.unref?.();
    ctx.abortSignal?.addEventListener("abort", finish, { once: true });
    setWake(finish);
  });
}

/** The server facet: every server-side piece of the plugin. */
export default defineFacet((host, self) => {
  const bridge = new RoamHubBridge({ warn: (message) => console.warn(message) });
  serveStore(host);
  serveSelections(host, [LiveSessions]);
  serveSettings(host, bridge);
  serveBroker(host, bridge);
  servePeers(host, bridge);
  serveToolSwitches(host, HubToolsKind, HUB_SWITCHES, HubSwitches);

  self.contribute(SessionRemoved, async (session, ctx) => {
    await bridge.stop(session);
    await (await ctx.get(HubStore, {})).forget({ session }, ctx);
  });

  const workers = host.references(HubBroker);
  const presence = host.references(SessionPresence);
  let wake: (() => void) | undefined;
  bridge.setKick(() => wake?.());

  contribute(host, roamHubPlugin.id("bridge"), (routine) => {
    const runtime = routine.registry(ServerRuntime);
    bridge.attachRuntime(runtime);
    const store = routine.get(HubStore, {});
    routine.on(workers, () => bridge.kick());
    routine.on(presence, () => {
      bridge.kick();
    });
    routine.onLive(async (ctx) => {
      const setWake = (fn: (() => void) | undefined) => {
        wake = fn;
      };
      try {
        while (!ctx.abortSignal?.aborted) {
          try {
            await reconcile({ bridge, runtime, store, presence, workers }, ctx);
          } catch (error) {
            if (ctx.abortSignal?.aborted === true) return;
            const detail = error instanceof Error ? error.message : String(error);
            bridge.warn(`agent-hub: reconcile failed: ${detail}`);
          }
          if (ctx.abortSignal?.aborted === true) return;
          await sleepUntilWake(RECONCILE_POLL_MS, ctx, setWake);
        }
      } finally {
        bridge.setKick(undefined);
        wake = undefined;
        await bridge.dispose();
      }
    });
  });
});
