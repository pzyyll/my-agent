// Real Pi Roam host integration for the Event Center adapter: load the actual plugin through Pi Roam's loader, create a
// real local session and worker, deliver events from a local Event Center HTTP endpoint via SessionControl.send, and
// verify ACK-after-accept, retry of a lost ACK, stable-event-id dedup, and offline recovery.
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer, type Server } from "node:http";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context, idOf, ThingsList, until, type SessionId } from "@earendil-works/pi-roam/v1";
import { owner, TEST_MODEL_PROVIDER, testModelProvider, testServer, thingsStore, ids, type TestServer } from "@earendil-works/pi-roam/v1/testing";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { AgentConversation, AgentKind, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";

const PLUGIN = fileURLToPath(new URL("../", import.meta.url));
// Load a copy of the plugin sources (without node_modules) as a repository of its own; this mirrors installing the
// plugin folder into a Pi root while keeping its dev dependencies in the package's own node_modules.
const ROOT = mkdtempSync(path.join(tmpdir(), "event-center-pi-plugin-"));
for (const file of ["plugin.json", "plugin.ts", "server.ts", "package.json", "README.md"]) {
  try { copyFileSync(path.join(PLUGIN, file), path.join(ROOT, file)); } catch {}
}

type FakeDelivery = { delivery_id: string; lease_token: string; lease_expires_at: string; event: any; acked: boolean };
const state = { deliveries: [] as FakeDelivery[], offline: false, ackFailures: 0, ackAttempts: new Map<string, number>() };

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
    if (req.method === "POST" && url.pathname === "/api/v1/deliveries/claim") {
      if (state.offline) { res.writeHead(503, { "Content-Type": "application/json" }); res.end(JSON.stringify({ title: "offline" })); return; }
      const items = state.deliveries.filter((d) => !d.acked).slice(0, Math.min(body.limit ?? 10, 10)).map(({ acked, ...rest }) => rest);
      res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ items })); return;
    }
    const ack = /^\/api\/v1\/deliveries\/([^/]+)\/ack$/.exec(url.pathname);
    if (req.method === "POST" && ack) {
      const id = decodeURIComponent(ack[1]!);
      state.ackAttempts.set(id, (state.ackAttempts.get(id) ?? 0) + 1);
      if (state.ackFailures > 0) { state.ackFailures--; res.writeHead(503, { "Content-Type": "application/json" }); res.end(JSON.stringify({ title: "ack temporarily unavailable" })); return; }
      const d = state.deliveries.find((x) => x.delivery_id === id);
      if (!d || d.lease_token !== body.lease_token) { res.writeHead(409, { "Content-Type": "application/json" }); res.end(JSON.stringify({ title: "lease conflict" })); return; }
      d.acked = true; res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ status: "acknowledged" })); return;
    }
    if (req.method === "POST" && /\/nack$/.test(url.pathname)) { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ status: "retry" })); return; }
    res.writeHead(404, { "Content-Type": "application/json" }); res.end(JSON.stringify({ title: "not found" }));
  });
  await new Promise<void>((resolve) => fake.listen(0, "127.0.0.1", resolve));
  const address = fake.address();
  const fakeUrl = typeof address === "object" && address ? `http://127.0.0.1:${address.port}` : "";
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "ec-pi-roam-")));
  let t: TestServer | undefined;
  process.env.EVENT_CENTER_URL = fakeUrl;
  process.env.EVENT_CENTER_CONSUMER_KEY = "ec_consumer_test_key";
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
    const client = await t.client(boss, context);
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
    const conv = await client.get(AgentConversation, { session, conversation: main }, context);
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
    // Enable the adapter by giving it the target session; it reads env on each poll.
    process.env.EVENT_CENTER_SESSION = session;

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
    conv.release();
  } finally {
    delete process.env.EVENT_CENTER_URL;
    delete process.env.EVENT_CENTER_CONSUMER_KEY;
    delete process.env.EVENT_CENTER_SESSION;
    await t?.close(context);
    await new Promise<void>((resolve) => fake.close(() => resolve()));
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
    try { rmSync(ROOT, { recursive: true, force: true }); } catch {}
  }
});
