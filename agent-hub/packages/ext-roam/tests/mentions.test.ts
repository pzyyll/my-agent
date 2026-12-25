// Agent Hub peers as mentions: the selection rules (same room and online only, never self or another local Roam
// session, never every `pi` client), duplicate titles kept distinct by stable agent id, the server's live peer list
// and rechecked resolve, the worker expansion's recheck, and that listing or resolving a peer sends nothing.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { normalizeRoomId, type AgentEndpoint } from "@agent-hub/core";
import { agentTool } from "@earendil-works/pi-roam/v1";
import { SessionPresence } from "@earendil-works/pi-roam/v1/sessions";
import {
  owner,
  testServer,
  thingsStore,
  type PagePerson,
  type TestServer,
} from "@earendil-works/pi-roam/v1/testing";
import type { DaemonHandle } from "../../hub-daemon/src/index.ts";
import { HubPeers, HubToolsKind, type HubPeer } from "../contract.ts";
import { matchingPeers, PEER_ITEMS_MAX, peerScore, roamAgentId, selectPeers } from "../peers.ts";
import { peerMentionWorker } from "../worker.ts";
import {
  configureSession,
  context,
  hubApi,
  makeLocalSession,
  removeDir,
  ROOT,
  startTestHub,
  tempDir,
  thisDevice,
  waitFor,
} from "./support.ts";

function endpoint(
  overrides: Partial<AgentEndpoint> & { readonly agentId: string; readonly room: string },
): AgentEndpoint {
  const name = overrides.agentId;
  return {
    agentId: overrides.agentId,
    room: overrides.room,
    name: overrides.name ?? name,
    harness: overrides.harness ?? "dsh",
    deliveryMode: overrides.deliveryMode ?? "push",
    status: overrides.status ?? "idle",
    capabilities: overrides.capabilities ?? ["code", "push"],
    lastSeenAt: overrides.lastSeenAt ?? "2026-01-01T00:00:00.000Z",
    registeredAt: overrides.registeredAt ?? "2026-01-01T00:00:00.000Z",
    ...(overrides.title !== undefined ? { title: overrides.title } : {}),
  };
}

const ROOM = "c:/work/room";
const SELF = "s-self" as never;

test("peers select the same room only: never self, offline, other rooms or local Roam sessions, but other pi clients", () => {
  const agents: AgentEndpoint[] = [
    endpoint({ agentId: "dsh-1", room: ROOM, name: "dsh", title: "Peer One" }),
    endpoint({ agentId: "dsh-2", room: ROOM, name: "dsh", title: "Peer One" }),
    endpoint({ agentId: "pi-cli-1", room: ROOM, name: "pi-cli", harness: "pi", title: "Pi CLI" }),
    endpoint({
      agentId: "pi-roam-other",
      room: ROOM,
      name: "pi-roam",
      harness: "pi",
      title: "Another Roam session",
    }),
    endpoint({
      agentId: roamAgentId(SELF),
      room: ROOM,
      name: "pi-roam",
      harness: "pi",
      title: "Myself",
    }),
    endpoint({ agentId: "dsh-offline", room: ROOM, name: "dsh", status: "offline" }),
    endpoint({ agentId: "dsh-other-room", room: "c:/work/elsewhere", name: "dsh" }),
    // A duplicate of an included id is kept once.
    endpoint({ agentId: "dsh-1", room: ROOM, name: "dsh", status: "busy" }),
  ];
  const peers = selectPeers(agents, { room: ROOM, selfSession: SELF });
  assert.deepEqual(peers.map((peer) => peer.agentId).sort(), ["dsh-1", "dsh-2", "pi-cli-1"]);
  const first = peers.find((peer) => peer.agentId === "dsh-1")!;
  assert.equal(first.status, "idle", "first entry of an id wins");
  assert.equal(first.room, ROOM);
  // A local Roam peer is excluded by its id prefix with harness pi; another harness's pi client is kept.
  assert.ok(peers.some((peer) => peer.harness === "pi" && peer.agentId === "pi-cli-1"));
  assert.ok(!peers.some((peer) => peer.agentId.startsWith("pi-roam-")));
});

