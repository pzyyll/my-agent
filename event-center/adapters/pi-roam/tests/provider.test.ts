import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as ctx, withAbortSignal } from "@earendil-works/pi-roam/v1";
import { owner, testServer, type TestServer } from "@earendil-works/pi-roam/v1/testing";
import { EventCenterAvailability, EventCenterProvider, EventCenterSourceDirectory } from "@event-center/pi-roam/contract.server";
import { EventCenterSettings } from "../contract.ts";

const root = fileURLToPath(new URL("../", import.meta.url));

async function waitFor<T>(probe: () => T | undefined | Promise<T | undefined>, what: string, timeoutMs = 10000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("timed out waiting for " + what);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test("server plugins reuse one global key, pass consumer ids, and keep mappings across key rotation and restart", async () => {
  const consumers: { id: string; name: string; status: string }[] = [];
  const calls: { method: string; path: string; query: string; auth?: string; body: Record<string, unknown> }[] = [];
  const keyAttempts: string[] = [];
  let activeKey = "management-secret-one";
  const sourceCalls: (string | null)[] = [];
  const http = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://localhost");
    const path = url.pathname;
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
    calls.push({ method: req.method ?? "", path, query: url.search, auth: req.headers.authorization, body });
    const send = (value: unknown, status = 200) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(value));
    };
    if (path === "/api/v1/keys" || /^\/api\/v1\/consumers\/[^/]+\/keys$/.test(path)) {
      keyAttempts.push(`${req.method} ${path}`);
      return send({ detail: `per-consumer keys are not used ${activeKey}` }, 404);
    }
    if (req.headers.authorization !== `Bearer ${activeKey}`) {
      return send({ detail: `unexpected credential ${req.headers.authorization} ${activeKey}` }, 401);
    }
    if (path === "/api/v1/consumers") {
      if (req.method === "GET") return send({ items: consumers });
      const consumer = { name: body.name, id: `c${consumers.length}`, status: "active" };
      consumers.push(consumer);
      return send(consumer, 201);
    }
    if (path === "/api/v1/deliveries/claim") {
      return send({ detail: `claim denied ${activeKey} ${req.headers.authorization}` }, 403);
    }
    if (/^\/api\/v1\/deliveries\/[^/]+\/ack$/.test(path)) {
      if (!body.consumer_id || !body.lease_token) return send({ detail: "consumer_id and lease_token are required" }, 400);
      return send({ id: "d1", status: "acknowledged" });
    }
    if (/^\/api\/v1\/deliveries\/[^/]+\/nack$/.test(path)) {
      if (!body.consumer_id || !body.lease_token) return send({ detail: "consumer_id and lease_token are required" }, 400);
      return send({ id: "d1", status: "retry" });
    }
    if (path === "/api/v1/sources") {
      const cursor = url.searchParams.get("cursor");
      sourceCalls.push(cursor);
      if (req.method !== "GET" || req.headers.authorization !== `Bearer ${activeKey}` || sourceCalls.length > 2) {
        return send({ detail: `management-secret ${activeKey}` }, 403);
      }
      return send(cursor ? { items: [{ source: { id: "s2", name: "Generic", provider: "generic", external_id: "private" } }] } : {
        items: [{ source: { id: "s1", name: "Issues", provider: "github", external_id: "acme/repo", metadata: { secret: "private" } },
          webhook: { url: "https://example.test/private" }, webhook_secret: "private" }], next_cursor: "a+b&c",
      });
    }
    return send({ detail: `management-secret ${activeKey} ${req.headers.authorization}` }, 403);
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
    await settings.setSecret({ slot: "token", value: "management-secret-one" }, ctx);
    settings.release();
    // A page cannot resolve a server-local object, even when signed in as Owner.
    await assert.rejects(page.get(EventCenterProvider, { plugin: "myroam.kanban" }, withAbortSignal(AbortSignal.timeout(500), ctx)));
    const [first, again] = await Promise.all([ensure(host, "myroam.kanban"), ensure(host, "myroam.kanban")]);
    assert.deepEqual(first, { consumerId: "c0" });
    assert.deepEqual(again, first);
    assert.deepEqual(await ensure(host, "example.mail"), { consumerId: "c1" });
    assert.equal(keyAttempts.length, 0);
    host = await host.restart(ctx);
    assert.deepEqual(await ensure(host, "myroam.kanban"), first);
    assert.deepEqual(await ensure(host, "example.mail"), { consumerId: "c1" });
    await new Promise((resolve) => setTimeout(resolve, 650));
    assert.equal(keyAttempts.length, 0);
    assert.equal(consumers.length, 2);
    assert.equal(calls.filter((r) => r.path.endsWith("/claim")).length, 0);
    assert.ok(calls.every((r) => r.auth === "Bearer management-secret-one"));

    await host.host.root(async (c) => {
      const provider = await c.get(EventCenterProvider, { plugin: "myroam.kanban" });
      try {
        await assert.rejects(provider.claim({ waitSeconds: 0 }, c), (err) => {
          assert.doesNotMatch(String(err), /secret/);
          return true;
        });
        const claimCall = calls.at(-1)!;
        assert.equal(claimCall.path, "/api/v1/deliveries/claim");
        assert.equal(claimCall.auth, "Bearer management-secret-one");
        assert.equal(claimCall.body.consumer_id, "c0");
        assert.equal(claimCall.body.wait_seconds, 0);
        assert.deepEqual(await provider.ack({ deliveryId: "d1", leaseToken: "lease-1" }, c), { status: "acknowledged" });
        const ackCall = calls.at(-1)!;
        assert.equal(ackCall.path, "/api/v1/deliveries/d1/ack");
        assert.equal(ackCall.auth, "Bearer management-secret-one");
        assert.equal(ackCall.body.consumer_id, "c0");
        assert.equal(ackCall.body.lease_token, "lease-1");
        assert.deepEqual(await provider.nack({ deliveryId: "d1", leaseToken: "lease-1", error: "retry_later" }, c), { status: "retry" });
        const nackCall = calls.at(-1)!;
        assert.equal(nackCall.path, "/api/v1/deliveries/d1/nack");
        assert.equal(nackCall.auth, "Bearer management-secret-one");
        assert.equal(nackCall.body.consumer_id, "c0");
        assert.equal(nackCall.body.error, "retry_later");
      } finally { provider.release(); }
    }, ctx);

    // Rotate the single global key: the server rejects the old credential, while consumer mappings survive.
    activeKey = "management-secret-two";
    const page2 = await host.client(await owner(host, ctx), ctx);
    const settings2 = await page2.get(EventCenterSettings, {}, ctx);
    assert.equal((await settings2.setSecret({ slot: "token", value: "management-secret-two" }, ctx)).token, true);
    settings2.release();
    const callsBeforeRotationUse = calls.length;
    assert.deepEqual(await ensure(host, "myroam.kanban"), first);
    assert.deepEqual(await ensure(host, "example.mail"), { consumerId: "c1" });
    assert.equal(consumers.length, 2);
    assert.equal(keyAttempts.length, 0);
    await host.host.root(async (c) => {
      const provider = await c.get(EventCenterProvider, { plugin: "myroam.kanban" });
      try {
        await assert.rejects(provider.claim({ waitSeconds: 0 }, c), (err) => {
          assert.doesNotMatch(String(err), /secret/);
          return true;
        });
        assert.equal(calls.at(-1)!.auth, "Bearer management-secret-two");
        assert.equal(calls.at(-1)!.body.consumer_id, "c0");
      } finally { provider.release(); }
    }, ctx);
    assert.ok(calls.length > callsBeforeRotationUse);
    assert.ok(calls.slice(callsBeforeRotationUse).every((r) => r.auth === "Bearer management-secret-two"));

    host = await host.restart(ctx);
    assert.deepEqual(await ensure(host, "myroam.kanban"), first);
    assert.deepEqual(await ensure(host, "example.mail"), { consumerId: "c1" });
    assert.equal(consumers.length, 2);
    assert.equal(keyAttempts.length, 0);
    await host.host.root(async (c) => {
      const provider = await c.get(EventCenterProvider, { plugin: "myroam.kanban" });
      try {
        await assert.rejects(provider.claim({ waitSeconds: 0 }, c), (err) => {
          assert.doesNotMatch(String(err), /secret/);
          return true;
        });
        assert.equal(calls.at(-1)?.auth, "Bearer management-secret-two");
        assert.equal(calls.at(-1)?.body.consumer_id, "c0");
      } finally { provider.release(); }
      const directory = await c.get(EventCenterSourceDirectory, {});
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
    assert.equal(keyAttempts.length, 0);
    assert.ok(calls.every((r) => r.path !== "/api/v1/keys" && !/\/consumers\/[^/]+\/keys$/.test(r.path)));
  } finally {
    await host?.close(ctx);
    http.closeAllConnections();
    http.close();
  }
});

