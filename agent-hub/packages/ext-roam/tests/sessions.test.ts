// Session registration on the server: an enabled, open local session appears in its Hub room; disabled, archived,
// folderless, unauthorised and remote cases stay out; title and busy status follow the session; a folder change
// re-registers in the new room; keep-listening keeps a closed session bound; a daemon restart re-registers the
// binding and refreshes stale HTTP credentials; disabling, archive, removal and shutdown unregister.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { normalizeRoomId } from "@agent-hub/core";
import { isChordError } from "@earendil-works/pi-roam/v1";
import { AgentKind, SessionPresence, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
  person,
  owner,
  testServer,
  thingsStore,
  type PagePerson,
  type TestServer,
  type TestThings,
} from "@earendil-works/pi-roam/v1/testing";
import { startDaemon, type DaemonHandle } from "../../hub-daemon/src/index.ts";
import { HubPeers, HubSessionSettings } from "../contract.ts";
import { isLocalLocation, shouldBind, type HubSessionSnapshot } from "../sessions.ts";
import {
  configureSession,
  context,
  findOnlineAgent,
  hubApi,
  makeLocalSession,
  removeDir,
  ROOT,
  settle,
  startTestHub,
  tempDir,
  thisDevice,
  waitFor,
} from "./support.ts";

let t: TestServer;
let daemon: DaemonHandle;
let hubHome: string;
let boss: PagePerson;
let store: TestThings;
let deviceId: string;
const dirs: string[] = [];

before(async () => {
  hubHome = tempDir("roam-hub-home-");
  daemon = await startTestHub(hubHome);
  t = await testServer({ plugins: [ROOT], leaveOut: ["ssh"] }, context);
  boss = await owner(t, context);
  store = await thingsStore(t.host, context);
  deviceId = await thisDevice(t);
});

after(async () => {
  await t?.close(context);
  await daemon?.close();
  removeDir(hubHome);
  for (const dir of dirs) removeDir(dir);
});

function workspaceDir(): string {
  const dir = tempDir("roam-hub-ws-");
  dirs.push(dir);
  return dir;
}

async function freshSession(name: string, dir: string) {
  const made = await makeLocalSession(t, store, boss, name, dir, deviceId);
  return { ...made, room: normalizeRoomId(dir) };
}

async function moveLocation(
  session: string,
  agentThing: string,
  location: { machine: string; folder: string } | null,
) {
  await t.host.root(async (root) => {
    const agent = await root.get(AgentKind.contract, {
      workspace: session as never,
      thing: agentThing as never,
    });
    try {
      await agent.moveLocation!(
        {
          location:
            location === null
              ? null
              : { machine: location.machine as never, folder: location.folder as never },
        },
        root,
      );
    } finally {
      agent.release();
    }
  }, context);
}

test("a closed session listens by default and leaves when keep-listening is turned off", async () => {
  const dir = workspaceDir();
  const { session, room } = await freshSession("Worker", dir);
  const agentId = `pi-roam-${session}`;
  const client = await t.client(boss, context);
  try {
    assert.deepEqual(await configureSession(t, boss, session, {}), {
      enabled: true,
      keepListening: true,
    });
    // Closed and idle still registers: keep-listening is on by default.
    await waitFor(() => findOnlineAgent(daemon, room, agentId), "default listening registration");
    await configureSession(t, boss, session, { keepListening: false });
    await waitFor(
      async () => ((await findOnlineAgent(daemon, room, agentId)) === undefined ? true : undefined),
      "unregister after keep-listening is turned off",
    );
    const presence = await client.get(SessionPresence, { session }, context);
    try {
      const agent = await waitFor(
        () => findOnlineAgent(daemon, room, agentId),
        "session registration",
      );
      assert.equal(agent.harness, "pi");
      assert.equal(agent.deliveryMode, "push");
      assert.equal(agent.title, "Worker");
      assert.equal(agent.room, room);
      assert.equal(agent.status, "idle");
      assert.deepEqual(agent.capabilities, ["code", "push"]);
    } finally {
      presence.release();
    }
    await waitFor(
      async () => ((await findOnlineAgent(daemon, room, agentId)) === undefined ? true : undefined),
      "unregister after close",
    );
  } finally {
    await configureSession(t, boss, session, { enabled: false });
  }
});