test("matching keeps duplicate titles distinct by stable agent id and ranks name or title matches", () => {
  const peers: HubPeer[] = [
    { agentId: "dsh-a1", name: "dsh", title: "Parser review", harness: "dsh", status: "idle" },
    { agentId: "dsh-b2", name: "dsh", title: "Parser review", harness: "dsh", status: "busy" },
    { agentId: "pi-cli", name: "pi-cli", title: "Release notes", harness: "pi", status: "idle" },
  ];
  const all = matchingPeers(peers, "");
  assert.equal(all.length, 3);
  assert.deepEqual(all.map((item) => item.key).sort(), ["dsh-a1", "dsh-b2", "pi-cli"]);
  const sameTitle = matchingPeers(peers, "Parser");
  assert.deepEqual(sameTitle.map((item) => item.key).sort(), ["dsh-a1", "dsh-b2"]);
  assert.ok(sameTitle.every((item) => item.label === "Parser review"));
  assert.ok(sameTitle.every((item) => item.subject.agentId === item.key));
  assert.ok(sameTitle.every((item) => item.hint.includes("dsh")));
  assert.deepEqual(matchingPeers(peers, "zzz-no-match"), []);
  assert.ok(matchingPeers(peers, "pi-cli").some((item) => item.key === "pi-cli"));
  assert.ok(peerScore(peers[0]!, "Parser") > 0);
  assert.equal(PEER_ITEMS_MAX, 20);
});

test("the worker's mention expansion rechecks the peer at each call", async () => {
  const peer: HubPeer = {
    agentId: "dsh-peer",
    name: "dsh",
    title: "Peer One",
    harness: "dsh",
    status: "idle",
  };
  let current: HubPeer | null = peer;
  let calls = 0;
  const worker = peerMentionWorker(async () => {
    calls += 1;
    return current;
  });
  const subject = { agentId: "dsh-peer" };
  assert.deepEqual(worker.ids(subject), [["agentId", "dsh-peer"]]);
  assert.equal((await worker.available(subject, {} as never, {} as never)).kind, "readable");
  const expanded = await worker.expand(
    subject,
    {} as never,
    { bytes: 1000, lines: 10, images: 0 },
    {} as never,
  );
  assert.equal(expanded.kind, "expanded");
  if (expanded.kind === "expanded") {
    assert.deepEqual(Object.fromEntries(expanded.attributes), {
      agentId: "dsh-peer",
      name: "dsh",
      title: "Peer One",
      harness: "dsh",
      status: "idle",
    });
    const text = expanded.content.map((part) => (part.type === "text" ? part.text : "")).join("");
    assert.match(text, /agentId dsh-peer/);
    assert.ok(text.includes(agentTool(HubToolsKind.name, "send")));
    assert.ok(text.includes(`to: "dsh-peer"`));
  }
  assert.equal(calls, 2, "available and expand each resolve");
  // The peer went offline (or the session disconnected): expansion rechecks and answers unavailable.
  current = null;
  const rechecked = await worker.expand(
    subject,
    {} as never,
    { bytes: 1000, lines: 10, images: 0 },
    {} as never,
  );
  assert.equal(rechecked.kind, "unavailable");
  assert.equal(calls, 3);
  // A throwing resolver is unavailable, never a crash.
  const failing = peerMentionWorker(async () => {
    throw new Error("no binding");
  });
  assert.equal((await failing.available(subject, {} as never, {} as never)).kind, "unavailable");
  assert.equal(
    (await failing.expand(subject, {} as never, { bytes: 10, lines: 1, images: 0 }, {} as never))
      .kind,
    "unavailable",
  );
});

let t: TestServer;
let daemon: DaemonHandle;
let hubHome: string;
let boss: PagePerson;
let store: Awaited<ReturnType<typeof thingsStore>>;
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

