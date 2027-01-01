// Per-session Event Center pairing, Vault isolation and the receiver-only delivery runner against the real Pi Roam
// host. A local Receiver API stand-in records every request; no live Event Center, database or credential is used.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx, type SessionId } from "@earendil-works/pi-roam/v1";
import { owner, ids, testServer, thingsStore, type TestServer } from "@earendil-works/pi-roam/v1/testing";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { EventCenterRoutines } from "../routines.ts";
import { createReceiverFixture } from "./support/receiver-fixture.ts";
import type { ReceiverFixture } from "./support/receiver-fixture.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

async function waitFor<T>(probe: () => T | undefined | Promise<T | undefined>, what: string, timeoutMs = 20000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("timed out waiting for " + what);
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function filesOf(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const file = path.join(dir, name);
    return statSync(file).isDirectory() ? filesOf(file) : [file];
  });
}
function assertNotOnDisk(dir: string, secrets: readonly string[], what: string) {
  for (const file of filesOf(dir)) {
    const data = readFileSync(file);
    for (const secret of secrets) {
      assert.equal(data.includes(Buffer.from(secret)), false, `${what} must not be stored in plaintext (${path.basename(file)})`);
    }
  }
}

async function setupSession(host: TestServer, dir: string, label = "target-session") {
  const boss = await owner(host, ctx);
  const client = await host.client(boss, ctx);
  const store = await thingsStore(host.host, ctx);
  const device = await host.host.root(async (root: any) => (await root.get(OneThing, { kind: ThisDevice.name })).thing.value, ctx);
  const folder = path.join(dir, label);
  mkdirSync(folder, { recursive: true });
  const session = (await store.makeWorkspace({
    kind: SessionWorkspace.name, workspace: store.pi, name: "Binding session " + label,
    input: { shared: true, location: { kind: "folder", location: { machine: device as never, folder: ids.folder(folder) } } },
    by: { kind: "person", person: boss.person },
  }, ctx)) as unknown as SessionId;
  return { boss, client, session };
}

async function openRoutines(client: any, session: SessionId) {
  return await client.get(EventCenterRoutines, { session }, ctx);
}