test("a disabled session stays out even while open, and enabling while open registers it", async () => {
  const dir = workspaceDir();
  const { session, room } = await freshSession("Disabled", dir);
  await configureSession(t, boss, session, { enabled: false });
  const agentId = `pi-roam-${session}`;
  const client = await t.client(boss, context);
  const presence = await client.get(SessionPresence, { session }, context);
  try {
    await settle();
    assert.equal(await findOnlineAgent(daemon, room, agentId), undefined);
    await configureSession(t, boss, session, { enabled: true });
    await waitFor(() => findOnlineAgent(daemon, room, agentId), "registration after enable");
  } finally {
    presence.release();
    await configureSession(t, boss, session, { enabled: false });
  }
});

test("keep-listening keeps a closed session bound until disabled", async () => {
  const dir = workspaceDir();
  const { session, room } = await freshSession("Listening", dir);
  const agentId = `pi-roam-${session}`;
  const client = await t.client(boss, context);
  try {
    await configureSession(t, boss, session, { keepListening: true });
    const agent = await waitFor(
      () => findOnlineAgent(daemon, room, agentId),
      "listening registration",
    );
    assert.equal(agent.title, "Listening");
    // Opening and closing the session changes nothing while explicitly listening.
    const presence = await client.get(SessionPresence, { session }, context);
    presence.release();
    await settle(700);
    assert.notEqual(await findOnlineAgent(daemon, room, agentId), undefined);
    await configureSession(t, boss, session, { enabled: false });
    await waitFor(
      async () => ((await findOnlineAgent(daemon, room, agentId)) === undefined ? true : undefined),
      "unregister after disable",
    );
  } finally {
    await configureSession(t, boss, session, { enabled: false });
  }
});

test("an archived session is unregistered", async () => {
  const dir = workspaceDir();
  const { session, room } = await freshSession("Archived", dir);
  const agentId = `pi-roam-${session}`;
  try {
    await configureSession(t, boss, session, { enabled: true, keepListening: true });
    await waitFor(() => findOnlineAgent(daemon, room, agentId), "registration before archive");
    await store.setArchived(
      { parent: store.pi, workspace: session as never, archived: true },
      context,
    );
    await waitFor(
      async () => ((await findOnlineAgent(daemon, room, agentId)) === undefined ? true : undefined),
      "unregister after archive",
    );
  } finally {
    await configureSession(t, boss, session, { enabled: false });
  }
});

test("a folder change moves the binding to the new room, and a folderless session is unregistered", async () => {
  const first = workspaceDir();
  const second = workspaceDir();
  const { session, agentThing, room } = await freshSession("Moving", first);
  const agentId = `pi-roam-${session}`;
  const nextRoom = normalizeRoomId(second);
  try {
    await configureSession(t, boss, session, { enabled: true, keepListening: true });
    await waitFor(() => findOnlineAgent(daemon, room, agentId), "registration in the first folder");
    await moveLocation(session, agentThing, { machine: deviceId, folder: second });
    await waitFor(
      () => findOnlineAgent(daemon, nextRoom, agentId),
      "registration in the second folder",
    );
    assert.equal(await findOnlineAgent(daemon, room, agentId), undefined);
    await moveLocation(session, agentThing, null);
    await waitFor(
      async () =>
        (await findOnlineAgent(daemon, nextRoom, agentId)) === undefined ? true : undefined,
      "unregister when folderless",
    );
  } finally {
    await configureSession(t, boss, session, { enabled: false });
  }
});

test("a session on another machine is not eligible", () => {
  const snapshot: HubSessionSnapshot = {
    session: "s1" as never,
    title: "Remote",
    running: false,
    location: { machine: "other-machine" as never, folder: "C:/work" as never },
  };
  assert.equal(isLocalLocation(snapshot.location, "this-machine"), false);
  assert.equal(
    shouldBind({
      settings: { session: "s1" as never, enabled: true, keepListening: true },
      snapshot,
      open: true,
      thisDevice: "this-machine",
    }),
    false,
  );
});

