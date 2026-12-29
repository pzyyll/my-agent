import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as ctx, withAbortSignal } from "@earendil-works/pi-roam/v1";
import { owner, testServer, type TestServer } from "@earendil-works/pi-roam/v1/testing";
import { EventCenterProvider } from "@event-center/pi-roam/contract.server";
import { EventCenterSettings } from "../contract.ts";

const root = fileURLToPath(new URL("../", import.meta.url));

test("server plugins have independent, restart-safe consumers outside the Session poll loop", async () => {
  const consumers: { id: string; name: string; status: string }[] = [];
  const calls: { path: string; auth?: string; body: Record<string, unknown> }[] = [];
  let keys = 0;
  const http = createServer(async (req, res) => {
    const path = new URL(req.url!, "http://localhost").pathname;
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
    calls.push({ path, auth: req.headers.authorization, body });
    const send = (value: unknown, status = 200) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(value));
    };
    if (path === "/api/v1/consumers") {
      if (req.method === "GET") return send({ items: consumers });
      const consumer = { name: body.name, id: `c${consumers.length}`, status: "active" };
      consumers.push(consumer);
      return send(consumer, 201);
    }
    if (path.endsWith("/keys")) return send({ key: `delivery-secret-${++keys}` }, 201);
    return send({ detail: "management-secret delivery-secret-1" }, 403);
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  let host: TestServer | undefined;
  try {
    const addr = http.address();
    assert.ok(addr && typeof addr === "object");
    host = await testServer({ plugins: [root], leaveOut: ["ssh"] }, ctx);
    const page = await host.client(await owner(host, ctx), ctx);
    const settings = await page.get(EventCenterSettings, {}, ctx);
    await settings.save({ baseUrl: `http://127.0.0.1:${addr.port}` }, ctx);
    const ensure = (server: TestServer, plugin: string) => server.host.root(async (c) => {
      const provider = await c.get(EventCenterProvider, { plugin });
      try { return await provider.ensureConsumer({}, c); } finally { provider.release(); }
    }, ctx);
    await assert.rejects(ensure(host, "myroam.kanban"));
    assert.equal(calls.length, 0);
    await settings.setSecret({ slot: "token", value: "management-secret" }, ctx);
    settings.release();
    // A page cannot resolve a server-local object, even when signed in as Owner.
    await assert.rejects(page.get(EventCenterProvider, { plugin: "myroam.kanban" }, withAbortSignal(AbortSignal.timeout(500), ctx)));
    const [first, again] = await Promise.all([ensure(host, "myroam.kanban"), ensure(host, "myroam.kanban")]);
    assert.deepEqual(first, { consumerId: "c0" });
    assert.deepEqual(again, first);
    assert.deepEqual(await ensure(host, "example.mail"), { consumerId: "c1" });
    host = await host.restart(ctx);
    assert.deepEqual(await ensure(host, "myroam.kanban"), first);
    await new Promise((resolve) => setTimeout(resolve, 650));
    assert.equal(keys, 2);
    assert.equal(consumers.length, 2);
    assert.equal(calls.filter((r) => r.path.endsWith("/claim")).length, 0);
    assert.ok(calls.every((r) => r.auth === "Bearer management-secret"));
    await host.host.root(async (c) => {
      const provider = await c.get(EventCenterProvider, { plugin: "myroam.kanban" });
      try {
        await assert.rejects(provider.claim({ waitSeconds: 0 }, c), (err) => {
          assert.doesNotMatch(String(err), /secret/);
          return true;
        });
        assert.equal(calls.at(-1)?.auth, "Bearer delivery-secret-1");
      } finally { provider.release(); }
    }, ctx);
  } finally {
    await host?.close(ctx);
    http.closeAllConnections();
    http.close();
  }
});

test("a consuming server can bound discovery when Event Center is absent", async () => {
  const server = await testServer({ plugins: [], leaveOut: ["ssh"] }, ctx);
  try {
    await server.host.root(async (c) => {
      await assert.rejects(c.get(EventCenterProvider, { plugin: "example.mail" }, { readyTimeout: 500 }));
    }, ctx);
    assert.equal((await owner(server, ctx)).kind, "person");
  } finally { await server.close(ctx); }
});