test("one-time link pairs a session, keeps its receiver token only in Vault, survives restart and switches safely", { timeout: 120000 }, async () => {
  const fixture: ReceiverFixture = await createReceiverFixture();
  const receiverUrl = await fixture.listen();
  // Old environment variables and a global management credential must never start session consumption.
  const saved = Object.fromEntries(["EVENT_CENTER_URL", "EVENT_CENTER_ADMIN_KEY", "EVENT_CENTER_CONSUMER_KEY", "EVENT_CENTER_CONSUMER_ID", "EVENT_CENTER_SESSION", "EVENT_CENTER_TRANSPORT"].map((k) => [k, process.env[k]]));
  process.env.EVENT_CENTER_URL = receiverUrl;
  process.env.EVENT_CENTER_ADMIN_KEY = "ec_operator_only_admin";
  process.env.EVENT_CENTER_CONSUMER_ID = "11111111-1111-1111-1111-111111111111";
  process.env.EVENT_CENTER_SESSION = "legacy-session";
  process.env.EVENT_CENTER_CONSUMER_KEY = "legacy-consumer-key";
  process.env.EVENT_CENTER_TRANSPORT = "long-poll";
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "ec-binding-")));
  let host: TestServer | undefined;
  let routines: any;
  try {
    host = await testServer({ plugins: [ROOT], leaveOut: ["ssh"] }, ctx);
    const opened = await setupSession(host, dir);
    let client = opened.client;
    const session = opened.session;
    routines = await openRoutines(client, session);
    const initial = await routines.list({}, ctx);
    assert.equal(initial.connection.state, "unpaired");
    assert.deepEqual(initial.items, []);
    await sleep(400);
    assert.equal(fixture.state.requests.length, 0, "old environment variables start no receiver or legacy consumption");
    assert.equal(fixture.openStreams("11111111-1111-1111-1111-111111111111"), 0);

    // Pair with a one-time link: only POST /receiver/pair (code body, no auth) and receiver endpoints are used.
    const first = fixture.issueConnection({ name: "First consumer" });
    const connected = await routines.connect({ connectionUrl: first.link }, ctx);
    assert.equal(connected.state, "active");
    assert.equal(connected.consumerId, first.consumerId);
    assert.equal(connected.connectionId, first.connectionId);
    assert.equal(connected.name, "First consumer");
    assert.ok(connected.pairedAt);
    assert.equal(JSON.stringify(connected).includes(first.token), false, "connect never returns the receiver token");
    assert.equal(JSON.stringify(connected).includes(first.link), false, "connect never returns the link");
    const pairRequests = fixture.state.requests.filter((r) => r.path === "/api/v1/receiver/pair");
    assert.equal(pairRequests.length, 1);
    assert.deepEqual(pairRequests[0]!.body, { code: first.connection.code });
    assert.equal(pairRequests[0]!.auth, undefined, "pairing sends no bearer credential");
    assert.ok(fixture.state.requests.every((r) => r.path.startsWith("/api/v1/receiver")), "no management or legacy path is called");
    assert.ok(fixture.state.requests.every((r) => r.auth !== "Bearer ec_operator_only_admin"), "the management key never reaches Event Center");

    const snapshot = await routines.list({}, ctx);
    assert.equal(snapshot.connection.state, "active");
    assert.equal(snapshot.consumerId, first.consumerId);
    assert.equal(JSON.stringify(snapshot).includes(first.token), false, "session snapshot never contains the receiver token");
    assert.equal(JSON.stringify(snapshot).includes(first.connection.code!), false, "session snapshot never contains the pairing code");
    await waitFor(() => (fixture.openStreams(first.consumerId) > 0 ? true : undefined), "first receiver SSE stream", 20000);
    assert.ok(fixture.state.streamRequests.every((r) => r.auth === `Bearer ${first.token}`), "receiver stream uses the session's own receiver token");
    assertNotOnDisk(host.dataDir, [first.token, first.connection.code!], "receiver token and pairing code");

    // A failed pairing (invalid link, then an already-used code) leaves the active binding untouched and running.
    const requestsBeforeFailure = fixture.state.requests.length;
    await assert.rejects(routines.connect({ connectionUrl: "http://events.example/connect#bad" }, ctx));
    assert.equal(fixture.state.requests.length, requestsBeforeFailure, "an invalid link makes no request");
    await assert.rejects(routines.connect({ connectionUrl: first.link }, ctx), (error: Error) => !error.message.includes(first.token) && !error.message.includes(first.connection.code!));
    const afterFailure = await routines.list({}, ctx);
    assert.equal(afterFailure.connection.state, "active");
    assert.equal(afterFailure.connection.consumerId, first.consumerId);
    assert.equal(afterFailure.connection.connectionId, first.connectionId);
    assert.equal(fixture.openStreams(first.consumerId), 1, "the old receiver loop keeps running after a failed pairing");

    // A transient receiver lookup failure (5xx) after the exchange fails safely: the old binding and its running
    // receiver loop stay untouched, and the unverified new token is never stored or streamed.
    const probeLink = fixture.issueConnection({ name: "Unverified consumer" });
    fixture.state.probeFailures = 1;
    await assert.rejects(routines.connect({ connectionUrl: probeLink.link }, ctx), /pairing failed/i, "getReceiver 5xx fails the pairing");
    const afterProbeFailure = await routines.list({}, ctx);
    assert.equal(afterProbeFailure.connection.state, "active");
    assert.equal(afterProbeFailure.connection.consumerId, first.consumerId);
    assert.equal(afterProbeFailure.connection.connectionId, first.connectionId);
    assert.equal(fixture.openStreams(first.consumerId), 1, "the old receiver loop is not stopped by a failed lookup");
    assert.equal(fixture.openStreams(probeLink.consumerId), 0, "the unverified token never starts a receiver loop");
    assert.equal(fixture.state.streamRequests.filter((r) => r.auth === `Bearer ${first.token}`).length, 1, "the old stream was not restarted");

    // Switching: an undispatched event of the old connection must never reach the session through the new binding.
    const oldDelivery = fixture.addDelivery(first.consumerId, "evt-old-connection", "github.issue.opened", { repository: "acme/old", number: 1 });
    const second = fixture.issueConnection({ name: "Second consumer" });
    const switched = await routines.connect({ connectionUrl: second.link }, ctx);
    assert.equal(switched.state, "active");
    assert.equal(switched.consumerId, second.consumerId);
    assert.equal(switched.connectionId, second.connectionId);
    assert.equal(switched.name, "Second consumer");
    await waitFor(() => (fixture.openStreams(second.consumerId) > 0 ? true : undefined), "second receiver SSE stream", 20000);
    await waitFor(() => (fixture.openStreams(first.consumerId) === 0 ? true : undefined), "old receiver stream closed", 20000);
    fixture.emit(second.consumerId);
    await sleep(400);
    assert.equal(oldDelivery.status, "pending", "the stopped old runner claimed nothing after the switch");
    assert.equal(fixture.state.ackBodies.length, 0);
    const switchedStream = fixture.state.streamRequests.filter((r) => r.auth === `Bearer ${second.token}`);
    assert.ok(switchedStream.length > 0);
    assert.equal(fixture.state.streamRequests.filter((r) => r.auth === `Bearer ${first.token}`).length, 1, "the old receiver token is never used again after switching");

    // Restart: the binding and its Vault reference are reused without another pairing exchange.
    const pairsBeforeRestart = fixture.state.requests.filter((r) => r.path === "/api/v1/receiver/pair").length;
    const streamsBeforeRestart = fixture.state.streamRequests.length;
    routines.release();
    host = await host.restart(ctx);
    const restarted = await setupExisting(host, opened.boss);
    routines = await openRoutines(restarted, session);
    const afterRestart = await routines.list({}, ctx);
    assert.equal(afterRestart.connection.state, "active");
    assert.equal(afterRestart.connection.consumerId, second.consumerId);
    assert.equal(afterRestart.connection.connectionId, second.connectionId);
    await waitFor(() => (fixture.openStreams(second.consumerId) > 0 && fixture.state.streamRequests.length > streamsBeforeRestart ? true : undefined), "receiver stream after restart", 20000);
    assert.equal(fixture.state.requests.filter((r) => r.path === "/api/v1/receiver/pair").length, pairsBeforeRestart, "a restart does not pair again");
    assert.equal(fixture.state.streamRequests.at(-1)!.auth, `Bearer ${second.token}`, "the restart reuses the stored receiver token");
    assertNotOnDisk(host.dataDir, [first.token, second.token], "receiver tokens");

    // Disconnect removes only the local binding and its Vault reference; no management API or resource is touched.
    const requestsBeforeDisconnect = fixture.state.requests.length;
    const disconnected = await routines.disconnect({}, ctx);
    assert.equal(disconnected.state, "unpaired");
    assert.equal(disconnected.consumerId, undefined);
    assert.equal(disconnected.connectionId, undefined);
    await waitFor(() => (fixture.openStreams(second.consumerId) === 0 ? true : undefined), "receiver stream closed after disconnect", 20000);
    assert.ok(fixture.state.requests.slice(requestsBeforeDisconnect).every((r) => r.path.startsWith("/api/v1/receiver")), "disconnect calls no management API");
    const empty = await routines.list({}, ctx);
    assert.equal(empty.items.length, 0);
    const streamsAfterDisconnect = fixture.state.streamRequests.length;
    await sleep(600);
    assert.equal(fixture.state.streamRequests.length, streamsAfterDisconnect, "a disconnected session does not reconnect");

    // The local removal persists across a restart: the old token never starts a stream again.
    routines.release();
    host = await host.restart(ctx);
    const reopened = await setupExisting(host, opened.boss);
    routines = await openRoutines(reopened, session);
    const afterDisconnectedRestart = await routines.list({}, ctx);
    assert.equal(afterDisconnectedRestart.connection.state, "unpaired");
    await sleep(600);
    assert.equal(fixture.state.streamRequests.length, streamsAfterDisconnect, "the disconnected binding is gone after restart");
    assert.equal(fixture.state.requests.slice(requestsBeforeDisconnect).filter((r) => r.path.startsWith("/api/v1/receiver") && r.method === "POST" && r.path !== "/api/v1/receiver/claim").some((r) => r.path.includes("revoke") || r.path.includes("connections")), false);
  } finally {
    routines?.release?.();
    await host?.close(ctx).catch(() => {});
    await fixture.close();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

async function setupExisting(host: TestServer, boss: any) {
  return await host.client(boss, ctx);
}

test("one origin and Consumer cannot be bound to two sessions; concurrent pairing keeps one winner and preserves the loser's binding", { timeout: 90000 }, async () => {
  const fixture: ReceiverFixture = await createReceiverFixture();
  await fixture.listen();
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "ec-binding-dup-")));
  let host: TestServer | undefined;
  const routinesRefs: any[] = [];
  try {
    host = await testServer({ plugins: [ROOT], leaveOut: ["ssh"] }, ctx);
    const one = await setupSession(host, dir, "one");
    const two = await setupSession(host, dir, "two");
    const a = await openRoutines(one.client, one.session);
    const b = await openRoutines(two.client, two.session);
    routinesRefs.push(a, b);

    // Session A binds consumer X.
    const firstA = fixture.issueConnection({ name: "Shared consumer" });
    await a.connect({ connectionUrl: firstA.link }, ctx);
    await waitFor(() => (fixture.openStreams(firstA.consumerId) > 0 ? true : undefined), "session A stream", 20000);

    // Session B (unpaired) is refused a link for the same origin+Consumer; A keeps streaming.
    const secondLink = fixture.issueConnection({ name: "Shared consumer", consumerId: firstA.consumerId });
    await assert.rejects(b.connect({ connectionUrl: secondLink.link }, ctx), /pairing failed/i);
    assert.equal((await b.list({}, ctx)).connection.state, "unpaired", "the refused session stays unpaired");
    assert.equal((await a.list({}, ctx)).connection.state, "active");
    assert.equal((await a.list({}, ctx)).connection.consumerId, firstA.consumerId);
    assert.equal(fixture.openStreams(firstA.consumerId), 1, "the existing consumer stream is untouched");

    // Session B binds its own consumer, then a duplicate attempt preserves that active binding and its runner.
    const ownB = fixture.issueConnection({ name: "B own consumer" });
    await b.connect({ connectionUrl: ownB.link }, ctx);
    await waitFor(() => (fixture.openStreams(ownB.consumerId) > 0 ? true : undefined), "session B own stream", 20000);
    const anotherDuplicate = fixture.issueConnection({ name: "Shared consumer", consumerId: firstA.consumerId });
    await assert.rejects(b.connect({ connectionUrl: anotherDuplicate.link }, ctx), /pairing failed/i);
    const bAfterDuplicate = await b.list({}, ctx);
    assert.equal(bAfterDuplicate.connection.state, "active");
    assert.equal(bAfterDuplicate.connection.consumerId, ownB.consumerId);
    assert.equal(bAfterDuplicate.connection.connectionId, ownB.connectionId);
    await waitFor(() => (fixture.openStreams(ownB.consumerId) > 0 ? true : undefined), "session B existing stream restored", 20000);

    // Concurrent pairing of both sessions to the same new consumer: exactly one wins, the other keeps its old binding.
    const sharedId = "22222222-2222-4222-8222-222222222222";
    const raceA = fixture.issueConnection({ name: "Race consumer", consumerId: sharedId });
    const raceB = fixture.issueConnection({ name: "Race consumer", consumerId: sharedId });
    const outcomes = await Promise.allSettled([
      a.connect({ connectionUrl: raceA.link }, ctx),
      b.connect({ connectionUrl: raceB.link }, ctx),
    ]);
    const fulfilled = outcomes.filter((o) => o.status === "fulfilled");
    const rejected = outcomes.filter((o) => o.status === "rejected") as PromiseRejectedResult[];
    assert.equal(fulfilled.length, 1, "exactly one session binds the shared consumer");
    assert.equal(rejected.length, 1);
    assert.match(String(rejected[0]!.reason?.message ?? rejected[0]!.reason), /pairing failed/i);
    const winnerIsA = outcomes[0]!.status === "fulfilled";
    const winner = winnerIsA ? a : b;
    const loser = winnerIsA ? b : a;
    const winnerOld = winnerIsA ? firstA : ownB;
    const loserOld = winnerIsA ? ownB : firstA;
    assert.equal((await winner.list({}, ctx)).connection.consumerId, sharedId);
    assert.equal((await loser.list({}, ctx)).connection.consumerId, loserOld.consumerId, "the loser keeps its previous binding");
    const winnerConnection = winnerIsA ? raceA : raceB;
    const loserConnection = winnerIsA ? raceB : raceA;
    assert.equal((await winner.list({}, ctx)).connection.connectionId, winnerConnection.connectionId);
    await waitFor(() => (fixture.state.streamRequests.some((r) => r.auth === `Bearer ${winnerConnection.token}` && r.consumerId === sharedId) ? true : undefined), "winner stream uses its own receiver token", 20000);
    await waitFor(() => (fixture.openStreams(loserOld.consumerId) > 0 ? true : undefined), "loser previous stream resumed", 20000);
    await waitFor(() => (fixture.openStreams(winnerOld.consumerId) === 0 ? true : undefined), "winner old consumer stream closed", 20000);
    assert.equal(fixture.state.streamRequests.some((r) => r.auth === `Bearer ${loserConnection.token}` && r.consumerId === sharedId), false, "the refused session's token never streams for the shared consumer");
  } finally {
    for (const ref of routinesRefs) ref?.release?.();
    await host?.close(ctx).catch(() => {});
    await fixture.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a revoked receiver connection stops retrying, reports revoked, keeps resources and reconnects with a new link", { timeout: 90000 }, async () => {
  const fixture: ReceiverFixture = await createReceiverFixture();
  await fixture.listen();
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "ec-binding-revoke-")));
  let host: TestServer | undefined;
  let routines: any;
  try {
    host = await testServer({ plugins: [ROOT], leaveOut: ["ssh"] }, ctx);
    const opened = await setupSession(host, dir);
    routines = await openRoutines(opened.client, opened.session);
    const first = fixture.issueConnection({ name: "Revocable consumer" });
    await routines.connect({ connectionUrl: first.link }, ctx);
    await waitFor(() => (fixture.openStreams(first.consumerId) > 0 ? true : undefined), "receiver stream before revoke", 20000);

    // Server-side revocation closes the SSE stream; the receiver API then rejects with 401 (never retrying management).
    fixture.revokeConnection(first.connectionId);
    const revoked = await waitFor(async () => {
      const current = await routines.list({}, ctx);
      return current.connection.state === "revoked" ? current : undefined;
    }, "revoked connection state", 20000);
    assert.equal(revoked.connection.consumerId, first.consumerId);
    assert.deepEqual(revoked.items, [], "a revoked connection lists no subscriptions");
    const requestsAtRevoke = fixture.state.requests.length;
    const streamsAtRevoke = fixture.state.streamRequests.length;
    await sleep(1200);
    assert.equal(fixture.state.streamRequests.length, streamsAtRevoke, "revoked runners are not retried");
    assert.equal(fixture.state.requests.slice(requestsAtRevoke).some((r) => r.path.includes("/pair") || r.path.includes("/consumers")), false, "no re-pair or management path after revocation");
    assert.ok(fixture.state.requests.every((r) => r.path.startsWith("/api/v1/receiver")));

    // A failed new pairing keeps the revoked record until the editor reconnects or disconnects.
    const brokenLink = `${fixture.baseUrl()}/connect#does_not_exist`;
    await assert.rejects(routines.connect({ connectionUrl: brokenLink }, ctx));
    assert.equal((await routines.list({}, ctx)).connection.state, "revoked");

    // A fresh link replaces the revoked binding and resumes delivery under the new connection only.
    const second = fixture.issueConnection({ name: "Recovered consumer", consumerId: first.consumerId });
    const reconnected = await routines.connect({ connectionUrl: second.link }, ctx);
    assert.equal(reconnected.state, "active");
    assert.equal(reconnected.connectionId, second.connectionId);
    assert.equal(reconnected.consumerId, second.consumerId);
    await waitFor(() => (fixture.openStreams(second.consumerId) > 0 ? true : undefined), "receiver stream after re-pairing", 20000);
    assert.equal(fixture.state.streamRequests.at(-1)!.auth, `Bearer ${second.token}`);

    // Disconnect removes the recovered local binding without touching the old connection record.
    const disconnected = await routines.disconnect({}, ctx);
    assert.equal(disconnected.state, "unpaired");
    await waitFor(() => (fixture.openStreams(second.consumerId) === 0 ? true : undefined), "stream closed after disconnect", 20000);
    assert.equal(fixture.state.requests.filter((r) => r.path.startsWith("/api/v1/consumers") || r.path.startsWith("/api/v1/deliveries")).length, 0);
  } finally {
    routines?.release?.();
    await host?.close(ctx).catch(() => {});
    await fixture.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