test("title and busy status follow the session", async () => {
  const dir = workspaceDir();
  const { session, room } = await freshSession("Before", dir);
  const agentId = `pi-roam-${session}`;
  try {
    await configureSession(t, boss, session, { enabled: true, keepListening: true });
    const first = await waitFor(
      () => findOnlineAgent(daemon, room, agentId),
      "initial registration",
    );
    assert.equal(first.title, "Before");
    assert.equal(first.status, "idle");

    await store.renameWorkspace({ workspace: session as never, name: "After" }, context);
    await waitFor(
      async () =>
        (await findOnlineAgent(daemon, room, agentId))?.title === "After" ? true : undefined,
      "title sync",
    );

    const facts = (run: "busy" | "idle") =>
      store.setFacts(
        {
          row: session as never,
          kind: SessionWorkspace.name,
          summary: { run, busy: run === "busy" ? 1 : 0, answeredAt: 0, main: "1" },
        },
        context,
      );
    await facts("busy");
    await waitFor(
      async () =>
        (await findOnlineAgent(daemon, room, agentId))?.status === "busy" ? true : undefined,
      "busy status",
    );
    await facts("idle");
    await waitFor(
      async () =>
        (await findOnlineAgent(daemon, room, agentId))?.status === "idle" ? true : undefined,
      "idle status",
    );
  } finally {
    await configureSession(t, boss, session, { enabled: false });
  }
});

test("an unauthorised person cannot read the opt-in controls", async () => {
  const dir = workspaceDir();
  const { session, room } = await freshSession("Guarded", dir);
  const agentId = `pi-roam-${session}`;
  const guest = await person(t, { name: "Guest", in: [session as never], role: "editor" }, context);
  const guestClient = await t.client(guest, context);
  await assert.rejects(
    () => guestClient.get(HubSessionSettings, { session }, context),
    (error: unknown) =>
      isChordError(error, "forbidden") || (error as { code?: string }).code === "forbidden",
  );
  await waitFor(() => findOnlineAgent(daemon, room, agentId), "default registration");
});

test("a restarted daemon is found again and stale HTTP credentials are refreshed", async () => {
  const dir = workspaceDir();
  const { session, room } = await freshSession("Restart", dir);
  const agentId = `pi-roam-${session}`;
  const client = await t.client(boss, context);
  const presence = await client.get(SessionPresence, { session }, context);
  try {
    await configureSession(t, boss, session, { enabled: true });
    await waitFor(() => findOnlineAgent(daemon, room, agentId), "registration before restart");

    await daemon.close();
    daemon = await startDaemon({ hubHome, writeMetadata: true });
    process.env.AGENT_HUB_HOME = hubHome;

    // HTTP calls through the existing binding refresh from the new daemon's metadata.
    const peers = await client.get(HubPeers, { session }, context);
    assert.deepEqual(await peers.list({}, context), []);

    // The WebSocket reconnects and registers the same agent id in the room on the new daemon.
    const listed = await waitFor(
      () => findOnlineAgent(daemon, room, agentId),
      "re-registration on the new daemon",
    );
    assert.equal(listed.harness, "pi");
    await hubApi(daemon).register({
      agentId: "dsh-after-restart",
      room,
      name: "dsh-after",
      harness: "dsh",
    });
    const peersAfter = await peers.list({}, context);
    assert.deepEqual(
      peersAfter.map((peer) => peer.agentId),
      ["dsh-after-restart"],
    );
    peers.release();
  } finally {
    presence.release();
    await configureSession(t, boss, session, { enabled: false });
  }
});

test("closing the Pi unregisters its sessions from the room", async () => {
  const dir = workspaceDir();
  const other = await testServer({ plugins: [ROOT], leaveOut: ["ssh"] }, context);
  const otherBoss = await owner(other, context);
  const otherStore = await thingsStore(other.host, context);
  const otherDevice = await thisDevice(other);
  const { session } = await makeLocalSession(
    other,
    otherStore,
    otherBoss,
    "Shutdown",
    dir,
    otherDevice,
  );
  const room = normalizeRoomId(dir);
  const agentId = `pi-roam-${session}`;
  await configureSession(other, otherBoss, session, { enabled: true, keepListening: true });
  await waitFor(() => findOnlineAgent(daemon, room, agentId), "registration before shutdown");
  await other.close(context);
  await waitFor(
    async () => ((await findOnlineAgent(daemon, room, agentId)) === undefined ? true : undefined),
    "unregister on shutdown",
  );
});
