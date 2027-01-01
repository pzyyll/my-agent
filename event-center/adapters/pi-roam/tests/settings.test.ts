import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as ctx, type SessionId } from "@earendil-works/pi-roam/v1";
import { owner, person, testServer, thingsStore, ids, type TestServer } from "@earendil-works/pi-roam/v1/testing";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { EventCenterRoutines } from "../routines.ts";
import { EventCenterSettings } from "../contract.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const baseUrl = "http://127.0.0.1:18085";
async function ownerSettings(host: TestServer) {
  const client = await host.client(await owner(host, ctx), ctx);
  return client.get(EventCenterSettings, {}, ctx);
}
const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
  const file = join(dir, name); return statSync(file).isDirectory() ? files(file) : [file];
});

test("one connection config stores the Event Center and optional legacy GitHub tokens in Vault, survives restart and keeps unused credentials", async () => {
  delete process.env.EVENT_CENTER_URL; delete process.env.EVENT_CENTER_ADMIN_KEY; delete process.env.EVENT_CENTER_GITHUB_TOKEN;
  let host: TestServer | undefined;
  try {
    host = await testServer({ plugins: [root], leaveOut: ["ssh"] }, ctx);
    let api = await ownerSettings(host);
    assert.deepEqual(await api.read({}, ctx), { configured: false, baseUrl: "", token: false, github: false });
    await assert.rejects(api.save({ baseUrl: "http://example.org" }, ctx));
    await assert.rejects(api.save({ baseUrl: "ftp://example.org" }, ctx));
    assert.equal((await api.save({ baseUrl }, ctx)).configured, true);
    assert.equal((await api.setSecret({ slot: "token", value: "event-secret" }, ctx)).token, true);
    // A legacy GitHub token saved by an older plugin is kept untouched: the slimmed plugin never reads or deletes it.
    assert.equal((await api.setSecret({ slot: "github", value: "github-secret" }, ctx)).github, true);
    assert.equal((await api.setSecret({ slot: "token", value: "event-rotated" }, ctx)).token, true);
    await assert.rejects(api.save({ baseUrl: "https://other.example" }, ctx), /Remove the Event Center token/);
    let read = await api.read({}, ctx);
    assert.equal(read.token && read.github && read.configured, true);
    assert.ok(!JSON.stringify(read).includes("secret"));
    for (const file of files(host.dataDir)) {
      const data = readFileSync(file);
      for (const secret of ["event-secret", "event-rotated", "github-secret"]) assert.equal(data.includes(Buffer.from(secret)), false);
    }
    const guest = await host.client(await person(host, { name: "Guest" }, ctx), ctx);
    await assert.rejects(async () => (await guest.get(EventCenterSettings, {}, ctx)).read({}, ctx));
    api.release(); host = await host.restart(ctx); api = await ownerSettings(host);
    assert.deepEqual(await api.read({}, ctx), { configured: true, baseUrl, token: true, github: true });
    // Removing the Event Center token leaves the old GitHub token untouched; only an explicit removal clears it.
    assert.equal((await api.removeSecret({ slot: "token" }, ctx)).token, false);
    assert.deepEqual(await api.read({}, ctx), { configured: true, baseUrl, token: false, github: true });
    assert.equal((await api.removeSecret({ slot: "github" }, ctx)).github, false);
    assert.equal((await api.save({ baseUrl: "https://other.example" }, ctx)).baseUrl, "https://other.example");
    api.release();
  } finally { await host?.close(ctx); }
});

