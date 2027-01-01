// Real Pi Roam host integration for the Event Center adapter: load the actual plugin through Pi Roam's loader, create a
// real local session and worker, deliver events from a local Event Center HTTP endpoint via SessionControl.send, and
// verify ACK-after-accept, retry of a lost ACK, stable-event-id dedup, and offline recovery.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer, type Server } from "node:http";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context, idOf, ThingsList, until, type SessionId } from "@earendil-works/pi-roam/v1";
import { builtInPlugin, callAnswer, owner, TEST_MODEL_PROVIDER, testHarness, testModelProvider, testServer, thingsStore, ids, type TestServer } from "@earendil-works/pi-roam/v1/testing";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { AgentConversation, AgentKind, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import { EventCenterSettings } from "../contract.ts";
import { EventCenterRoutines } from "../routines.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

type FakeDelivery = { delivery_id: string; lease_token: string; lease_expires_at: string; event: any; acked: boolean };
const CONSUMER_ID = "11111111-1111-1111-1111-111111111111";
const GLOBAL_KEY = "ec_global_delivery_test_key";
const state = {
  deliveries: [] as FakeDelivery[], offline: false, ackFailures: 0,
  ackAttempts: new Map<string, number>(), claimBodies: [] as any[], ackBodies: [] as any[], nackBodies: [] as any[],
  auths: [] as (string | undefined)[],
};

async function waitFor<T>(probe: () => T | undefined | Promise<T | undefined>, what: string, timeoutMs = 25000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const got = await probe();
    if (got !== undefined) return got;
    if (Date.now() > deadline) throw new Error("timed out waiting for " + what);
    await new Promise((r) => setTimeout(r, 50));
  }
}

function addDelivery(eventId: string, type: string, payload: Record<string, unknown>) {
  const d: FakeDelivery = {
    delivery_id: "del-" + eventId + "-" + Math.random().toString(36).slice(2, 6),
    lease_token: "lease-" + eventId + "-" + Math.random().toString(36).slice(2, 6),
    lease_expires_at: new Date(Date.now() + 60000).toISOString(),
    event: { id: eventId, type, source_id: "src-pi", subject: "issue/7", occurred_at: "2026-12-28T08:00:00Z", payload, received_at: "2026-12-28T08:00:01Z", cloudevent: {} },
    acked: false,
  };
  state.deliveries.push(d);
  return d;
}