test("changing the base URL clears cached consumer mappings and never mixes credentials between servers", async () => {
  const makeServer = (key: string, idPrefix: string) => {
    const consumers: { id: string; name: string; status: string }[] = [];
    const calls: { method: string; path: string; auth?: string; body: Record<string, unknown> }[] = [];
    const server = createServer(async (req, res) => {
      const url = new URL(req.url!, "http://localhost");
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
      calls.push({ method: req.method ?? "", path: url.pathname, auth: req.headers.authorization, body });
      const send = (value: unknown, status = 200) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(value));
      };
      if (url.pathname === "/api/v1/keys" || /^\/api\/v1\/consumers\/[^/]+\/keys$/.test(url.pathname)) {
        return send({ detail: "per-consumer keys are not used" }, 404);
      }
      if (req.headers.authorization !== `Bearer ${key}`) {
        return send({ detail: `credential mixing rejected ${req.headers.authorization} ${key}` }, 401);
      }
      if (url.pathname === "/api/v1/consumers") {
        if (req.method === "GET") return send({ items: consumers });
        const consumer = { name: body.name, id: `${idPrefix}${consumers.length}`, status: "active" };
        consumers.push(consumer);
        return send(consumer, 201);
      }
      if (url.pathname === "/api/v1/deliveries/claim") {
        return send({ items: [] });
      }
      return send({ detail: "not found " + key }, 404);
    });
    return { server, consumers, calls };
  };
  const a = makeServer("secret-a", "a");
  const b = makeServer("secret-b", "b");
  await new Promise<void>((resolve) => a.server.listen(0, "127.0.0.1", resolve));
  await new Promise<void>((resolve) => b.server.listen(0, "127.0.0.1", resolve));
  const aAddr = a.server.address();
  const bAddr = b.server.address();
  assert.ok(aAddr && typeof aAddr === "object" && bAddr && typeof bAddr === "object");
  let host: TestServer | undefined;
  try {
    host = await testServer({ plugins: [root], leaveOut: ["ssh"] }, ctx);
    const page = await host.client(await owner(host, ctx), ctx);
    const settings = await page.get(EventCenterSettings, {}, ctx);
    await settings.save({ baseUrl: `http://127.0.0.1:${aAddr.port}` }, ctx);
    await settings.setSecret({ slot: "token", value: "secret-a" }, ctx);
    const ensure = (server: TestServer) => server.host.root(async (c) => {
      const provider = await c.get(EventCenterProvider, { plugin: "myroam.kanban" });
      try { return await provider.ensureConsumer({}, c); } finally { provider.release(); }
    }, ctx);
    assert.deepEqual(await ensure(host), { consumerId: "a0" });
    assert.equal(a.consumers.length, 1);
    await assert.rejects(settings.save({ baseUrl: `http://127.0.0.1:${bAddr.port}` }, ctx), /Remove the Event Center token/);
    assert.equal((await settings.removeSecret({ slot: "token" }, ctx)).token, false);
    await settings.save({ baseUrl: `http://127.0.0.1:${bAddr.port}` }, ctx);
    await settings.setSecret({ slot: "token", value: "secret-b" }, ctx);
    settings.release();
    const aCallsAfterSwitch = a.calls.length;
    assert.deepEqual(await ensure(host), { consumerId: "b0" });
    assert.equal(a.consumers.length, 1);
    assert.equal(b.consumers.length, 1);
    assert.equal(a.calls.length, aCallsAfterSwitch, "the old server receives no requests after the switch");
    assert.ok(b.calls.length > 0);
    assert.ok(b.calls.every((r) => r.auth === "Bearer secret-b"));
    host = await host.restart(ctx);
    assert.deepEqual(await ensure(host), { consumerId: "b0" });
    assert.equal(b.consumers.length, 1);
    assert.equal(a.calls.length, aCallsAfterSwitch);
    await host.host.root(async (c) => {
      const provider = await c.get(EventCenterProvider, { plugin: "myroam.kanban" });
      try {
        assert.deepEqual(await provider.claim({ waitSeconds: 0 }, c), { items: [] });
        const claim = b.calls.at(-1)!;
        assert.equal(claim.path, "/api/v1/deliveries/claim");
        assert.equal(claim.auth, "Bearer secret-b");
        assert.equal(claim.body.consumer_id, "b0");
      } finally { provider.release(); }
    }, ctx);
    assert.equal(a.calls.length, aCallsAfterSwitch);
    assert.ok(b.calls.every((r) => r.auth === "Bearer secret-b"));
    assert.ok(![...a.calls, ...b.calls].some((r) => r.path.includes("/keys")));
  } finally {
    await host?.close(ctx);
    a.server.closeAllConnections(); b.server.closeAllConnections();
    a.server.close(); b.server.close();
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

test("EventCenterAvailability isolates plugin SSE hints, reuses consumer ids with a rotated key, and disposes unused readers", async () => {
  const consumers: { id: string; name: string; status: string }[] = [];
  const streams = new Map<string, Set<import("node:http").ServerResponse>>();
  const streamAuths: { consumerId: string | null; auth: string }[] = [];
  const keyAttempts: string[] = [];
  let activeKey = "management-secret-one";
  let streamOpens = 0;
  let streamCloses = 0;

  const http = createServer(async (req, res) => {
    const u = new URL(req.url!, "http://localhost");
    const auth = req.headers.authorization ?? "";
    if (req.method === "GET" && u.pathname === "/api/v1/deliveries/stream") {
      const cid = u.searchParams.get("consumer_id");
      streamAuths.push({ consumerId: cid, auth });
      const sendProblem = (status: number, detail: string) => {
        res.writeHead(status, { "Content-Type": "application/problem+json" });
        res.end(JSON.stringify({ status, detail }));
      };
      if (auth !== `Bearer ${activeKey}`) return sendProblem(401, "revoked " + auth);
      if (!cid) return sendProblem(400, "consumer_id is required");
      if (!consumers.some((consumer) => consumer.id === cid && consumer.status === "active")) {
        return sendProblem(403, "consumer is disabled or missing " + auth);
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
    if (u.pathname === "/api/v1/keys" || /^\/api\/v1\/consumers\/[^/]+\/keys$/.test(u.pathname)) {
      keyAttempts.push(`${req.method} ${u.pathname}`);
      return send({ detail: `per-consumer keys are not used ${activeKey}` }, 404);
    }
    if (auth !== `Bearer ${activeKey}`) return send({ detail: `unexpected credential ${auth} ${activeKey}` }, 401);
    if (u.pathname === "/api/v1/consumers") {
      if (req.method === "GET") return send({ items: consumers });
      const consumer = { name: body.name, id: `c${consumers.length}`, status: "active" };
      consumers.push(consumer);
      return send(consumer, 201);
    }
    return send({ detail: `unexpected ${u.pathname} ${auth} ${activeKey}` }, 404);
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
    await settings.setSecret({ slot: "token", value: "management-secret-one" }, ctx);
    settings.release();

    let kId = "";
    let mId = "";
    // Verify independent consumers for kanban vs mail and that both streams use the global key plus consumer_id.
    await host.host.root(async (c) => {
      const kp = await c.get(EventCenterProvider, { plugin: "myroam.kanban" });
      const mp = await c.get(EventCenterProvider, { plugin: "example.mail" });
      const ka = await c.get(EventCenterAvailability, { plugin: "myroam.kanban" });
      const ma = await c.get(EventCenterAvailability, { plugin: "example.mail" });
      try {
        kId = (await kp.ensureConsumer({}, c)).consumerId;
        mId = (await mp.ensureConsumer({}, c)).consumerId;
        assert.notEqual(kId, mId);

        let kResolved = false;
        let mResolved = false;
        const wk = ka.waitForChange({ after: "" }, c).then((r) => { kResolved = true; return r; });
        const wm = ma.waitForChange({ after: "" }, c).then((r) => { mResolved = true; return r; });
        await waitFor(() => (
          streamAuths.some((s) => s.consumerId === kId) && streamAuths.some((s) => s.consumerId === mId)
            ? true : undefined
        ), "initial availability streams");
        assert.ok(streamAuths.every((s) => s.auth === "Bearer management-secret-one"));
        await new Promise((r) => setTimeout(r, 120));
        assert.equal(kResolved, false);
        assert.equal(mResolved, false);

        // Emit only for kanban -> mail stays waiting.
        emitHint(kId);
        const r1 = await wk;
        assert.ok(r1.revision.length > 0);
        await new Promise((r) => setTimeout(r, 80));
        assert.equal(mResolved, false);

        // Emit second hint while caller is processing -> next waitForChange returns immediately on the SAME SSE connection.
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

        // Cancellation ends wait promptly without leaking credentials.
        const cancelAc = new AbortController();
        const wCancel = ma.waitForChange({ after: "" }, withAbortSignal(cancelAc.signal, c));
        setTimeout(() => cancelAc.abort(), 60);
        await assert.rejects(wCancel);

        // Emit for mail resolves normally.
        const wm2 = ma.waitForChange({ after: "" }, c);
        await new Promise((r) => setTimeout(r, 60));
        emitHint(mId);
        assert.ok((await wm2).revision.length > 0);
        void wm.catch(() => {});
      } finally {
        ka.release();
        ma.release();
        kp.release();
        mp.release();
      }
    }, ctx);
    await waitFor(() => (streamCloses === streamOpens ? true : undefined), "first SSE streams closed", 5000);

    // Rotate the single global key. The server now rejects the old credential.
    activeKey = "rotated-secret";
    const page2 = await host.client(await owner(host, ctx), ctx);
    const settings2 = await page2.get(EventCenterSettings, {}, ctx);
    await settings2.setSecret({ slot: "token", value: "rotated-secret" }, ctx);
    settings2.release();
    assert.equal(consumers.length, 2);
    assert.equal(keyAttempts.length, 0);

    // Existing consumer mappings survive rotation and new SSE readers use the new key with the same consumer_id.
    const priorAuths = streamAuths.length;
    const opensBeforeRotation = streamOpens;
    await host.host.root(async (c) => {
      const kp = await c.get(EventCenterProvider, { plugin: "myroam.kanban" });
      const mp = await c.get(EventCenterProvider, { plugin: "example.mail" });
      const ka = await c.get(EventCenterAvailability, { plugin: "myroam.kanban" });
      const ma = await c.get(EventCenterAvailability, { plugin: "example.mail" });
      try {
        assert.deepEqual(await kp.ensureConsumer({}, c), { consumerId: kId });
        assert.deepEqual(await mp.ensureConsumer({}, c), { consumerId: mId });
        const wk = ka.waitForChange({ after: "" }, c);
        const wm = ma.waitForChange({ after: "" }, c);
        await waitFor(() => {
          const fresh = streamAuths.slice(priorAuths);
          const hasKanban = fresh.some((s) => s.auth === "Bearer rotated-secret" && s.consumerId === kId);
          const hasMail = fresh.some((s) => s.auth === "Bearer rotated-secret" && s.consumerId === mId);
          return hasKanban && hasMail ? true : undefined;
        }, "credential rotation streams");
        assert.ok(streamAuths.slice(priorAuths).every((s) => s.auth === "Bearer rotated-secret"));
        emitHint(kId);
        emitHint(mId);
        assert.ok((await wk).revision.length > 0);
        assert.ok((await wm).revision.length > 0);
      } finally {
        ka.release();
        ma.release();
        kp.release();
        mp.release();
      }
    }, ctx);
    assert.ok(streamOpens >= opensBeforeRotation + 2);
    assert.equal(consumers.length, 2);
    assert.equal(keyAttempts.length, 0);
    await waitFor(() => (streamCloses === streamOpens ? true : undefined), "all SSE streams closed", 5000);

    // A revoked credential rejects waiters without leaking the credential.
    activeKey = "revoked-secret";
    await host.host.root(async (c) => {
      const ka = await c.get(EventCenterAvailability, { plugin: "myroam.kanban" });
      try {
        await assert.rejects(ka.waitForChange({ after: "" }, c), (err) => {
          assert.doesNotMatch(String(err), /secret/);
          return true;
        });
      } finally { ka.release(); }
    }, ctx);
    assert.equal(keyAttempts.length, 0);
    assert.equal(consumers.length, 2);
  } finally {
    await host?.close(ctx);
    http.closeAllConnections();
    http.close();
  }
});

test("a consuming server rejects a subscription whose stored conditions differ from its requested filter", async () => {
  const consumers: { id: string; name: string; status: string }[] = [];
  const subscriptions: any[] = [];
  const creates: any[] = [];
  const http = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://localhost");
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
    const send = (value: unknown, status = 200) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(value));
    };
    if (url.pathname === "/api/v1/deliveries/stream") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store, no-transform" });
      res.write(": connected\n\n");
      req.on("close", () => res.end());
      return;
    }
    if (url.pathname === "/api/v1/consumers") {
      if (req.method === "GET") return send({ items: consumers });
      const consumer = { name: body.name, id: `c${consumers.length}`, status: "active" };
      consumers.push(consumer);
      return send(consumer, 201);
    }
    if (url.pathname === "/api/v1/subscriptions" && req.method === "GET") return send({ items: subscriptions });
    if (url.pathname === "/api/v1/subscriptions" && req.method === "POST") {
      creates.push(body);
      // Simulate a server that accepts the write but drops conditions from the stored filter.
      const { conditions: _conditions, ...storedFilter } = body.filter ?? {};
      const row = { id: "sub-1", consumer_id: body.consumer_id, source_id: body.source_id, title: body.title, enabled: true, filter: storedFilter, scope_mode: "current" };
      subscriptions.push(row);
      return send(row, 201);
    }
    return send({ detail: "not found" }, 404);
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const addr = http.address();
  assert.ok(addr && typeof addr === "object");
  let host: TestServer | undefined;
  try {
    host = await testServer({ plugins: [root], leaveOut: ["ssh"] }, ctx);
    const page = await host.client(await owner(host, ctx), ctx);
    const settings = await page.get(EventCenterSettings, {}, ctx);
    await settings.save({ baseUrl: `http://127.0.0.1:${addr.port}` }, ctx);
    await settings.setSecret({ slot: "token", value: "management-secret" }, ctx);
    settings.release();
    await host.host.root(async (c) => {
      const provider = await c.get(EventCenterProvider, { plugin: "myroam.kanban" });
      try {
        await assert.rejects(
          provider.subscribe({ sourceId: "src-1", filter: { types: ["github.workflow_run.completed"], conditions: [{ field: "conclusion", operator: "in", values: ["failure", 1, "1", true] }] } }, c),
          (err) => { assert.match(String(err), /subscription_filter_mismatch/); return true; },
        );
      } finally { provider.release(); }
    }, ctx);
    assert.equal(creates.length, 1, "one subscription create was sent");
    assert.equal(creates[0].title, "Plugin myroam.kanban", "provider subscribe supplies a plugin title");
    assert.equal(creates[0].consumer_id, "c0");
    assert.equal(creates[0].source_id, "src-1");
  } finally {
    await host?.close(ctx);
    http.closeAllConnections();
    http.close();
  }
});

test("a consuming server validates single-type rules, rejects dropped, old-format or different stored rules, and reuses equivalent rules", async () => {
  const consumers: { id: string; name: string; status: string }[] = [];
  const subscriptions: any[] = [];
  const creates: any[] = [];
  let health: any = { status: "ok", version: "test", subscription_rules: true, subscription_rule_format: "single_type_v1" };
  let storedFilterFor: (requestedFilter: any) => any = (filter) => filter;
  const http = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://localhost");
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
    const send = (value: unknown, status = 200) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(value));
    };
    if (url.pathname === "/healthz") return send(health);
    if (url.pathname === "/api/v1/deliveries/stream") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store, no-transform" });
      res.write(": connected\n\n");
      req.on("close", () => res.end());
      return;
    }
    if (url.pathname === "/api/v1/consumers") {
      if (req.method === "GET") return send({ items: consumers });
      const consumer = { name: body.name, id: `c${consumers.length}`, status: "active" };
      consumers.push(consumer);
      return send(consumer, 201);
    }
    if (url.pathname === "/api/v1/subscriptions" && req.method === "GET") return send({ items: subscriptions });
    if (url.pathname === "/api/v1/subscriptions" && req.method === "POST") {
      creates.push(body);
      const row = { id: `sub-${subscriptions.length + 1}`, consumer_id: body.consumer_id, source_id: body.source_id, title: body.title, enabled: true, filter: storedFilterFor(body.filter ?? {}), scope_mode: "current" };
      subscriptions.push(row);
      return send(row, 201);
    }
    return send({ detail: "not found" }, 404);
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const addr = http.address();
  assert.ok(addr && typeof addr === "object");
  let host: TestServer | undefined;
  try {
    host = await testServer({ plugins: [root], leaveOut: ["ssh"] }, ctx);
    const page = await host.client(await owner(host, ctx), ctx);
    const settings = await page.get(EventCenterSettings, {}, ctx);
    await settings.save({ baseUrl: `http://127.0.0.1:${addr.port}` }, ctx);
    await settings.setSecret({ slot: "token", value: "management-secret" }, ctx);
    settings.release();
    const rules = [
      { type: "github.issue.opened" },
      { type: "github.pull_request.*" },
      { type: "github.workflow_run.completed", conditions: [{ field: "conclusion", operator: "in", values: ["failure", "timed_out"] }] },
      { type: "github.workflow_run.completed", conditions: [{ field: "conclusion", operator: "in", values: ["startup_failure"] }, { field: "attempt", operator: "in", values: [1, "1", true, "true"] }] },
    ];
    const filter = { rules, exclude_actors: ["blocked"] };
    const subscribe = (sourceId: string, requestedFilter: any, accept?: (error: unknown) => boolean) => host!.host.root(async (c) => {
      const provider = await c.get(EventCenterProvider, { plugin: "myroam.kanban" });
      try {
        const result = await provider.subscribe({ sourceId, filter: requestedFilter }, c);
        return { result };
      } catch (error) {
        if (accept) { assert.ok(accept(error), "unexpected error: " + String(error)); return { error: String(error) }; }
        throw error;
      } finally { provider.release(); }
    }, ctx);

    health = { status: "ok", version: "old" };
    const old = await subscribe("src-old", filter, () => true);
    assert.match(old.error ?? "", /failed/);
    assert.equal(subscriptions.length, 0, "an old server receives no subscription write with rules");

    health = { status: "ok", version: "retired", subscription_rules: true };
    const oldFormat = await subscribe("src-retired", filter, () => true);
    assert.match(oldFormat.error ?? "", /failed/);
    assert.equal(subscriptions.length, 0, "a server without single_type_v1 receives no write");

    health = { status: "ok", version: "test", subscription_rules: true, subscription_rule_format: "single_type_v1" };
    const oldShape = await subscribe("src-shape", { rules: [{ types: ["github.issue.opened"] }], exclude_actors: ["blocked"] }, () => true);
    assert.ok(oldShape.error, "retired multi-type rule shape is rejected by the provider contract");
    assert.equal(subscriptions.length, 0);

    storedFilterFor = (requested) => { const { rules: _rules, ...rest } = requested; return rest; };
    const dropped = await subscribe("src-drop", filter, (error) => /subscription_filter_mismatch/.test(String(error)));
    assert.match(dropped.error ?? "", /subscription_filter_mismatch/);
    assert.equal(subscriptions.length, 1);

    storedFilterFor = (requested) => ({ ...requested, rules: [...requested.rules.slice(0, -1), { ...requested.rules.at(-1), conditions: [{ field: "conclusion", operator: "in", values: ["success"] }] }] });
    const different = await subscribe("src-different", filter, (error) => /subscription_filter_mismatch/.test(String(error)));
    assert.match(different.error ?? "", /subscription_filter_mismatch/);
    assert.equal(subscriptions.length, 2);

    storedFilterFor = (requested) => requested.rules ? requested : { ...requested, rules: [{ type: "github.issue.opened" }] };
    const legacyAsked = await subscribe("src-legacy-asked", { types: ["github.issue.opened"], exclude_actors: ["blocked"] }, (error) => /subscription_filter_mismatch/.test(String(error)));
    assert.match(legacyAsked.error ?? "", /subscription_filter_mismatch/);

    storedFilterFor = (requested) => requested;
    const matched = await subscribe("src-match", filter);
    assert.ok(matched.result?.subscriptionId);
    assert.equal(creates.length, 4, "every write reached the server with a valid title");
    for (const created of creates) {
      assert.equal(created.title, "Plugin myroam.kanban");
      assert.equal(created.title.length >= 1 && created.title.length <= 120, true);
      assert.equal(/[\u0000-\u001f\u007f]/.test(created.title), false);
    }
    const countAfterMatch = subscriptions.length;
    const reordered = {
      rules: [
        { type: "github.workflow_run.completed", conditions: [{ field: "attempt", operator: "in", values: ["true", true, "1", 1] }, { field: "conclusion", operator: "in", values: ["startup_failure"] }] },
        { type: "github.workflow_run.completed", conditions: [{ field: "conclusion", operator: "in", values: ["timed_out", "failure"] }] },
        { type: "github.pull_request.*", conditions: [] },
        { type: "github.issue.opened" },
      ],
      exclude_actors: ["blocked"],
    };
    const reused = await subscribe("src-match", reordered);
    assert.equal(reused.result?.subscriptionId, matched.result?.subscriptionId);
    assert.equal(subscriptions.length, countAfterMatch, "equivalent rules reuse the subscription");
    const typesOnly = await subscribe("src-match", { types: ["github.issue.opened"], exclude_actors: ["blocked"] }, (error) => /subscription_filter_mismatch/.test(String(error)));
    assert.match(typesOnly.error ?? "", /subscription_filter_mismatch/);
  } finally {
    await host?.close(ctx);
    http.closeAllConnections();
    http.close();
  }
});