test("the server lists only selectable same-room peers, resolves by stable id, rechecks access, and sends nothing", async () => {
  const dir = tempDir("roam-hub-ws-");
  dirs.push(dir);
  const room = normalizeRoomId(dir);
  const { session } = await makeLocalSession(t, store, boss, "Mentions", dir, deviceId);
  const selfId = roamAgentId(session);
  const client = await t.client(boss, context);
  const presence = await client.get(SessionPresence, { session }, context);
  try {
    await configureSession(t, boss, session, { enabled: true });
    await waitFor(async () => {
      const agent = (await hubApi(daemon).listAgents(room)).find((each) => each.agentId === selfId);
      return agent !== undefined && agent.status !== "offline" ? true : undefined;
    }, "mentions session registration");

    const api = hubApi(daemon);
    await api.register({
      agentId: "dsh-peer-1",
      room,
      name: "dsh",
      title: "Same Title",
      harness: "dsh",
    });
    await api.register({
      agentId: "dsh-peer-2",
      room,
      name: "dsh",
      title: "Same Title",
      harness: "dsh",
    });
    await api.register({
      agentId: "pi-cli-1",
      room,
      name: "pi-cli",
      title: "Pi CLI",
      harness: "pi",
    });
    await api.register({
      agentId: "pi-roam-other-session",
      room,
      name: "pi-roam",
      title: "Local Roam peer",
      harness: "pi",
    });
    await api.register({
      agentId: "dsh-offline",
      room,
      name: "dsh",
      title: "Offline",
      harness: "dsh",
    });
    daemon.service.unregisterAgent("dsh-offline");
    const otherDir = tempDir("roam-hub-other-");
    dirs.push(otherDir);
    const otherRoom = normalizeRoomId(otherDir);
    await api.register({
      agentId: "dsh-other-room",
      room: otherRoom,
      name: "dsh",
      title: "Other room",
      harness: "dsh",
    });

    const ref = await client.get(HubPeers, { session }, context);
    const peers = await ref.list({}, context);
    const ids = peers.map((peer) => peer.agentId).sort();
    assert.ok(ids.includes("dsh-peer-1"));
    assert.ok(ids.includes("dsh-peer-2"));
    assert.ok(ids.includes("pi-cli-1"), "another harness's pi client stays selectable");
    for (const excluded of [selfId, "pi-roam-other-session", "dsh-offline", "dsh-other-room"]) {
      assert.ok(!ids.includes(excluded), `${excluded} is not selectable`);
    }
    const duplicates = peers.filter((peer) => peer.title === "Same Title");
    assert.equal(duplicates.length, 2, "duplicate titles stay distinct peers");
    assert.deepEqual(duplicates.map((peer) => peer.agentId).sort(), ["dsh-peer-1", "dsh-peer-2"]);
    assert.ok(matchingPeers(peers, "Same Title").length === 2);

    // Resolved by stable agent id, even when titles collide.
    assert.equal((await ref.resolve({ agentId: "dsh-peer-2" }, context))?.agentId, "dsh-peer-2");
    assert.equal((await ref.resolve({ agentId: "pi-cli-1" }, context))?.harness, "pi");
    for (const excluded of [
      selfId,
      "pi-roam-other-session",
      "dsh-offline",
      "dsh-other-room",
      "missing",
    ]) {
      assert.equal(
        await ref.resolve({ agentId: excluded }, context),
        null,
        `${excluded} does not resolve`,
      );
    }
    // Selecting or resolving never sends a message to any peer.
    for (const peerId of ["dsh-peer-1", "dsh-peer-2", "pi-cli-1"]) {
      assert.equal(daemon.service.listInbox(peerId, {}).length, 0, `no message sent to ${peerId}`);
    }

    // Access is rechecked: the peer going offline makes it unresolvable at once, and the list drops it.
    daemon.service.unregisterAgent("dsh-peer-2");
    assert.equal(await ref.resolve({ agentId: "dsh-peer-2" }, context), null);
    assert.ok(!(await ref.list({}, context)).some((peer) => peer.agentId === "dsh-peer-2"));
    ref.release();

    // Disabling the session removes its binding, so no peer resolves any more.
    await configureSession(t, boss, session, { enabled: false });
    await waitFor(async () => {
      const agent = (await hubApi(daemon).listAgents(room)).find((each) => each.agentId === selfId);
      return agent === undefined || agent.status === "offline" ? true : undefined;
    }, "binding closed after disable");
    const afterRef = await client.get(HubPeers, { session }, context);
    assert.deepEqual(await afterRef.list({}, context), []);
    assert.equal(await afterRef.resolve({ agentId: "dsh-peer-1" }, context), null);
    afterRef.release();
  } finally {
    presence.release();
    await configureSession(t, boss, session, { enabled: false });
  }
});
