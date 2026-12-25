// Shared helpers for the Agent Hub Roam plugin's server tests: temporary folders, a real Hub daemon, local sessions,
// the owner's opt-in controls, and small polling waits for effects that cross the daemon's HTTP surface.

import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentEndpoint, HubMessage } from "@agent-hub/core";
import {
  BACKGROUND_CONTEXT as context,
  idOf,
  type SessionId,
  ThingsList,
} from "@earendil-works/pi-roam/v1";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import {
  ids,
  type PagePerson,
  type TestServer,
  type TestThings,
} from "@earendil-works/pi-roam/v1/testing";
import { AgentKind, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { startDaemon, type DaemonHandle } from "../../hub-daemon/src/index.ts";
import { HubSessionSettings, type HubSettingsState } from "../contract.ts";

export { context };

/** The plugin package's folder (the repository root of the plugin). */
export const ROOT = fileURLToPath(new URL("../", import.meta.url));

/** A fresh temporary directory with its real path (no short name, no link). */
export function tempDir(prefix: string): string {
  return realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
}

/** Removes a temporary directory, best effort. */
export function removeDir(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup.
  }
}

/** Waits until `probe` answers a value (not undefined), polling every 25 ms; throws naming `what` after `timeoutMs`. */
export async function waitFor<T>(
  probe: () => T | undefined | Promise<T | undefined>,
  what: string,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** Waits a fixed short time: for a negative assertion ("still not registered"). */
export function settle(ms = 600): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Starts a real Hub daemon on `hubHome` and makes the SDK read it through AGENT_HUB_HOME. */
export async function startTestHub(hubHome: string): Promise<DaemonHandle> {
  process.env.AGENT_HUB_HOME = hubHome;
  // A failing entry script: a reconnect between daemons never spawns a real detached daemon from the test's temp home.
  const failEntry = path.join(hubHome, "no-daemon.mjs");
  writeFileSync(failEntry, "process.exit(1);\n");
  process.env.AGENT_HUB_DAEMON_ENTRY = failEntry;
  return await startDaemon({ hubHome, writeMetadata: true });
}

/** The machine id of This device on `t`. */
export async function thisDevice(t: Pick<TestServer, "host">): Promise<string> {
  return await t.host.root(
    async (root) => (await root.get(OneThing, { kind: ThisDevice.name })).thing.value,
    context,
  );
}

/** Makes a local session named `name` in Pi working in `folder`; answers its id and its agent thing id. */
export async function makeLocalSession(
  t: Pick<TestServer, "host">,
  store: TestThings,
  boss: PagePerson,
  name: string,
  folder: string,
  deviceId: string,
): Promise<{ readonly session: SessionId; readonly agentThing: string }> {
  const session = (await store.makeWorkspace(
    {
      kind: SessionWorkspace.name,
      workspace: store.pi,
      name,
      input: {
        shared: true,
        location: {
          kind: "folder",
          location: { machine: deviceId as never, folder: ids.folder(folder) },
        },
      },
      by: { kind: "person", person: boss.person },
    },
    context,
  )) as unknown as SessionId;
  return { session, agentThing: await agentThingOf(t, session) };
}

/** Session `session`'s own agent thing id. */
export async function agentThingOf(
  t: Pick<TestServer, "host">,
  session: SessionId,
): Promise<string> {
  return await t.host.root(async (root) => {
    const listed = await root.get(ThingsList, {
      workspace: session,
      kind: AgentKind.name,
      from: "",
    });
    try {
      const watch = await listed.list.watch(root);
      const rows = watch.value.rows;
      await watch.stop();
      const own = rows.find(
        (row) => row.from === null && row.kind === AgentKind.name && !row.hidden,
      );
      return idOf(AgentKind, own!) as string;
    } finally {
      listed.release();
    }
  }, context);
}

/** The owner's client host for `t` (signed in as the machine's owner). */
export async function ownerClient(t: TestServer, boss: PagePerson) {
  return await t.client(boss, context);
}

/** Session `session`'s owner-only opt-in controls, held by `boss` (the owner). */
export async function sessionSettings(t: TestServer, boss: PagePerson, session: SessionId) {
  const client = await t.client(boss, context);
  return await client.get(HubSessionSettings, { session }, context);
}

/** Enables (or disables) session `session` and optionally sets keep-listening; answers the settings then. */
export async function configureSession(
  t: TestServer,
  boss: PagePerson,
  session: SessionId,
  settings: { readonly enabled?: boolean; readonly keepListening?: boolean },
): Promise<HubSettingsState> {
  const ref = await sessionSettings(t, boss, session);
  let state: HubSettingsState = {
    enabled: ref.enabled.value,
    keepListening: ref.keepListening.value,
  };
  try {
    if (settings.enabled !== undefined)
      state = await ref.setEnabled({ enabled: settings.enabled }, context);
    if (settings.keepListening !== undefined) {
      state = await ref.setKeepListening({ keepListening: settings.keepListening }, context);
    }
    return state;
  } finally {
    ref.release();
  }
}

/** The Hub's HTTP helpers against a running test daemon. */
export function hubApi(daemon: DaemonHandle) {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${daemon.token}`,
    "Content-Type": "application/json",
  };
  const call = async <T>(method: string, pathname: string, body?: unknown): Promise<T> => {
    const res = await fetch(`${daemon.baseUrl}${pathname}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const json = (await res.json()) as T;
    if (!res.ok) throw new Error(`Hub ${method} ${pathname} failed: ${JSON.stringify(json)}`);
    return json;
  };
  return {
    async listAgents(room: string): Promise<AgentEndpoint[]> {
      return (
        await call<{ agents: AgentEndpoint[] }>(
          "GET",
          `/v1/rooms/agents?room=${encodeURIComponent(room)}`,
        )
      ).agents;
    },
    async register(payload: {
      readonly agentId: string;
      readonly room: string;
      readonly name: string;
      readonly title?: string;
      readonly harness: "dsh" | "pi" | "agy" | "claude-code" | "codex" | "custom";
    }): Promise<AgentEndpoint> {
      return (
        await call<{ agent: AgentEndpoint }>("POST", "/v1/agents/register", {
          ...payload,
          deliveryMode: "push",
          capabilities: ["code", "push"],
        })
      ).agent;
    },
    async send(payload: {
      readonly fromAgentId: string;
      readonly room: string;
      readonly to: string;
      readonly summary: string;
      readonly body: string;
      readonly files?: readonly string[];
      readonly acceptanceCriteria?: string;
      readonly threadId?: string;
      readonly kind?: string;
    }): Promise<HubMessage> {
      return (await call<{ message: HubMessage }>("POST", "/v1/messages", payload)).message;
    },
  };
}

/** Looks for one endpoint by agent id in `room`; `undefined` when it is not listed. */
export async function findAgent(
  daemon: DaemonHandle,
  room: string,
  agentId: string,
): Promise<AgentEndpoint | undefined> {
  return (await hubApi(daemon).listAgents(room)).find((agent) => agent.agentId === agentId);
}

/** Looks for one online endpoint by agent id in `room`; `undefined` when absent or offline (unregistered). */
export async function findOnlineAgent(
  daemon: DaemonHandle,
  room: string,
  agentId: string,
): Promise<AgentEndpoint | undefined> {
  const agent = await findAgent(daemon, room, agentId);
  return agent !== undefined && agent.status !== "offline" ? agent : undefined;
}

export type { AgentEndpoint, DaemonHandle, TestServer, TestThings };