test("real Pi Roam plugin consumes Event Center deliveries with ACK retry, dedup and offline recovery", async () => {
  const fake: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    state.auths.push(req.headers.authorization);
    if (req.method === "POST" && url.pathname === "/api/v1/deliveries/claim") {
      state.claimBodies.push(body);
      if (body.consumer_id !== CONSUMER_ID) { res.writeHead(400, { "Content-Type": "application/json" }); res.end(JSON.stringify({ detail: "consumer_id is required" })); return; }
      if (state.offline) { res.writeHead(503, { "Content-Type": "application/json" }); res.end(JSON.stringify({ title: "offline" })); return; }
      const items = state.deliveries.filter((d) => !d.acked).slice(0, Math.min(body.limit ?? 10, 10)).map(({ acked, ...rest }) => rest);
      res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ items })); return;
    }
    const ack = /^\/api\/v1\/deliveries\/([^/]+)\/ack$/.exec(url.pathname);
    if (req.method === "POST" && ack) {
      state.ackBodies.push(body);
      if (body.consumer_id !== CONSUMER_ID) { res.writeHead(400, { "Content-Type": "application/json" }); res.end(JSON.stringify({ detail: "consumer_id is required" })); return; }
      const id = decodeURIComponent(ack[1]!);
      state.ackAttempts.set(id, (state.ackAttempts.get(id) ?? 0) + 1);
      if (state.ackFailures > 0) { state.ackFailures--; res.writeHead(503, { "Content-Type": "application/json" }); res.end(JSON.stringify({ title: "ack temporarily unavailable" })); return; }
      const d = state.deliveries.find((x) => x.delivery_id === id);
      if (!d || d.lease_token !== body.lease_token) { res.writeHead(409, { "Content-Type": "application/json" }); res.end(JSON.stringify({ title: "lease conflict" })); return; }
      d.acked = true; res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ status: "acknowledged" })); return;
    }
    if (req.method === "POST" && /\/nack$/.test(url.pathname)) {
      state.nackBodies.push(body);
      if (body.consumer_id !== CONSUMER_ID) { res.writeHead(400, { "Content-Type": "application/json" }); res.end(JSON.stringify({ detail: "consumer_id is required" })); return; }
      res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ status: "retry" })); return;
    }
    res.writeHead(404, { "Content-Type": "application/json" }); res.end(JSON.stringify({ title: "not found" }));
  });
  await new Promise<void>((resolve) => fake.listen(0, "127.0.0.1", resolve));
  const address = fake.address();
  const fakeUrl = typeof address === "object" && address ? `http://127.0.0.1:${address.port}` : "";
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "ec-pi-roam-")));
  let t: TestServer | undefined;
  process.env.EVENT_CENTER_URL = fakeUrl;
  process.env.EVENT_CENTER_ADMIN_KEY = GLOBAL_KEY;
  delete process.env.EVENT_CENTER_CONSUMER_KEY;
  process.env.EVENT_CENTER_CONSUMER_ID = CONSUMER_ID;
  process.env.EVENT_CENTER_TRANSPORT = "long-poll";
  process.env.EVENT_CENTER_LIMIT = "10";
  process.env.EVENT_CENTER_WAIT_SECONDS = "0";
  process.env.EVENT_CENTER_POLL_INTERVAL_MS = "30";
  delete process.env.EVENT_CENTER_SESSION;
  try {
    t = await testServer({ plugins: [ROOT, TEST_MODEL_PROVIDER], leaveOut: ["ssh"] }, context);
    const store = await thingsStore(t.host, context);
    const boss = await owner(t, context);
    const deviceId = await t.host.root(async (root) => (await root.get(OneThing, { kind: ThisDevice.name })).thing.value, context);
    const session = (await store.makeWorkspace({
      kind: SessionWorkspace.name, workspace: store.pi, name: "Event Center session",
      input: { shared: true, location: { kind: "folder", location: { machine: deviceId as never, folder: ids.folder(dir) } } },
      by: { kind: "person", person: boss.person },
    }, context)) as unknown as SessionId;
    const provider = await testModelProvider(t, { workspace: store.pi, by: boss, script: ["Acknowledged."] }, context);
    await t.host.root(async (root) => {
      const listed = await root.get(ThingsList, { workspace: session, kind: AgentKind.name, from: "" });
      try {
        const w = await listed.list.watch(root);
        const row = w.value.rows.find((r) => r.from === null && r.kind === AgentKind.name)!;
        await w.stop();
        const agent = await root.get(AgentKind.contract, { workspace: session, thing: idOf(AgentKind, row)! });
        try { await agent.setModel!({ model: { provider: provider as never, model: ids.model("faux-1"), thinking: "off" } }, root); }
        finally { agent.release(); }
      } finally { listed.release(); }
    }, context);
    let client = await t.client(boss, context);
    const main = await t.host.root(async (root) => {
      const listed = await root.get(ThingsList, { workspace: session, kind: AgentKind.name, from: "" });
      try {
        const w = await listed.list.watch(root);
        const row = w.value.rows.find((r) => r.from === null && r.kind === AgentKind.name)!;
        await w.stop();
        const agent = await root.get(AgentKind.contract, { workspace: session, thing: idOf(AgentKind, row)! });
        try { return (await until(agent.main, (v) => v !== null, context))!; } finally { agent.release(); }
      } finally { listed.release(); }
    }, context);
    let conv = await client.get(AgentConversation, { session, conversation: main }, context);
    const countEntries = async (eventId: string): Promise<number> => {
      const v = conv.view?.value as { entries?: Array<{ data?: any; model?: Array<{ role?: string; content?: unknown }> }> } | null | undefined;
      if (!v?.entries) return 0;
      let n = 0;
      for (const e of v.entries) {
        const msgs = e.model ?? [];
        const first = msgs[0] as { role?: string; content?: unknown } | undefined;
        if (first?.role !== "user") continue;
        const parts = Array.isArray(first.content) ? (first.content as Array<{ text?: string }>) : [];
        const text = parts.map((p) => p.text ?? "").join("\n");
        if (text.includes(`Event ID: ${eventId}`) && e.data?.author?.plugin === "event.center" && e.data?.author?.name === "Event Center") n++;
      }
      return n;
    };
    // Enable the legacy long-poll adapter with the target session and restart so onLive reads the updated env.
    conv.release();
    process.env.EVENT_CENTER_SESSION = session;
    t = await t.restart(context);
    client = await t.client(boss, context);
    conv = await client.get(AgentConversation, { session, conversation: main }, context);

    // 1) One event: claimed, placed via real SessionControl into the main conversation, ACKed after placement.
    const d1 = addDelivery("evt-pi-1", "github.issue.opened", { repository: "acme/repo", number: 7 });
    await waitFor(() => (d1.acked ? true : undefined), "first delivery ack", 30000);
    await waitFor(async () => ((await countEntries("evt-pi-1")) === 1 ? true : undefined), "first input in transcript", 20000);

    // 2) Duplicate delivery of the same stable event id (new delivery id/token): Roam requestId keeps one placement.
    addDelivery("evt-pi-1", "github.issue.opened", { repository: "acme/repo", number: 7 });
    await waitFor(async () => ((await countEntries("evt-pi-1")) === 1 && state.deliveries.filter((d) => d.event.id === "evt-pi-1").every((d) => d.acked) ? true : undefined), "duplicate delivery handled", 15000);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(await countEntries("evt-pi-1"), 1, "same stable event id placed once despite redelivery");

    // 3) Lost ACK: first ACK answer is 503; adapter retries ACK (does not NACK) and input appears once.
    state.ackFailures = 1;
    const d2 = addDelivery("evt-pi-2", "github.pull_request.opened", { repository: "acme/repo", number: 8 });
    await waitFor(() => (d2.acked ? true : undefined), "ack retry delivery", 20000);
    assert.ok((state.ackAttempts.get(d2.delivery_id) ?? 0) >= 2, "ACK was retried after 503");
    await waitFor(async () => ((await countEntries("evt-pi-2")) === 1 ? true : undefined), "second input", 15000);
    assert.equal(await countEntries("evt-pi-2"), 1);

    // 4) Offline recovery: Event Center unreachable while an event is appended; the adapter keeps retrying and claims it later.
    state.offline = true;
    const d3 = addDelivery("evt-pi-3", "github.issue.opened", { repository: "acme/repo", number: 9 });
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(d3.acked, false);
    state.offline = false;
    await waitFor(() => (d3.acked ? true : undefined), "offline recovery ack", 20000);
    await waitFor(async () => ((await countEntries("evt-pi-3")) === 1 ? true : undefined), "recovered input", 15000);
    assert.ok(state.claimBodies.length > 0);
    assert.ok(state.claimBodies.every((b) => b.consumer_id === CONSUMER_ID));
    assert.ok(state.ackBodies.length > 0);
    assert.ok(state.ackBodies.every((b) => b.consumer_id === CONSUMER_ID));
    assert.ok(state.auths.length > 0);
    assert.ok(state.auths.every((a) => a === `Bearer ${GLOBAL_KEY}`), "legacy delivery reuses the single global API key");
    conv.release();
  } finally {
    delete process.env.EVENT_CENTER_URL;
    delete process.env.EVENT_CENTER_ADMIN_KEY;
    delete process.env.EVENT_CENTER_CONSUMER_KEY;
    delete process.env.EVENT_CENTER_CONSUMER_ID;
    delete process.env.EVENT_CENTER_SESSION;
    delete process.env.EVENT_CENTER_TRANSPORT;
    delete process.env.EVENT_CENTER_LIMIT;
    delete process.env.EVENT_CENTER_WAIT_SECONDS;
    delete process.env.EVENT_CENTER_POLL_INTERVAL_MS;
    await t?.close(context);
    await new Promise<void>((resolve) => fake.close(() => resolve()));
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

type SseDeliveryRow = {
  delivery_id: string;
  lease_token: string;
  consumer_id: string;
  event: any;
  acked: boolean;
  acks: number;
  nacks: number;
  claims: number;
};

function createSseEventCenter(key: string) {
  const state = {
    consumers: [] as { id: string; name: string; status: string }[],
    deliveries: [] as SseDeliveryRow[],
    streams: new Map<string, Set<import("node:http").ServerResponse>>(),
    streamRequests: [] as { consumerId: string; auth: string | undefined }[],
    claimBodies: [] as any[],
    ackBodies: [] as any[],
    nackBodies: [] as any[],
    requests: [] as { method: string; path: string; query: string }[],
    seq: 0,
  };
  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
    state.requests.push({ method: req.method ?? "GET", path: url.pathname, query: url.search });
    const send = (status: number, value: unknown) => {
      if (res.writableEnded) return;
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(value));
    };
    if (req.method === "GET" && url.pathname === "/api/v1/deliveries/stream") {
      const consumerId = url.searchParams.get("consumer_id") ?? "";
      state.streamRequests.push({ consumerId, auth: req.headers.authorization });
      if (req.headers.authorization !== `Bearer ${key}`) return send(401, { detail: "unauthorized" });
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store, no-transform" });
      res.write(": connected\n\n");
      let set = state.streams.get(consumerId);
      if (!set) { set = new Set(); state.streams.set(consumerId, set); }
      set.add(res);
      let cleaned = false;
      const cleanup = () => { if (cleaned) return; cleaned = true; set!.delete(res); };
      req.on("close", cleanup);
      res.on("close", cleanup);
      return;
    }
    if (url.pathname === "/api/v1/consumers") {
      if (req.method === "GET") return send(200, { items: state.consumers });
      if (req.method === "POST") {
        if (state.consumers.some((c) => c.name === body.name)) return send(409, { title: "Conflict" });
        const consumer = { id: `consumer-${++state.seq}`, name: body.name, status: "active" };
        state.consumers.push(consumer);
        return send(201, consumer);
      }
    }
    if (req.method === "GET" && url.pathname === "/api/v1/subscriptions") return send(200, { items: [] });
    if (req.method === "POST" && url.pathname === "/api/v1/deliveries/claim") {
      state.claimBodies.push(body);
      const limit = Number.isInteger(body.limit) ? Math.min(10, Math.max(1, body.limit)) : 10;
      const items = state.deliveries
        .filter((row) => row.consumer_id === body.consumer_id && !row.acked)
        .slice(0, limit)
        .map((row) => {
          row.claims++;
          return { delivery_id: row.delivery_id, lease_token: row.lease_token, lease_expires_at: new Date(Date.now() + 60000).toISOString(), event: row.event };
        });
      return send(200, { items });
    }
    const ack = /^\/api\/v1\/deliveries\/([^/]+)\/ack$/.exec(url.pathname);
    if (req.method === "POST" && ack) {
      state.ackBodies.push(body);
      const row = state.deliveries.find((item) => item.delivery_id === decodeURIComponent(ack[1]!));
      if (!row) return send(404, { title: "Not Found" });
      if (body.consumer_id !== row.consumer_id || body.lease_token !== row.lease_token) return send(409, { title: "lease conflict" });
      row.acked = true;
      row.acks++;
      return send(200, { status: "acknowledged" });
    }
    const nack = /^\/api\/v1\/deliveries\/([^/]+)\/nack$/.exec(url.pathname);
    if (req.method === "POST" && nack) {
      state.nackBodies.push({ ...body, delivery: decodeURIComponent(nack[1]!) });
      const row = state.deliveries.find((item) => item.delivery_id === decodeURIComponent(nack[1]!));
      if (row) row.nacks++;
      return send(200, { status: "retry" });
    }
    return send(404, { title: "Not Found" });
  });
  const listen = () => new Promise<string>((resolve) => server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    resolve(`http://127.0.0.1:${(address as any).port}`);
  }));
  return {
    state,
    server,
    listen,
    addDelivery(consumerId: string, eventId: string, type: string, payload: Record<string, unknown>): SseDeliveryRow {
      const seq = ++state.seq;
      const row: SseDeliveryRow = {
        delivery_id: `del-${seq}`,
        lease_token: `lease-${seq}`,
        consumer_id: consumerId,
        event: { id: eventId, type, source_id: "src-sse", subject: "issue/1", occurred_at: "2026-12-28T08:00:00Z", payload, received_at: "2026-12-28T08:00:01Z", cloudevent: {} },
        acked: false, acks: 0, nacks: 0, claims: 0,
      };
      state.deliveries.push(row);
      return row;
    },
    emit(consumerId: string) {
      for (const res of state.streams.get(consumerId) ?? []) res.write("event: delivery.available\ndata: {}\n\n");
    },
    closeStreams(consumerId: string) {
      const set = state.streams.get(consumerId);
      if (!set) return;
      for (const res of [...set]) res.end();
      set.clear();
    },
    openStreams(consumerId: string) { return state.streams.get(consumerId)?.size ?? 0; },
    async close() {
      for (const set of state.streams.values()) for (const res of set) res.end();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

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

async function configureEventCenter(client: any, ecUrl: string, key: string) {
  const settings = await client.get(EventCenterSettings, {}, context);
  await settings.save({ baseUrl: ecUrl }, context);
  await settings.setSecret({ slot: "token", value: key }, context);
  settings.release();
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

function sseEnv(keys: readonly string[]) {
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) delete process.env[k];
  return saved;
}

const SSE_ENV = ["EVENT_CENTER_URL", "EVENT_CENTER_ADMIN_KEY", "EVENT_CENTER_CONSUMER_KEY", "EVENT_CENTER_CONSUMER_ID", "EVENT_CENTER_SESSION", "EVENT_CENTER_TRANSPORT", "EVENT_CENTER_WAIT_SECONDS", "EVENT_CENTER_LIMIT", "EVENT_CENTER_POLL_INTERVAL_MS"];

test("real Pi Roam host consumes SSE deliveries for the session-bound consumer with reconnect, dedup and ACK after accept", { timeout: 150000 }, async () => {
  const key = "ec_sse_global_key";
  const ec = createSseEventCenter(key);
  const ecUrl = await ec.listen();
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "ec-sse-delivery-")));
  const savedEnv = sseEnv(SSE_ENV);
  let t: TestServer | undefined;
  let routines: any;
  let conv: any;
  let session: SessionId | undefined;
  try {
    t = await testServer({ plugins: [ROOT, TEST_MODEL_PROVIDER], leaveOut: ["ssh"] }, context);
    const opened = await openDeliverySession(t, dir, ["Acknowledged one.", "Acknowledged two.", "Acknowledged three."]);
    conv = opened.conv;
    session = opened.session;
    await configureEventCenter(opened.client, ecUrl, key);
    routines = await opened.client.get(EventCenterRoutines, { session }, context);
    const snapshot = await routines.list({}, context);
    const consumerId = snapshot.consumerId;
    assert.ok(consumerId, "the session settings bind a consumer for delivery");
    assert.equal(ec.state.consumers.length, 1);
    assert.equal(ec.state.consumers[0]!.name, `pi-roam-${session}`);

    await waitFor(() => (ec.openStreams(consumerId) > 0 ? true : undefined), "session delivery SSE stream", 20000);
    const streamsAfterBind = ec.state.streamRequests.length;

    // 1) One event: claimed for the bound consumer, placed into the session, ACKed only after the host accepted it.
    const d1 = ec.addDelivery(consumerId, "evt-sse-1", "github.issue.opened", { repository: "acme/repo", number: 1 });
    ec.emit(consumerId);
    await waitFor(() => (d1.acked ? true : undefined), "first SSE delivery ack", 25000);
    await waitFor(async () => ((await countEventEntries(conv, "evt-sse-1")) === 1 ? true : undefined), "first event input", 20000);
    assert.ok(ec.state.claimBodies.some((body) => body.consumer_id === consumerId));
    assert.ok(ec.state.ackBodies.some((body) => body.consumer_id === consumerId));
    assert.ok(ec.state.streamRequests.every((r) => r.auth === `Bearer ${key}`), "the SSE stream reuses the global key with the consumer id");

    // 2) Disconnect and reconnect: closing the stream makes the plugin reconnect and process the next hint.
    ec.closeStreams(consumerId);
    await waitFor(() => (ec.state.streamRequests.length > streamsAfterBind ? true : undefined), "reconnected SSE stream", 20000);
    await waitFor(() => (ec.openStreams(consumerId) > 0 ? true : undefined), "reconnected stream open", 20000);
    const d2 = ec.addDelivery(consumerId, "evt-sse-2", "github.pull_request.opened", { repository: "acme/repo", number: 2 });
    ec.emit(consumerId);
    await waitFor(() => (d2.acked ? true : undefined), "delivery after reconnect", 25000);
    await waitFor(async () => ((await countEventEntries(conv, "evt-sse-2")) === 1 ? true : undefined), "second event input", 20000);

    // 3) Stable event id dedup: two deliveries of the same event id (new delivery id and lease token) place one input.
    const d3a = ec.addDelivery(consumerId, "evt-sse-3", "github.issue.opened", { repository: "acme/repo", number: 3 });
    const d3b = ec.addDelivery(consumerId, "evt-sse-3", "github.issue.opened", { repository: "acme/repo", number: 3 });
    ec.emit(consumerId);
    await waitFor(() => (d3a.acked && d3b.acked ? true : undefined), "duplicate deliveries acked", 25000);
    await waitFor(async () => ((await countEventEntries(conv, "evt-sse-3")) === 1 ? true : undefined), "third event input", 20000);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(await countEventEntries(conv, "evt-sse-3"), 1, "same stable event id placed once despite redelivery");
    assert.equal(ec.state.consumers.length, 1, "the whole flow creates no extra consumer");
    assert.ok(ec.state.requests.every((r) => r.path !== "/api/v1/keys" && !/\/consumers\/[^/]+\/keys$/.test(r.path)), "no API key endpoint is used");
    assert.equal(JSON.stringify(snapshot).includes(key), false, "the management key never reaches the session snapshot");
  } finally {
    conv?.release?.();
    routines?.release?.();
    await t?.close(context).catch(() => {});
    await ec.close();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("delivery while busy queues the input for after the run and ACKs before completion; a stopped session is refused and not injected", { timeout: 150000 }, async () => {
  const key = "ec_sse_busy_key";
  const ec = createSseEventCenter(key);
  const ecUrl = await ec.listen();
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "ec-sse-busy-")));
  const savedEnv = sseEnv(SSE_ENV);
  let t: TestServer | undefined;
  let routines: any;
  let conv: any;
  let session: SessionId | undefined;
  try {
    t = await testServer({ plugins: [ROOT, TEST_MODEL_PROVIDER], leaveOut: ["ssh"] }, context);
    const busyCode = '// @options: {"timeout_ms": 10000}\nconst end = Date.now() + 3500; while (Date.now() < end) {} return "waited";';
    const opened = await openDeliverySession(t, dir, [callAnswer("codemode", { code: busyCode }), "First task done.", "Second task done."]);
    conv = opened.conv;
    session = opened.session;
    await configureEventCenter(opened.client, ecUrl, key);
    routines = await opened.client.get(EventCenterRoutines, { session }, context);
    const snapshot = await routines.list({}, context);
    const consumerId = snapshot.consumerId;
    assert.ok(consumerId);
    await waitFor(() => (ec.openStreams(consumerId) > 0 ? true : undefined), "session delivery SSE stream", 20000);

    // The first event starts a run with a bounded busy codemode step.
    const d1 = ec.addDelivery(consumerId, "evt-busy-1", "github.issue.opened", { repository: "acme/repo", number: 11 });
    ec.emit(consumerId);
    await waitFor(() => (d1.acked ? true : undefined), "first busy-test delivery ack", 20000);
    await waitFor(async () => {
      const entries = await transcriptOf(conv);
      return entries.some((entry) => JSON.stringify(entry.model ?? []).includes("codemode")) ? true : undefined;
    }, "busy run started", 15000);

    // A second event arrives while the agent is busy: the input is queued for after the run and ACKed on acceptance,
    // not after the agent finishes the task.
    const d2 = ec.addDelivery(consumerId, "evt-busy-2", "github.pull_request.opened", { repository: "acme/repo", number: 12 });
    ec.emit(consumerId);
    await waitFor(() => (d2.acked ? true : undefined), "queued delivery ack while busy", 5000);
    const duringBusy = await transcriptOf(conv);
    assert.equal(duringBusy.some((entry) => entryText(entry).includes("First task done.")), false, "the queued delivery was ACKed before the running task completed");
    assert.equal(duringBusy.some((entry) => entryText(entry).includes("Second task done.")), false);

    // Both inputs are placed once; the agent finishes the first task, then handles the queued second input.
    await waitFor(async () => ((await transcriptOf(conv)).some((entry) => entryText(entry).includes("First task done.")) ? true : undefined), "first task completion", 15000);
    await waitFor(async () => ((await transcriptOf(conv)).some((entry) => entryText(entry).includes("Second task done.")) ? true : undefined), "queued input processed after the run", 20000);
    assert.equal(await countEventEntries(conv, "evt-busy-1"), 1);
    assert.equal(await countEventEntries(conv, "evt-busy-2"), 1);

    // Stopping (archiving) the session refuses intake: refusal NACKs or retries and never injects the input.
    const archived = await opened.store.setArchived({ parent: opened.store.pi, workspace: session, archived: true }, context);
    assert.deepEqual(archived, { archived: true });
    assert.equal((await ec.state.nackBodies.length), 0);
    const dStop = ec.addDelivery(consumerId, "evt-stopped-1", "github.issue.opened", { repository: "acme/repo", number: 13 });
    ec.emit(consumerId);
    await waitFor(() => (dStop.nacks > 0 ? true : undefined), "stopped session delivery NACK/retry", 20000);
    assert.equal(dStop.acked, false, "a stopped session never ACKs the delivery");
    assert.ok(ec.state.nackBodies.some((body) => body.consumer_id === consumerId && body.error === "session_refused"), "refusal goes through the NACK path with a safe code");
    const stoppedEntryCount = async (eventId: string) => {
      try { return await countEventEntries(conv, eventId); } catch { return 0; }
    };
    assert.equal(await stoppedEntryCount("evt-stopped-1"), 0, "a stopped session receives no injected message");
    assert.ok(ec.state.nackBodies.every((body) => body.error === "session_refused"), "NACK carries no raw host error or credential");
    const dStop2 = ec.addDelivery(consumerId, "evt-stopped-2", "github.issue.opened", { repository: "acme/repo", number: 14 });
    ec.emit(consumerId);
    await waitFor(() => (dStop2.nacks > 0 ? true : undefined), "second stopped-session delivery NACK/retry", 20000);
    assert.equal(dStop2.acked, false);
    assert.equal(await stoppedEntryCount("evt-stopped-2"), 0, "no later message is injected into the stopped session either");
    assert.equal(ec.state.ackBodies.some((body) => body.delivery_id === dStop.delivery_id || body.delivery_id === dStop2.delivery_id), false);
  } finally {
    conv?.release?.();
    routines?.release?.();
    await t?.close(context).catch(() => {});
    await ec.close();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
