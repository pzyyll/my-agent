// Real Pi Roam host integration for the receiver-only Event Center delivery path: pair a session through a one-time
// link, deliver events from a local Receiver API stand-in via SessionControl.send, and verify ACK-after-accept, ACK
// retry, stable-event-id dedup, offline recovery, restart reuse, busy queuing and refusal NACK with delivery recovery.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context, idOf, ThingsList, until, type SessionId } from "@earendil-works/pi-roam/v1";
import { callAnswer, owner, TEST_MODEL_PROVIDER, testModelProvider, testServer, thingsStore, ids, type TestServer } from "@earendil-works/pi-roam/v1/testing";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { AgentConversation, AgentKind, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { EventCenterRoutines } from "../routines.ts";
import { createReceiverFixture, type ReceiverFixture } from "./support/receiver-fixture.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

async function waitFor<T>(probe: () => T | undefined | Promise<T | undefined>, what: string, timeoutMs = 25000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const got = await probe();
    if (got !== undefined) return got;
    if (Date.now() > deadline) throw new Error("timed out waiting for " + what);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type EntryLike = { model?: Array<{ role?: string; content?: unknown }>; data?: any };

function entryText(entry: EntryLike): string {
  const parts = Array.isArray(entry.model?.[0]?.content) ? (entry.model![0]!.content as Array<{ text?: string }>) : [];
  return parts.map((part) => part.text ?? "").join("\n");
}

async function openDeliverySession(t: TestServer, dir: string, script: readonly string[]) {
  const boss = await owner(t, context);
  const client = await t.client(boss, context);
  const store = await thingsStore(t.host, context);
  const deviceId = await t.host.root(async (root: any) => (await root.get(OneThing, { kind: ThisDevice.name })).thing.value, context);
  const folder = path.join(dir, "s");
  mkdirSync(folder, { recursive: true });
  const session = (await store.makeWorkspace({
    kind: SessionWorkspace.name, workspace: store.pi, name: "Delivery session",
    input: { shared: true, location: { kind: "folder", location: { machine: deviceId as never, folder: ids.folder(folder) } } },
    by: { kind: "person", person: boss.person },
  }, context)) as unknown as SessionId;
  const provider = await testModelProvider(t, { workspace: store.pi, by: boss, script }, context);
  let main: any;
  await t.host.root(async (root: any) => {
    const listed = await root.get(ThingsList, { workspace: session, kind: AgentKind.name, from: "" });
    try {
      const watch = await listed.list.watch(root);
      const row = watch.value.rows.find((r: any) => r.from === null && r.kind === AgentKind.name);
      await watch.stop();
      const agent = await root.get(AgentKind.contract, { workspace: session, thing: idOf(AgentKind, row)! });
      try {
        await agent.setModel!({ model: { provider: provider as never, model: ids.model("faux-1"), thinking: "off" } }, root);
        main = await until(agent.main, (value: any) => value !== null, context);
      } finally { agent.release(); }
    } finally { listed.release(); }
  }, context);
  const conv = await client.get(AgentConversation, { session, conversation: main }, context);
  return { boss, client, store, session, conv };
}

async function transcriptOf(conv: any): Promise<EntryLike[]> {
  const page = await conv.entries({ limit: 100, order: "ascending" }, context) as { items: EntryLike[] };
  return page.items;
}

async function countEventEntries(conv: any, eventId: string): Promise<number> {
  return (await transcriptOf(conv)).filter((entry) => {
    const first = entry.model?.[0] as { role?: string } | undefined;
    return first?.role === "user" && entryText(entry).includes(`Event ID: ${eventId}`) && entry.data?.author?.plugin === "event.center" && entry.data?.author?.name === "Event Center";
  }).length;
}

async function pair(fixture: ReceiverFixture, routines: any, options: { name?: string } = {}) {
  const issued = fixture.issueConnection({ name: options.name ?? "Delivery consumer" });
  const state = await routines.connect({ connectionUrl: issued.link }, context);
  assert.equal(state.state, "active");
  await waitFor(() => (fixture.openStreams(issued.consumerId) > 0 ? true : undefined), "receiver SSE stream", 20000);
  return issued;
}

test("receiver-only delivery: ACK after accept, retry, dedup, offline recovery and restart reuse", { timeout: 150000 }, async () => {
  const fixture = await createReceiverFixture();
  await fixture.listen();
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "ec-receiver-delivery-")));
  let t: TestServer | undefined;
  let routines: any;
  let conv: any;
  try {
    t = await testServer({ plugins: [ROOT, TEST_MODEL_PROVIDER], leaveOut: ["ssh"] }, context);
    const opened = await openDeliverySession(t, dir, ["Acknowledged one.", "Acknowledged two.", "Acknowledged three.", "Acknowledged four.", "Acknowledged five."]);
    conv = opened.conv;
    routines = await opened.client.get(EventCenterRoutines, { session: opened.session }, context);
    const binding = await pair(fixture, routines);
    const consumerId = binding.consumerId;

    // 1) One event: claimed for the bound Consumer over the receiver API, placed into the session, ACKed after acceptance.
    const d1 = fixture.addDelivery(consumerId, "evt-rcv-1", "github.issue.opened", { repository: "acme/repo", number: 1 });
    fixture.emit(consumerId);
    await waitFor(() => (d1.status === "acknowledged" ? true : undefined), "first receiver delivery ack", 25000);
    await waitFor(async () => ((await countEventEntries(conv, "evt-rcv-1")) === 1 ? true : undefined), "first event input", 20000);
    assert.ok(fixture.state.claimBodies.length > 0);
    for (const body of fixture.state.claimBodies) {
      assert.equal("consumer_id" in body, false, "receiver claim never passes consumer_id");
      assert.ok(Object.keys(body).every((key) => key === "limit" || key === "wait_seconds"));
    }
    for (const body of fixture.state.ackBodies) {
      assert.equal("consumer_id" in body, false, "receiver ack never passes consumer_id");
      assert.ok(Object.keys(body).every((key) => key === "lease_token" || key === "id"), "receiver ack sends only lease_token");
    }
    assert.ok(fixture.state.requests.every((r) => r.path.startsWith("/api/v1/receiver")), "only receiver endpoints are used");
    assert.ok(fixture.state.requests.filter((r) => r.path !== "/api/v1/receiver/pair").every((r) => r.auth === `Bearer ${binding.token}`), "every authenticated receiver call uses the session's receiver token");
    assert.equal(JSON.stringify(await routines.list({}, context)).includes(binding.token), false, "the receiver token never reaches the session snapshot");

    // 2) Stable event id dedup: two deliveries of the same event id place one input.
    const d2a = fixture.addDelivery(consumerId, "evt-rcv-2", "github.issue.opened", { repository: "acme/repo", number: 2 });
    const d2b = fixture.addDelivery(consumerId, "evt-rcv-2", "github.issue.opened", { repository: "acme/repo", number: 2 });
    fixture.emit(consumerId);
    await waitFor(() => (d2a.status === "acknowledged" && d2b.status === "acknowledged" ? true : undefined), "duplicate deliveries acked", 25000);
    await waitFor(async () => ((await countEventEntries(conv, "evt-rcv-2")) === 1 ? true : undefined), "second event input", 20000);
    await sleep(300);
    assert.equal(await countEventEntries(conv, "evt-rcv-2"), 1, "same stable event id placed once despite redelivery");

    // 3) Lost ACK: first ACK answer is 503; the adapter retries ACK (does not NACK) and the input appears once.
    fixture.state.ackFailures = 1;
    const d3 = fixture.addDelivery(consumerId, "evt-rcv-3", "github.pull_request.opened", { repository: "acme/repo", number: 3 });
    fixture.emit(consumerId);
    await waitFor(() => (d3.status === "acknowledged" ? true : undefined), "ack retry delivery", 25000);
    assert.ok((d3.ack_attempts ?? 0) >= 2, "ACK was retried after 503");
    await waitFor(async () => ((await countEventEntries(conv, "evt-rcv-3")) === 1 ? true : undefined), "third event input", 20000);
    assert.equal(await countEventEntries(conv, "evt-rcv-3"), 1);

    // 4) Offline recovery: the Receiver API is unreachable while an event is added; the loop keeps retrying and claims it later.
    fixture.state.offline = true;
    const d4 = fixture.addDelivery(consumerId, "evt-rcv-4", "github.issue.opened", { repository: "acme/repo", number: 4 });
    await sleep(500);
    assert.equal(d4.status, "pending");
    fixture.state.offline = false;
    fixture.emit(consumerId);
    await waitFor(() => (d4.status === "acknowledged" ? true : undefined), "offline recovery ack", 30000);
    await waitFor(async () => ((await countEventEntries(conv, "evt-rcv-4")) === 1 ? true : undefined), "fourth event input", 20000);

    // 5) Restart reuses the stored binding and receiver token without pairing again.
    const pairsBefore = fixture.state.requests.filter((r) => r.path === "/api/v1/receiver/pair").length;
    const streamsBefore = fixture.state.streamRequests.length;
    conv.release();
    routines.release();
    t = await t.restart(context);
    const restarted = await openDeliverySessionExisting(t, opened.boss);
    routines = await restarted.get(EventCenterRoutines, { session: opened.session }, context);
    const again = await routines.list({}, context);
    assert.equal(again.connection.state, "active");
    assert.equal(again.connection.consumerId, consumerId);
    await waitFor(() => (fixture.openStreams(consumerId) > 0 && fixture.state.streamRequests.length > streamsBefore ? true : undefined), "receiver stream after restart", 20000);
    assert.equal(fixture.state.requests.filter((r) => r.path === "/api/v1/receiver/pair").length, pairsBefore, "a restart does not pair again");
    assert.equal(fixture.state.streamRequests.at(-1)!.auth, `Bearer ${binding.token}`, "the restart reuses the stored receiver token");
    const conv2 = await restarted.get(AgentConversation, { session: opened.session, conversation: await mainConversation(t, opened.session) }, context);
    conv = conv2;
    const d5 = fixture.addDelivery(consumerId, "evt-rcv-5", "github.issue.opened", { repository: "acme/repo", number: 5 });
    fixture.emit(consumerId);
    await waitFor(() => (d5.status === "acknowledged" ? true : undefined), "delivery after restart", 25000);
    await waitFor(async () => ((await countEventEntries(conv, "evt-rcv-5")) === 1 ? true : undefined), "fifth event input", 20000);
  } finally {
    conv?.release?.();
    routines?.release?.();
    await t?.close(context).catch(() => {});
    await fixture.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

async function openDeliverySessionExisting(t: TestServer, boss: any) {
  return await t.client(boss, context);
}

async function mainConversation(t: TestServer, session: SessionId) {
  return await t.host.root(async (root: any) => {
    const listed = await root.get(ThingsList, { workspace: session, kind: AgentKind.name, from: "" });
    try {
      const watch = await listed.list.watch(root);
      const row = watch.value.rows.find((r: any) => r.from === null && r.kind === AgentKind.name);
      await watch.stop();
      const agent = await root.get(AgentKind.contract, { workspace: session, thing: idOf(AgentKind, row)! });
      try { return await until(agent.main, (value: any) => value !== null, context); } finally { agent.release(); }
    } finally { listed.release(); }
  }, context);
}

test("busy deliveries queue and ACK before completion; a stopped session is refused with NACK and recovers after restore", { timeout: 150000 }, async () => {
  const fixture = await createReceiverFixture();
  await fixture.listen();
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "ec-receiver-busy-")));
  let t: TestServer | undefined;
  let routines: any;
  let conv: any;
  try {
    t = await testServer({ plugins: [ROOT, TEST_MODEL_PROVIDER], leaveOut: ["ssh"] }, context);
    const busyCode = '// @options: {"timeout_ms": 10000}\nconst end = Date.now() + 3500; while (Date.now() < end) {} return "waited";';
    const opened = await openDeliverySession(t, dir, [callAnswer("codemode", { code: busyCode }), "First task done.", "Second task done.", "Recovered task done."]);
    conv = opened.conv;
    routines = await opened.client.get(EventCenterRoutines, { session: opened.session }, context);
    const binding = await pair(fixture, routines);
    const consumerId = binding.consumerId;

    // The first event starts a run with a bounded busy codemode step.
    const d1 = fixture.addDelivery(consumerId, "evt-busy-1", "github.issue.opened", { repository: "acme/repo", number: 11 });
    fixture.emit(consumerId);
    await waitFor(() => (d1.status === "acknowledged" ? true : undefined), "first busy-test delivery ack", 20000);
    await waitFor(async () => {
      const entries = await transcriptOf(conv);
      return entries.some((entry) => JSON.stringify(entry.model ?? []).includes("codemode")) ? true : undefined;
    }, "busy run started", 15000);

    // A second event arrives while the agent is busy: queued for after the run and ACKed on acceptance, not completion.
    const d2 = fixture.addDelivery(consumerId, "evt-busy-2", "github.pull_request.opened", { repository: "acme/repo", number: 12 });
    fixture.emit(consumerId);
    await waitFor(() => (d2.status === "acknowledged" ? true : undefined), "queued delivery ack while busy", 5000);
    const duringBusy = await transcriptOf(conv);
    assert.equal(duringBusy.some((entry) => entryText(entry).includes("First task done.")), false, "the queued delivery was ACKed before the running task completed");
    assert.equal(duringBusy.some((entry) => entryText(entry).includes("Second task done.")), false);
    await waitFor(async () => ((await transcriptOf(conv)).some((entry) => entryText(entry).includes("First task done.")) ? true : undefined), "first task completion", 15000);
    await waitFor(async () => ((await transcriptOf(conv)).some((entry) => entryText(entry).includes("Second task done.")) ? true : undefined), "queued input processed after the run", 20000);
    assert.equal(await countEventEntries(conv, "evt-busy-1"), 1);
    assert.equal(await countEventEntries(conv, "evt-busy-2"), 1);

    // Archiving the session refuses intake: the adapter NACKs with a safe code and never injects the input.
    const archived = await opened.store.setArchived({ parent: opened.store.pi, workspace: opened.session, archived: true }, context);
    assert.deepEqual(archived, { archived: true });
    const stopped = fixture.addDelivery(consumerId, "evt-stopped-1", "github.issue.opened", { repository: "acme/repo", number: 13 });
    fixture.emit(consumerId);
    await waitFor(() => (stopped.status === "retry" && fixture.state.nackBodies.length > 0 ? true : undefined), "stopped session delivery NACK", 20000);
    assert.equal(stopped.status, "retry");
    assert.equal(stopped.acked_at, undefined, "a stopped session never ACKs the delivery");
    assert.ok(fixture.state.nackBodies.some((body) => body.id === stopped.id && body.error === "session_refused"));
    assert.ok(fixture.state.nackBodies.every((body) => Object.keys(body).every((key) => key === "id" || key === "lease_token" || key === "error") && body.error === "session_refused"), "NACK carries only lease_token and the safe session_refused code");
    assert.equal(fixture.state.ackBodies.some((body) => body.id === stopped.id), false);
    const stoppedEntryCount = async (eventId: string) => {
      try { return await countEventEntries(conv, eventId); } catch { return 0; }
    };
    assert.equal(await stoppedEntryCount("evt-stopped-1"), 0, "a stopped session receives no injected message");

    // Restore the session: the retried delivery is claimed again and acknowledged exactly once.
    const restored = await opened.store.setArchived({ parent: opened.store.pi, workspace: opened.session, archived: false }, context);
    assert.deepEqual(restored, { archived: false });
    await waitFor(() => (stopped.status === "acknowledged" ? true : undefined), "delivery recovered after session restore", 25000);
    assert.ok((stopped.attempt_count ?? 0) >= 1, "the refused delivery was retried before recovery");
    const convAfter = await opened.client.get(AgentConversation, { session: opened.session, conversation: await mainConversation(t, opened.session) }, context);
    try {
      await waitFor(async () => ((await countEventEntries(convAfter, "evt-stopped-1")) === 1 ? true : undefined), "recovered event input", 20000);
      await waitFor(async () => ((await transcriptOf(convAfter)).some((entry) => entryText(entry).includes("Recovered task done.")) ? true : undefined), "recovered task completion", 20000);
      assert.equal(await countEventEntries(convAfter, "evt-stopped-1"), 1);
    } finally { convAfter.release(); }
  } finally {
    conv?.release?.();
    routines?.release?.();
    await t?.close(context).catch(() => {});
    await fixture.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
