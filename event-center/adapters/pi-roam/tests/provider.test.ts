import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as ctx, withAbortSignal } from "@earendil-works/pi-roam/v1";
import { owner, testServer, type TestServer } from "@earendil-works/pi-roam/v1/testing";
import { EventCenterAvailability, EventCenterProvider, EventCenterSourceDirectory } from "@event-center/pi-roam/contract.server";
import { EventCenterSettings } from "../contract.ts";

const root = fileURLToPath(new URL("../", import.meta.url));

test("server plugins have independent, restart-safe consumers outside the Session poll loop", async () => {
  const consumers: { id: string; name: string; status: string }[] = [];
  const calls: { path: string; auth?: string; body: Record<string, unknown> }[] = [];
  let keys = 0;
  const sourceCalls: (string | null)[] = [];
  const http = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://localhost");
    const path = url.pathname;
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
    if (path === "/api/v1/sources") {
      const cursor = url.searchParams.get("cursor");
      sourceCalls.push(cursor);
      if (req.method !== "GET" || req.headers.authorization !== "Bearer management-secret" || sourceCalls.length > 2) {
        return send({ detail: "management-secret delivery-secret-1" }, 403);
      }
      return send(cursor ? { items: [{ source: { id: "s2", name: "Generic", provider: "generic", external_id: "private" } }] } : {
        items: [{ source: { id: "s1", name: "Issues", provider: "github", external_id: "acme/repo", metadata: { secret: "private" } },
          webhook: { url: "https://example.test/private" }, webhook_secret: "private" }], next_cursor: "a+b&c",
      });
    }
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
      const directory = await c.get(EventCenterSourceDirectory, {}, c);
      try {
        assert.deepEqual(await directory.list({}, c), { sources: [
          { id: "s1", label: "Issues", provider: "github", repository: "acme/repo" },
          { id: "s2", label: "Generic", provider: "generic" },
        ] });
        assert.deepEqual(sourceCalls, [null, "a+b&c"]);
        await assert.rejects(directory.list({}, c), (err) => {
          assert.doesNotMatch(String(err), /secret/);
          return true;
        });
        assert.deepEqual(sourceCalls, [null, "a+b&c", null]);
      } finally { directory.release(); }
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

test("EventCenterAvailability isolates plugin SSE hints, retains missed revisions, supports cancellation and disposes unused readers", async () => {
  const consumers: { id: string; name: string; status: string }[] = [];
  const streams = new Map<string, Set<import("node:http").ServerResponse>>();
  const keyToConsumer = new Map<string, string>();
  let keys = 0;
  let streamOpens = 0;
  let streamCloses = 0;
  let revokedConsumer: string | undefined;

  const http = createServer(async (req, res) => {
    const u = new URL(req.url!, "http://localhost");
    const auth = req.headers.authorization ?? "";
    if (req.method === "GET" && u.pathname === "/api/v1/deliveries/stream") {
      const cid = keyToConsumer.get(auth);
      if (!cid || cid === revokedConsumer) {
        res.writeHead(401, { "Content-Type": "application/problem+json" });
        return res.end(JSON.stringify({ status: 401, detail: "revoked " + auth }));
      }
      streamOpens++;
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store, no-transform" });
      res.write(": connected\n\n");
      let set = streams.get(cid);
      if (!set) { set = new Set(); streams.set(cid, set); }
      set.add(res);
      req.on("close", () => {
        streamCloses++;
        set!.delete(res);
      });
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
    const send = (value: unknown, status = 200) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(value));
    };
    if (u.pathname === "/api/v1/consumers") {
      if (req.method === "GET") return send({ items: consumers });
      const consumer = { name: body.name, id: `c${consumers.length}`, status: "active" };
      consumers.push(consumer);
      return send(consumer, 201);
    }
    const keyMatch = u.pathname.match(/^\/api\/v1\/consumers\/([^/]+)\/keys$/);
    if (keyMatch) {
      const k = `delivery-secret-${++keys}`;
      keyToConsumer.set(`Bearer ${k}`, keyMatch[1]!);
      return send({ key: k }, 201);
    }
    return send({ detail: "unexpected " + u.pathname }, 404);
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const addr = http.address();
  assert.ok(addr && typeof addr === "object");

  const emitHint = (consumerId: string) => {
    for (const r of streams.get(consumerId) ?? []) {
      r.write("event: delivery.available\ndata: {}\n\n");
    }
  };

  let host: TestServer | undefined;
  try {
    host = await testServer({ plugins: [root], leaveOut: ["ssh"] }, ctx);
    const page = await host.client(await owner(host, ctx), ctx);
    const settings = await page.get(EventCenterSettings, {}, ctx);
    await settings.save({ baseUrl: `http://127.0.0.1:${addr.port}` }, ctx);
    await settings.setSecret({ slot: "token", value: "management-secret" }, ctx);
    settings.release();

    // Verify independent consumers for kanban vs mail.
    await host.host.root(async (c) => {
      const kp = await c.get(EventCenterProvider, { plugin: "myroam.kanban" });
      const mp = await c.get(EventCenterProvider, { plugin: "example.mail" });
      const ka = await c.get(EventCenterAvailability, { plugin: "myroam.kanban" });
      const ma = await c.get(EventCenterAvailability, { plugin: "example.mail" });
      try {
        const kId = (await kp.ensureConsumer({}, c)).consumerId;
        const mId = (await mp.ensureConsumer({}, c)).consumerId;
        assert.notEqual(kId, mId);

        let kResolved = false;
        let mResolved = false;
        const wk = ka.waitForChange({ after: "" }, c).then((r) => { kResolved = true; return r; });
        const wm = ma.waitForChange({ after: "" }, c).then((r) => { mResolved = true; return r; });
        await new Promise((r) => setTimeout(r, 120));
        assert.equal(kResolved, false);
        assert.equal(mResolved, false);

        // Emit only for kanban -> mail stays waiting.
        emitHint(kId);
        const r1 = await wk;
        assert.ok(r1.revision.length > 0);
        await new Promise((r) => setTimeout(r, 80));
        assert.equal(mResolved, false);

        // Emit second hint while caller is processing -> next waitForChange returns immediately on the SAME SSE connection!
        const opensBeforeSecondHint = streamOpens;
        const closesBeforeSecondHint = streamCloses;
        emitHint(kId);
        await new Promise((r) => setTimeout(r, 50));
        const r2 = await ka.waitForChange({ after: r1.revision }, c);
        assert.notEqual(r2.revision, r1.revision);
        assert.equal(streamOpens, opensBeforeSecondHint);
        assert.equal(streamCloses, closesBeforeSecondHint);

        // Stale nonempty revision returns immediately.
        const rStale = await ka.waitForChange({ after: "stale-epoch:0" }, c);
        assert.equal(rStale.revision, r2.revision);

        // Cancellation ends wait promptly without throwing secret leakage.
        const cancelAc = new AbortController();
        const wCancel = ma.waitForChange({ after: "" }, withAbortSignal(cancelAc.signal, c));
        setTimeout(() => cancelAc.abort(), 60);
        await assert.rejects(wCancel);

        // Emit for mail resolves normally.
        const wm2 = ma.waitForChange({ after: "" }, c);
        await new Promise((r) => setTimeout(r, 60));
        emitHint(mId);
        assert.ok((await wm2).revision.length > 0);

        // Revocation rejects without leaking credentials.
        revokedConsumer = kId;
        for (const r of streams.get(kId) ?? []) r.end();
        const wRev = ka.waitForChange({ after: r2.revision }, c);
        await assert.rejects(wRev, (err) => {
          assert.doesNotMatch(String(err), /secret/);
          return true;
        });
        void wm.catch(() => {});
      } finally {
        ka.release();
        ma.release();
        kp.release();
        mp.release();
      }
    }, ctx);

    // Wait briefly for reference disposal to close SSE connections.
    await new Promise((r) => setTimeout(r, 150));
    assert.ok(streamOpens >= 2);
    assert.equal(streamCloses, streamOpens);
  } finally {
    await host?.close(ctx);
    http.closeAllConnections();
    http.close();
  }
});