test("session consumer binding is automatic, reused across restarts, exposed for MCP targeting and never exposes the management key", async () => {
  const saved = { url: process.env.EVENT_CENTER_URL, admin: process.env.EVENT_CENTER_ADMIN_KEY };
  delete process.env.EVENT_CENTER_URL; delete process.env.EVENT_CENTER_ADMIN_KEY;
  const state = { consumers: [] as { id: string; name: string; status: string }[], requests: [] as { method: string; path: string }[] };
  const send = (res: any, status: number, value?: unknown) => {
    if (value === undefined) { res.writeHead(status); res.end(); return; }
    res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(value));
  };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
    state.requests.push({ method: req.method ?? "GET", path: url.pathname });
    if (req.method === "GET" && url.pathname === "/api/v1/deliveries/stream") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store, no-transform" });
      res.write(": connected\n\n");
      req.on("close", () => res.end());
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/v1/consumers") return send(res, 200, { items: state.consumers });
    if (req.method === "POST" && url.pathname === "/api/v1/consumers") {
      if (state.consumers.some((c) => c.name === body.name)) return send(res, 409, { title: "Conflict" });
      const consumer = { id: `consumer-${state.consumers.length + 1}`, name: body.name, status: "active" };
      state.consumers.push(consumer);
      return send(res, 201, consumer);
    }
    if (req.method === "GET" && url.pathname === "/api/v1/subscriptions") return send(res, 200, { items: [] });
    return send(res, 404, { title: "Not Found" });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ec-settings-bind-")));
  let host: TestServer | undefined;
  let routines: any;
  try {
    host = await testServer({ plugins: [root], leaveOut: ["ssh"] }, ctx);
    const boss = await owner(host, ctx);
    const client = await host.client(boss, ctx);
    const store = await thingsStore(host.host, ctx);
    const device = await host.host.root(async (r: any) => (await r.get(OneThing, { kind: ThisDevice.name })).thing.value, ctx);
    const folder = join(dir, "s1"); mkdirSync(folder, { recursive: true });
    const session = (await store.makeWorkspace({
      kind: SessionWorkspace.name, workspace: store.pi, name: "Target session",
      input: { shared: true, location: { kind: "folder", location: { machine: device as never, folder: ids.folder(folder) } } },
      by: { kind: "person", person: boss.person },
    }, ctx)) as unknown as SessionId;
    const settings = await client.get(EventCenterSettings, {}, ctx);
    await settings.save({ baseUrl: `http://127.0.0.1:${address.port}` }, ctx);
    await settings.setSecret({ slot: "token", value: "ec-secret-admin-key" }, ctx);
    settings.release();

    routines = await client.get(EventCenterRoutines, { session }, ctx);
    const first = await routines.list({}, ctx);
    assert.equal(first.configured, true);
    assert.equal(state.consumers.length, 1, "opening the session's settings binds one consumer automatically");
    assert.equal(state.consumers[0]!.name, `pi-roam-${session}`);
    assert.equal(first.consumerId, state.consumers[0]!.id, "the session settings expose the copyable Consumer ID for MCP");
    assert.equal(JSON.stringify(first).includes("ec-secret-admin-key"), false, "the management key never reaches the session");
    assert.ok(!state.requests.some((r) => /\/keys(\/|$)/.test(r.path)), "no API key is created");
    assert.equal(state.requests.filter((r) => r.method === "POST" && r.path === "/api/v1/consumers").length, 1);

    const again = await routines.list({}, ctx);
    assert.equal(again.consumerId, first.consumerId);
    assert.equal(state.consumers.length, 1, "a second read reuses the stored consumer");
    assert.equal(state.requests.filter((r) => r.method === "POST" && r.path === "/api/v1/consumers").length, 1);
    routines.release();

    host = await host.restart(ctx);
    const client2 = await host.client(await owner(host, ctx), ctx);
    routines = await client2.get(EventCenterRoutines, { session }, ctx);
    const afterRestart = await routines.list({}, ctx);
    assert.equal(afterRestart.consumerId, first.consumerId, "the binding survives a restart and is reused");
    assert.equal(state.consumers.length, 1, "a restart creates no second consumer");
    assert.equal(state.requests.filter((r) => r.method === "POST" && r.path === "/api/v1/consumers").length, 1);
    assert.equal(JSON.stringify(afterRestart).includes("ec-secret-admin-key"), false);
  } finally {
    routines?.release?.();
    await host?.close(ctx).catch(() => {});
    server.closeAllConnections(); server.close();
    if (saved.url === undefined) delete process.env.EVENT_CENTER_URL; else process.env.EVENT_CENTER_URL = saved.url;
    if (saved.admin === undefined) delete process.env.EVENT_CENTER_ADMIN_KEY; else process.env.EVENT_CENTER_ADMIN_KEY = saved.admin;
    rmSync(dir, { recursive: true, force: true });
  }
});
