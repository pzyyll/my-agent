// Session-scoped Routines remote against the real Pi Roam host: authorization through the session's agent thing,
// non-provisioning reads, consumer-scoped aggregation, read-only GitHub inspection and owned-subscription writes.
// Local Event Center and GitHub HTTP stand-ins replace the two upstreams; no live service is touched.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx, type PiRoamPrincipal, type SessionId } from "@earendil-works/pi-roam/v1";
import { owner, person, testServer, thingsStore, ids, type TestServer } from "@earendil-works/pi-roam/v1/testing";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { EventCenterAdmin, EventCenterSettings } from "../contract.ts";
import { EventCenterRoutines } from "../routines.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const EC_KEY = "ec_global_test_key";
const GH_KEY = "gh_builtin_test_token";

async function readBody(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : undefined;
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return `http://127.0.0.1:${address.port}`;
}

async function waitFor<T>(probe: () => T | undefined | Promise<T | undefined>, what: string, timeoutMs = 15000, intervalMs = 25): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("timed out waiting for " + what);
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

type FakeConsumer = { id: string; name: string; status: string; created_at: string; updated_at: string };
type FakeSource = { source: any; webhook?: any; watcher?: any };
type FakeSubscription = { id: string; consumer_id: string; source_id: string; enabled: boolean; filter: any; scope_mode: string; created_at: string; updated_at: string };
type FakeDelivery = { id: string; subscription_id: string; consumer_id: string; event_id: string; status: string; attempt_count: number; max_attempts: number; next_attempt_at: string; lease_token?: string; lease_expires_at?: string | null; acked_at?: string | null; last_error?: string | null; created_at: string; updated_at: string };
type FakeEvent = { id: string; source_id: string; external_id: string; type: string; subject?: string; payload: any; occurred_at: string; received_at: string; duplicate_count: number; cloudevent: any };

function createEventCenter() {
  const ec = {
    apiKeys: [EC_KEY],
    streamKeys: [EC_KEY],
    consumers: [] as FakeConsumer[],
    sources: [] as FakeSource[],
    subscriptions: [] as FakeSubscription[],
    deliveries: [] as FakeDelivery[],
    events: new Map<string, FakeEvent>(),
    requests: [] as { method: string; path: string; query: string; body: any }[],
    streams: new Map<ServerResponse, string | null>(),
    streamRequests: [] as { consumerId: string | null; authorization: string | undefined; accepted: boolean }[],
    fail: new Map<string, { status: number; body: any }>(),
    eventDelayMs: 0,
    eventInFlight: 0,
    eventMaxInFlight: 0,
  };
  const send = (res: ServerResponse, status: number, value?: unknown) => {
    if (value === undefined) { res.writeHead(status); res.end(); return; }
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(value));
  };
  const page = <T>(items: T[], url: URL): { items: T[]; next_cursor?: string } => {
    const rawLimit = Number(url.searchParams.get("limit") ?? "50");
    const limit = Number.isFinite(rawLimit) ? Math.min(100, Math.max(1, Math.trunc(rawLimit))) : 50;
    const rawCursor = url.searchParams.get("cursor");
    const start = rawCursor ? Number(rawCursor) : 0;
    assert.ok(Number.isInteger(start) && start >= 0, "cursor is a non-negative integer");
    const slice = items.slice(start, start + limit);
    return start + limit < items.length ? { items: slice, next_cursor: String(start + limit) } : { items: slice };
  };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const method = req.method ?? "GET";
    const body = await readBody(req);
    ec.requests.push({ method, path: url.pathname, query: url.search, body });
    const fail = ec.fail.get(`${method} ${url.pathname}`);
    if (fail) return send(res, fail.status, fail.body);
    const token = (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
    if (method === "GET" && url.pathname === "/api/v1/deliveries/stream") {
      const accepted = ec.streamKeys.includes(token);
      ec.streamRequests.push({ consumerId: url.searchParams.get("consumer_id"), authorization: req.headers.authorization, accepted });
      if (!accepted) return send(res, 403, { status: 403, title: "Forbidden", detail: `stream credential rejected ${token}` });
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store, no-transform" });
      res.write(": connected\n\n");
      ec.streams.set(res, url.searchParams.get("consumer_id"));
      res.on("close", () => ec.streams.delete(res));
      return;
    }
    if (!ec.apiKeys.includes(token)) {
      return send(res, 401, { status: 401, title: "Unauthorized", detail: `rejected credential ${token} raw-secret-body` });
    }
    if (method === "GET" && url.pathname === "/api/v1/consumers") {
      return send(res, 200, page(ec.consumers, url));
    }
    if (method === "POST" && url.pathname === "/api/v1/consumers") {
      if (ec.consumers.some((c) => c.name === body.name)) return send(res, 409, { status: 409, detail: "consumer exists" });
      const now = "2026-12-31T09:00:00Z";
      const consumer: FakeConsumer = { id: randomUUID(), name: body.name, status: "active", created_at: now, updated_at: now };
      ec.consumers.push(consumer);
      return send(res, 201, consumer);
    }
    const consumerMatch = /^\/api\/v1\/consumers\/([^/]+)$/.exec(url.pathname);
    if (method === "GET" && consumerMatch) {
      const found = ec.consumers.find((c) => c.id === decodeURIComponent(consumerMatch[1]!));
      return found ? send(res, 200, found) : send(res, 404, { status: 404, detail: "consumer not found" });
    }
    if (method === "GET" && url.pathname === "/api/v1/sources") {
      return send(res, 200, page(ec.sources, url));
    }
    const sourceMatch = /^\/api\/v1\/sources\/([^/]+)$/.exec(url.pathname);
    if (method === "GET" && sourceMatch) {
      const found = ec.sources.find((entry) => entry.source.id === decodeURIComponent(sourceMatch[1]!));
      return found ? send(res, 200, found) : send(res, 404, { status: 404, detail: "source not found" });
    }
    if (method === "GET" && url.pathname === "/api/v1/subscriptions") {
      const consumerId = url.searchParams.get("consumer_id");
      const sourceId = url.searchParams.get("source_id");
      const rows = ec.subscriptions
        .filter((row) => (!consumerId || row.consumer_id === consumerId) && (!sourceId || row.source_id === sourceId))
        .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id));
      return send(res, 200, page(rows, url));
    }
    const subscriptionMatch = /^\/api\/v1\/subscriptions\/([^/]+)$/.exec(url.pathname);
    if (subscriptionMatch) {
      const id = decodeURIComponent(subscriptionMatch[1]!);
      const index = ec.subscriptions.findIndex((row) => row.id === id);
      if (method === "GET") {
        return index === -1 ? send(res, 404, { status: 404, detail: "subscription not found" }) : send(res, 200, ec.subscriptions[index]);
      }
      if (method === "PATCH") {
        if (index === -1) return send(res, 404, { status: 404, detail: "subscription not found" });
        const row = ec.subscriptions[index]!;
        if (body && typeof body.enabled === "boolean") row.enabled = body.enabled;
        if (body && body.filter && typeof body.filter === "object") row.filter = body.filter;
        row.updated_at = "2026-12-31T13:00:00Z";
        return send(res, 200, row);
      }
      if (method === "DELETE") {
        if (index === -1) return send(res, 404, { status: 404, detail: "subscription not found" });
        ec.subscriptions.splice(index, 1);
        return send(res, 204);
      }
    }
    if (method === "GET" && url.pathname === "/api/v1/deliveries") {
      const subscriptionId = url.searchParams.get("subscription_id");
      const status = url.searchParams.get("status");
      const rows = ec.deliveries
        .filter((row) => (!subscriptionId || row.subscription_id === subscriptionId) && (!status || row.status === status))
        .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id));
      return send(res, 200, page(rows, url));
    }
    const eventMatch = /^\/api\/v1\/events\/([^/]+)$/.exec(url.pathname);
    if (method === "GET" && eventMatch) {
      const id = decodeURIComponent(eventMatch[1]!);
      ec.eventInFlight++;
      ec.eventMaxInFlight = Math.max(ec.eventMaxInFlight, ec.eventInFlight);
      try {
        if (ec.eventDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, ec.eventDelayMs));
        const found = ec.events.get(id);
        return found ? send(res, 200, found) : send(res, 404, { status: 404, detail: "event not found" });
      } finally {
        ec.eventInFlight--;
      }
    }
    return send(res, 404, { status: 404, detail: `unknown path ${url.pathname}` });
  });
  return { ec, server };
}

function createGitHub() {
  const gh = {
    hooks: new Map<string, any[]>(),
    requests: [] as { method: string; path: string; auth?: string }[],
    failures: new Map<string, number>(),
  };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const method = req.method ?? "GET";
    gh.requests.push({ method, path: url.pathname, auth: req.headers.authorization });
    const match = /^\/repos\/([^/]+\/[^/]+)\/hooks$/.exec(url.pathname);
    const send = (status: number, value?: unknown) => {
      if (value === undefined) { res.writeHead(status); res.end(); return; }
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(value));
    };
    if (req.headers.authorization !== `Bearer ${GH_KEY}`) return send(401, { message: "bad credentials" });
    if (method !== "GET" || !match) return send(404, { message: "not found" });
    const repository = decodeURIComponent(match[1]!);
    const failure = gh.failures.get(repository);
    if (failure) return send(failure, { message: "upstream secret raw body" });
    return send(200, gh.hooks.get(repository) ?? []);
  });
  return { gh, server };
}

test("Event Center routines: session authorization, safe reads, read-only checks and owned writes", async (t) => {
  const { ec, server: ecServer } = createEventCenter();
  const { gh, server: ghServer } = createGitHub();
  const ecUrl = await listen(ecServer);
  const ghUrl = await listen(ghServer);
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "ec-routines-")));
  const savedEnv = { url: process.env.EVENT_CENTER_URL, admin: process.env.EVENT_CENTER_ADMIN_KEY, ghUrl: process.env.EVENT_CENTER_GITHUB_API_URL, ghToken: process.env.EVENT_CENTER_GITHUB_TOKEN, ghSession: process.env.EVENT_CENTER_SESSION, ghConsumer: process.env.EVENT_CENTER_CONSUMER_ID };
  delete process.env.EVENT_CENTER_URL;
  delete process.env.EVENT_CENTER_ADMIN_KEY;
  delete process.env.EVENT_CENTER_GITHUB_TOKEN;
  delete process.env.EVENT_CENTER_SESSION;
  delete process.env.EVENT_CENTER_CONSUMER_ID;
  process.env.EVENT_CENTER_GITHUB_API_URL = ghUrl;
  let host: TestServer | undefined;
  let settings: any;
  try {
    host = await testServer({ plugins: [ROOT], leaveOut: ["ssh"] }, ctx);
    const boss = await owner(host, ctx);
    const ownerClient = await host.client(boss, ctx);
    const store = await thingsStore(host.host, ctx);
    const device = (await host.host.root(async (root) => (await root.get(OneThing, { kind: ThisDevice.name })).thing.value, ctx)) as string;
    let sessionSeq = 0;
    const makeSession = async (name: string): Promise<SessionId> => {
      const folder = path.join(dir, `s${++sessionSeq}`);
      mkdirSync(folder, { recursive: true });
      return (await store.makeWorkspace({
        kind: SessionWorkspace.name, workspace: store.pi, name,
        input: { shared: true, location: { kind: "folder", location: { machine: device as never, folder: ids.folder(folder) } } },
        by: { kind: "person", person: boss.person },
      }, ctx)) as unknown as SessionId;
    };
    const sessionA = await makeSession("Session A");
    const sessionB = await makeSession("Session B");
    const editorA = await person(host, { name: "Editor A", in: [sessionA], role: "editor" }, ctx);
    const readerA = await person(host, { name: "Reader A", in: [sessionA], role: "viewer" }, ctx);
    const outsider = await person(host, { name: "Outsider" }, ctx);
    const editorB = await person(host, { name: "Editor B", in: [sessionB], role: "editor" }, ctx);
    const readerClient = await host.client(readerA, ctx);
    const editorClient = await host.client(editorA, ctx);
    const outsiderClient = await host.client(outsider, ctx);
    const editorBClient = await host.client(editorB, ctx);

    const openRoutines = (client: typeof readerClient, session: string) => client.get(EventCenterRoutines, { session }, ctx);
    type RoutinesRemote = Awaited<ReturnType<typeof openRoutines>>;
    const field = async <T>(client: typeof readerClient, session: string, run: (remote: RoutinesRemote) => Promise<T>) => {
      const remote = await openRoutines(client, session);
      try { return await run(remote); } finally { remote.release(); }
    };
    const listOf = (client: typeof readerClient, session: string) => field(client, session, remote => remote.list({}, ctx));
    const directoryOf = (client: typeof readerClient, session: string) => field(client, session, remote => remote.directory({}, ctx));
    const provision = async (session: SessionId) => {
      const worker = await host!.client({ kind: "worker", session } as unknown as PiRoamPrincipal, ctx);
      const admin = await worker.get(EventCenterAdmin, {}, ctx);
      try { await admin.listSources({}, ctx); } finally { admin.release?.(); }
    };
    const consumerIdOf = (session: SessionId) => {
      const found = ec.consumers.find((c) => c.name === `pi-roam-${session}`);
      assert.ok(found, "session has a consumer");
      return found.id;
    };
    const addSubscription = (row: Partial<FakeSubscription> & { consumer_id: string; source_id: string }): FakeSubscription => {
      const sub: FakeSubscription = {
        id: row.id ?? `sub-${ec.subscriptions.length + 1}`,
        consumer_id: row.consumer_id,
        source_id: row.source_id,
        enabled: row.enabled ?? true,
        filter: row.filter ?? {},
        scope_mode: row.scope_mode ?? "current",
        created_at: row.created_at ?? "2026-12-31T08:00:00Z",
        updated_at: row.updated_at ?? row.created_at ?? "2026-12-31T08:00:00Z",
      };
      ec.subscriptions.push(sub);
      return sub;
    };
    const addDelivery = (delivery: Partial<FakeDelivery> & { id: string; subscription_id: string; consumer_id: string; event_id: string }, event: FakeEvent) => {
      ec.events.set(event.id, event);
      const row: FakeDelivery = {
        id: delivery.id,
        subscription_id: delivery.subscription_id,
        consumer_id: delivery.consumer_id,
        event_id: delivery.event_id,
        status: delivery.status ?? "acknowledged",
        attempt_count: delivery.attempt_count ?? 1,
        max_attempts: delivery.max_attempts ?? 5,
        next_attempt_at: delivery.created_at ?? event.received_at,
        lease_token: "lease-secret-token",
        lease_expires_at: null,
        acked_at: delivery.acked_at ?? null,
        last_error: delivery.last_error ?? null,
        created_at: delivery.created_at ?? event.received_at,
        updated_at: delivery.created_at ?? event.received_at,
      };
      ec.deliveries.push(row);
      return row;
    };

    await t.test("authorizes the session and reads missing configuration and unbound sessions without provisioning", async () => {
      await assert.rejects(async () => listOf(editorClient, randomUUID()));
      await assert.rejects(async () => listOf(outsiderClient, sessionA));
      await assert.rejects(async () => listOf(editorClient, sessionB));
      assert.deepEqual(await listOf(editorClient, sessionA), { configured: false, canEdit: true, stream: "unknown", items: [] });
      assert.deepEqual(await listOf(readerClient, sessionA), { configured: false, canEdit: false, stream: "unknown", items: [] });
      assert.deepEqual(await directoryOf(editorClient, sessionA), { configured: false, items: [] });
      await assert.rejects(async () => directoryOf(outsiderClient, sessionA));
      assert.equal(ec.requests.length, 0, "no Event Center call before configuration");

      settings = await ownerClient.get(EventCenterSettings, {}, ctx);
      await settings.save({ baseUrl: ecUrl }, ctx);
      await settings.setSecret({ slot: "token", value: EC_KEY }, ctx);
      await settings.setSecret({ slot: "github", value: GH_KEY }, ctx);
      assert.equal(ec.consumers.length, 0);

      const before = ec.requests.length;
      assert.deepEqual(await listOf(editorClient, sessionA), { configured: true, canEdit: true, stream: "unknown", items: [] });
      assert.deepEqual(await listOf(readerClient, sessionA), { configured: true, canEdit: false, stream: "unknown", items: [] });
      assert.deepEqual(await directoryOf(editorClient, sessionA), { configured: true, items: [] });
      assert.equal(ec.consumers.length, 0, "listing never provisions a consumer");
      assert.equal(ec.requests.slice(before).filter((r) => r.method !== "GET").length, 0, "read paths never write");
    });

    await t.test("lists only the session's own consumer with pagination, source details, delivery summary and safe failures", async () => {
      await provision(sessionA);
      await provision(sessionB);
      assert.equal(ec.consumers.length, 2);
      const consumerA = consumerIdOf(sessionA);
      const consumerB = consumerIdOf(sessionB);

      ec.sources = [
        { source: { id: "src-shared", name: "Shared repo", kind: "webhook", provider: "github", external_id: "acme/shared", status: "active", metadata: { secret: "metadata-secret", github_hook_id: 7 }, created_at: "2026-12-30T00:00:00Z", updated_at: "2026-12-30T00:00:00Z" }, webhook: { source_id: "src-shared", url: "https://events.test/hooks/wh_secret_shared", verification_type: "hmac_sha256" } },
        { source: { id: "src-watch", name: "Release watch", kind: "watcher", provider: "github", external_id: "acme/widget", status: "active", metadata: {}, created_at: "2026-12-30T00:00:00Z", updated_at: "2026-12-30T00:00:00Z" }, watcher: { source_id: "src-watch", interval_seconds: 900, config: { repository: "acme/widget", interval_seconds: 900, include_prereleases: false } } },
        { source: { id: "src-generic", name: "部署通知", kind: "webhook", provider: "generic", external_id: "", status: "paused", metadata: {}, created_at: "2026-12-30T00:00:00Z", updated_at: "2026-12-30T00:00:00Z" }, webhook: { source_id: "src-generic", url: "https://events.test/hooks/wh_secret_deploy", verification_type: "bearer" } },
        { source: { id: "src-unrelated", name: "Unrelated repo", kind: "webhook", provider: "github", external_id: "acme/unrelated", status: "active", metadata: {}, created_at: "2026-12-30T00:00:00Z", updated_at: "2026-12-30T00:00:00Z" }, webhook: { source_id: "src-unrelated", url: "https://events.test/hooks/wh_secret_unrelated", verification_type: "hmac_sha256" } },
      ];
      ec.subscriptions = [];
      ec.deliveries = [];
      ec.events.clear();
      const subShared = addSubscription({ id: "sub-shared", consumer_id: consumerA, source_id: "src-shared", enabled: true, filter: { types: ["github.issue.opened", "github.pull_request.*"], exclude_actors: ["dependabot[bot]"] }, scope_mode: "current", created_at: "2026-12-31T07:00:00Z" });
      const subWatch = addSubscription({ id: "sub-watch", consumer_id: consumerA, source_id: "src-watch", enabled: false, filter: { types: ["github.release.published"] }, scope_mode: "legacy_v1", created_at: "2026-12-31T06:00:00Z" });
      const subGeneric = addSubscription({ id: "sub-generic", consumer_id: consumerA, source_id: "src-generic", enabled: true, filter: {}, scope_mode: "current", created_at: "2026-12-31T05:00:00Z" });
      for (let i = 0; i < 49; i++) {
        addSubscription({ id: `sub-filler-${i}`, consumer_id: consumerA, source_id: "src-shared", enabled: true, filter: {}, scope_mode: "current", created_at: `2026-12-30T00:${String(i % 60).padStart(2, "0")}:00Z` });
      }
      const subB = addSubscription({ id: "sub-b", consumer_id: consumerB, source_id: "src-shared", enabled: false, filter: { types: ["github.release.published"] }, scope_mode: "current", created_at: "2026-12-31T04:00:00Z" });

      addDelivery({ id: "del-ack", subscription_id: subShared.id, consumer_id: consumerA, event_id: "evt-old", status: "acknowledged", attempt_count: 1, max_attempts: 5, acked_at: "2026-12-31T10:00:02Z", created_at: "2026-12-31T10:00:01Z" }, {
        id: "evt-old", source_id: "src-shared", external_id: "1", type: "github.issue.opened", subject: "issue", payload: { secret: "payload-secret" }, occurred_at: "2026-12-31T10:00:00Z", received_at: "2026-12-31T10:00:00Z", duplicate_count: 0, cloudevent: {},
      });
      addDelivery({ id: "del-dead", subscription_id: subShared.id, consumer_id: consumerA, event_id: "evt-new", status: "dead_letter", attempt_count: 5, max_attempts: 5, acked_at: null, last_error: "session_refused", created_at: "2026-12-31T11:00:01Z" }, {
        id: "evt-new", source_id: "src-shared", external_id: "2", type: "github.pull_request.closed", subject: "pr", payload: { secret: "payload-secret" }, occurred_at: "2026-12-31T11:00:00Z", received_at: "2026-12-31T11:00:00Z", duplicate_count: 0, cloudevent: {},
      });
      addDelivery({ id: "del-foreign-generic", subscription_id: subGeneric.id, consumer_id: consumerB, event_id: "evt-foreign-generic", status: "dead_letter", attempt_count: 5, max_attempts: 5, acked_at: null, last_error: "session_refused", created_at: "2026-12-31T12:30:01Z" }, {
        id: "evt-foreign-generic", source_id: "src-generic", external_id: "9", type: "deploy.failed", subject: "deploy", payload: { secret: "payload-secret" }, occurred_at: "2026-12-31T12:30:00Z", received_at: "2026-12-31T12:30:00Z", duplicate_count: 0, cloudevent: {},
      });

      const before = ec.requests.length;
      const snapshotEditor = await listOf(editorClient, sessionA);
      assert.equal(snapshotEditor.configured, true);
      assert.equal(snapshotEditor.canEdit, true);
      assert.equal(snapshotEditor.items.length, 52);
      assert.ok(snapshotEditor.items.every(item => item.consumerId === consumerA));
      assert.ok(!snapshotEditor.items.some(item => item.subscriptionId === subB.id));
      const since = ec.requests.slice(before);
      const subQueries = since.filter((r) => r.method === "GET" && r.path === "/api/v1/subscriptions");
      assert.ok(subQueries.length >= 2, "subscriptions are read across pages");
      assert.ok(subQueries.every((r) => new URLSearchParams(r.query).get("consumer_id") === consumerA));
      assert.ok(subQueries.some((r) => new URLSearchParams(r.query).get("cursor")), "a next page is requested by cursor");
      assert.equal(since.some((r) => r.path === "/api/v1/sources"), false, "the full source directory is never listed");
      const sourceRequests = since.filter((r) => r.path.startsWith("/api/v1/sources/"));
      assert.equal(sourceRequests.filter((r) => r.path === "/api/v1/sources/src-shared").length, 1, "a shared source is fetched once");
      assert.equal(sourceRequests.filter((r) => r.path === "/api/v1/sources/src-watch").length, 1);
      assert.equal(sourceRequests.filter((r) => r.path === "/api/v1/sources/src-generic").length, 1);
      assert.equal(sourceRequests.filter((r) => r.path === "/api/v1/sources/src-unrelated").length, 0, "unrelated sources are not fetched");
      assert.equal(since.some((r) => r.path === "/api/v1/events/evt-foreign-generic"), false, "foreign deliveries are not resolved");

      const shared = snapshotEditor.items.find(item => item.subscriptionId === subShared.id);
      assert.deepEqual(shared, {
        subscriptionId: "sub-shared", sourceId: "src-shared", consumerId: consumerA, name: "Shared repo", repository: "acme/shared",
        kind: "github", enabled: true, sourceStatus: "active", consumerStatus: "active",
        types: ["github.issue.opened", "github.pull_request.*"], conditions: [], rules: [], excludeActors: ["dependabot[bot]"], scopeMode: "current",
        lastReceivedAt: "2026-12-31T11:00:00Z", lastDeliveredAt: "2026-12-31T10:00:02Z", failed: true,
      });
      const watch = snapshotEditor.items.find(item => item.subscriptionId === subWatch.id);
      assert.deepEqual(watch, {
        subscriptionId: "sub-watch", sourceId: "src-watch", consumerId: consumerA, name: "Release watch", repository: "acme/widget",
        kind: "watcher", enabled: false, sourceStatus: "active", consumerStatus: "active",
        types: ["github.release.published"], conditions: [], rules: [], excludeActors: [], scopeMode: "legacy_v1", intervalSeconds: 900, failed: false,
      });
      const generic = snapshotEditor.items.find(item => item.subscriptionId === subGeneric.id);
      assert.ok(generic);
      assert.equal(generic.kind, "webhook");
      assert.equal(generic.sourceStatus, "paused");
      assert.equal(generic.repository, "");
      assert.deepEqual(generic.types, []);
      assert.equal(generic.failed, false, "a foreign dead_letter delivery does not mark the routine failed");
      assert.equal(generic.lastReceivedAt, undefined, "a foreign delivery is not aggregated into the routine");
      assert.equal(generic.lastDeliveredAt, undefined);

      const snapshotReader = await listOf(readerClient, sessionA);
      assert.equal(snapshotReader.canEdit, false);
      assert.deepEqual(snapshotReader.items, snapshotEditor.items);
      const snapshotB = await listOf(editorBClient, sessionB);
      assert.equal(snapshotB.items.length, 1);
      assert.equal(snapshotB.items[0].subscriptionId, subB.id);

      const serialized = JSON.stringify(snapshotEditor);
      for (const leak of [EC_KEY, GH_KEY, "wh_secret_shared", "wh_secret_deploy", "metadata-secret", "lease-secret-token", "payload-secret"]) {
        assert.equal(serialized.includes(leak), false, "snapshot never leaks " + leak);
      }

      // API failures stay distinct from missing configuration and never expose upstream bodies or credentials.
      ec.fail.set("GET /api/v1/subscriptions", { status: 503, body: { detail: `upstream raw secret ${EC_KEY}` } });
      try {
        await assert.rejects(async () => listOf(editorClient, sessionA), (error: any) => {
          assert.match(String(error?.message), /HTTP 503/);
          assert.equal(String(error?.message).includes(EC_KEY), false);
          assert.equal(String(error?.message).includes("upstream raw"), false);
          return true;
        });
      } finally {
        ec.fail.delete("GET /api/v1/subscriptions");
      }
      ec.fail.set("GET /api/v1/sources/src-shared", { status: 502, body: { detail: "source backend raw error" } });
      try {
        await assert.rejects(async () => listOf(editorClient, sessionA), /HTTP 502/);
      } finally {
        ec.fail.delete("GET /api/v1/sources/src-shared");
      }
    });

    await t.test("streams the active runner's live state and discards stale observations on configuration changes", async () => {
      const consumerA = consumerIdOf(sessionA);
      // A Viewer (reader) holds the live stream member; updates arrive without polling list or refreshing by hand.
      const remote = await openRoutines(readerClient, sessionA);
      const watch = await remote.stream.watch(ctx);
      const seen: string[] = [watch.value];
      let cursor = 0;
      watch.start(async (call) => {
        if (call.kind === "value") seen.push(call.value);
      });
      const expect = (state: string, what: string, timeoutMs = 15000) => waitFor(() => {
        for (let index = cursor; index < seen.length; index++) {
          if (seen[index] === state) {
            cursor = index + 1;
            return true;
          }
        }
        return undefined;
      }, what, timeoutMs, 10);
      try {
        await expect("connected", "live stream connected");
        assert.ok(ec.streamRequests.some((r) => r.consumerId === consumerA && r.accepted), "the runner streams for the session's consumer");

        // EOF on the stream pushes reconnecting, then connected again after the runner reconnects.
        for (const [response, consumerId] of ec.streams) {
          if (consumerId === consumerA) response.end();
        }
        await expect("reconnecting", "live stream reconnecting after EOF", 5000);
        await expect("connected", "live stream connected after reconnect");

        // Rotate to a credential that works for management reads but not for the deliveries stream (403): the old
        // connected observation must be discarded, and the new runner pushes disconnected.
        ec.apiKeys.push("ec_rotated_management_key");
        try {
          await settings.setSecret({ slot: "token", value: "ec_rotated_management_key" }, ctx);
          await expect("disconnected", "live stream disconnected with rotated credential");
          const rotated = ec.streamRequests.filter((r) => r.authorization === "Bearer ec_rotated_management_key");
          assert.ok(rotated.length > 0, "the active runner uses the rotated credential");
          assert.equal(rotated.every((r) => !r.accepted), true);
        } finally {
          await settings.setSecret({ slot: "token", value: EC_KEY }, ctx);
        }
        await expect("connected", "live stream connected after restoring credential");
        const snapshot = await listOf(readerClient, sessionA);
        assert.equal(snapshot.stream, "connected", "the list snapshot agrees with the live stream state");
      } finally {
        await watch.stop();
        remote.release?.();
      }
    });

    const seedDetailFixtures = () => {
      const consumerA = consumerIdOf(sessionA);
      const consumerB = consumerIdOf(sessionB);
      ec.sources = [
        { source: { id: "src-gh", name: "pi-x-ide", kind: "webhook", provider: "github", external_id: "acme/pi-x-ide", status: "active", metadata: { github_hook_id: 9001, secret: "metadata-secret" }, created_at: "2026-12-30T00:00:00Z", updated_at: "2026-12-30T00:00:00Z" }, webhook: { source_id: "src-gh", url: "https://events.test/hooks/wh_secret_gh", verification_type: "hmac_sha256" } },
        { source: { id: "src-watch", name: "Release watch", kind: "watcher", provider: "github", external_id: "acme/widget", status: "active", metadata: {}, created_at: "2026-12-30T00:00:00Z", updated_at: "2026-12-30T00:00:00Z" }, watcher: { source_id: "src-watch", interval_seconds: 900, config: { repository: "acme/widget", interval_seconds: 900, include_prereleases: false } } },
        { source: { id: "src-generic", name: "部署通知", kind: "webhook", provider: "generic", external_id: "", status: "paused", metadata: {}, created_at: "2026-12-30T00:00:00Z", updated_at: "2026-12-30T00:00:00Z" }, webhook: { source_id: "src-generic", url: "https://events.test/hooks/wh_secret_deploy", verification_type: "bearer" } },
        { source: { id: "src-nourl", name: "No webhook URL", kind: "webhook", provider: "github", external_id: "acme/nourl", status: "active", metadata: {}, created_at: "2026-12-30T00:00:00Z", updated_at: "2026-12-30T00:00:00Z" } },
        { source: { id: "src-badrepo", name: "Unsafe repository", kind: "webhook", provider: "github", external_id: "acme/repo?per_page=1#hooks", status: "active", metadata: {}, created_at: "2026-12-30T00:00:00Z", updated_at: "2026-12-30T00:00:00Z" }, webhook: { source_id: "src-badrepo", url: "https://events.test/hooks/wh_secret_badrepo", verification_type: "hmac_sha256" } },
        { source: { id: "src-badpath", name: "Path repository", kind: "webhook", provider: "github", external_id: "acme/repo/extra", status: "active", metadata: {}, created_at: "2026-12-30T00:00:00Z", updated_at: "2026-12-30T00:00:00Z" }, webhook: { source_id: "src-badpath", url: "https://events.test/hooks/wh_secret_badpath", verification_type: "hmac_sha256" } },
      ];
      ec.subscriptions = [];
      ec.deliveries = [];
      ec.events.clear();
      addSubscription({ id: "sub-detail", consumer_id: consumerA, source_id: "src-gh", enabled: true, filter: { types: ["github.issue.opened", "github.pull_request.*"], exclude_actors: ["bot"] }, scope_mode: "current", created_at: "2026-12-31T07:00:00Z" });
      addSubscription({ id: "sub-watch", consumer_id: consumerA, source_id: "src-watch", enabled: false, filter: { types: ["github.release.published"] }, scope_mode: "current", created_at: "2026-12-31T06:00:00Z" });
      addSubscription({ id: "sub-generic", consumer_id: consumerA, source_id: "src-generic", enabled: true, filter: {}, scope_mode: "current", created_at: "2026-12-31T05:00:00Z" });
      addSubscription({ id: "sub-nourl", consumer_id: consumerA, source_id: "src-nourl", enabled: true, filter: {}, scope_mode: "current", created_at: "2026-12-31T04:00:00Z" });
      addSubscription({ id: "sub-badrepo", consumer_id: consumerA, source_id: "src-badrepo", enabled: true, filter: {}, scope_mode: "current", created_at: "2026-12-31T04:40:00Z" });
      addSubscription({ id: "sub-badpath", consumer_id: consumerA, source_id: "src-badpath", enabled: true, filter: {}, scope_mode: "current", created_at: "2026-12-31T04:35:00Z" });
      addSubscription({ id: "sub-foreign", consumer_id: consumerB, source_id: "src-gh", enabled: true, filter: {}, scope_mode: "current", created_at: "2026-12-31T03:00:00Z" });
      addDelivery({ id: "del-ack", subscription_id: "sub-detail", consumer_id: consumerA, event_id: "evt-ack", status: "acknowledged", attempt_count: 1, max_attempts: 5, acked_at: "2026-12-31T10:00:02Z", last_error: null, created_at: "2026-12-31T10:00:01Z" }, {
        id: "evt-ack", source_id: "src-gh", external_id: "1", type: "github.issue.opened", subject: "issue", payload: { secret: "payload-secret" }, occurred_at: "2026-12-31T10:00:00Z", received_at: "2026-12-31T10:00:00Z", duplicate_count: 0, cloudevent: {},
      });
      addDelivery({ id: "del-retry", subscription_id: "sub-detail", consumer_id: consumerA, event_id: "evt-retry", status: "retry", attempt_count: 2, max_attempts: 5, acked_at: null, last_error: "ec_secret_raw", created_at: "2026-12-31T11:00:01Z" }, {
        id: "evt-retry", source_id: "src-gh", external_id: "2", type: "github.pull_request.opened", subject: "pr", payload: { secret: "payload-secret" }, occurred_at: "2026-12-31T11:00:00Z", received_at: "2026-12-31T11:00:00Z", duplicate_count: 0, cloudevent: {},
      });
      addDelivery({ id: "del-dead", subscription_id: "sub-detail", consumer_id: consumerA, event_id: "evt-dead", status: "dead_letter", attempt_count: 5, max_attempts: 5, acked_at: null, last_error: "session_refused", created_at: "2026-12-31T12:00:01Z" }, {
        id: "evt-dead", source_id: "src-gh", external_id: "3", type: "github.pull_request.closed", subject: "pr", payload: { secret: "payload-secret" }, occurred_at: "2026-12-31T12:00:00Z", received_at: "2026-12-31T12:00:00Z", duplicate_count: 0, cloudevent: {},
      });
      return { consumerA, consumerB };
    };

    await t.test("directory lists only readable sessions with subscriptions, without provisioning or writes", async () => {
      await provision(sessionA);
      await provision(sessionB);
      const { consumerA, consumerB } = seedDetailFixtures();
      const sessionC = await makeSession("Session C");
      await provision(sessionC);
      const consumerC = consumerIdOf(sessionC);
      const both = await person(host!, { name: "Reader Both", in: [sessionA, sessionB, sessionC], role: "viewer" }, ctx);
      const bothClient = await host!.client(both, ctx);
      const consumers = ec.consumers.length;
      // A has six subscriptions (five enabled), B has one, C has none.
      const before = ec.requests.length;
      const bothDirectory = await directoryOf(bothClient, sessionA);
      assert.deepEqual(bothDirectory, {
        configured: true,
        items: [
          { session: sessionA, total: 6, enabled: 5, paused: 1 },
          { session: sessionB, total: 1, enabled: 1, paused: 0 },
        ].sort((a, b) => a.session.localeCompare(b.session)),
      });
      const requests = ec.requests.slice(before);
      assert.ok(requests.every((r) => r.method === "GET"), "directory only reads");
      assert.equal(requests.filter((r) => r.path === "/api/v1/subscriptions").length, 3, "one list query per readable mapped session, including the empty one");
      const queried = requests.filter((r) => r.path === "/api/v1/subscriptions").map((r) => new URLSearchParams(r.query).get("consumer_id"));
      assert.deepEqual([...queried].sort(), [consumerA, consumerB, consumerC].sort());
      assert.equal(ec.consumers.length, consumers, "directory never creates a consumer");
      const serialized = JSON.stringify(bothDirectory);
      for (const value of [EC_KEY, GH_KEY, consumerA, consumerB, consumerC, "wh_secret_gh"]) {
        assert.equal(serialized.includes(value), false, "directory exposes no consumer or credential: " + value);
      }

      // A reader of A alone sees A, and B's subscriptions are not queried for them.
      const beforeSingle = ec.requests.length;
      assert.deepEqual(await directoryOf(editorClient, sessionA), {
        configured: true,
        items: [{ session: sessionA, total: 6, enabled: 5, paused: 1 }],
      });
      const singleQueries = ec.requests.slice(beforeSingle).filter((r) => r.path === "/api/v1/subscriptions");
      assert.equal(singleQueries.length, 1);
      assert.equal(new URLSearchParams(singleQueries[0]!.query).get("consumer_id"), consumerA);

      // Failed upstream reads stay safe and do not turn into empty counts or writes.
      ec.fail.set("GET /api/v1/subscriptions", { status: 503, body: { detail: `directory raw ${EC_KEY}` } });
      try {
        await assert.rejects(async () => directoryOf(bothClient, sessionA), (error: any) => {
          assert.match(String(error?.message), /HTTP 503/);
          assert.equal(String(error?.message).includes(EC_KEY), false);
          assert.equal(String(error?.message).includes("directory raw"), false);
          return true;
        });
      } finally {
        ec.fail.delete("GET /api/v1/subscriptions");
      }
    });

    await t.test("detail returns the owned routine and safe recent deliveries, refusing missing or foreign ids", async () => {
      const { consumerA, consumerB } = seedDetailFixtures();
      const before = ec.requests.length;
      const detail = await field(readerClient, sessionA, (remote) => remote.detail({ subscriptionId: "sub-detail" }, ctx));
      assert.equal(detail.routine.subscriptionId, "sub-detail");
      assert.equal(detail.routine.name, "pi-x-ide");
      assert.equal(detail.routine.repository, "acme/pi-x-ide");
      assert.equal(detail.routine.lastReceivedAt, "2026-12-31T12:00:00Z");
      assert.equal(detail.routine.lastDeliveredAt, "2026-12-31T10:00:02Z");
      assert.equal(detail.routine.failed, true);
      assert.deepEqual(detail.deliveries, [
        { id: "del-dead", type: "github.pull_request.closed", status: "dead_letter", receivedAt: "2026-12-31T12:00:00Z", attempts: 5, maxAttempts: 5, error: "session_refused" },
        { id: "del-retry", type: "github.pull_request.opened", status: "retry", receivedAt: "2026-12-31T11:00:00Z", attempts: 2, maxAttempts: 5 },
        { id: "del-ack", type: "github.issue.opened", status: "acknowledged", receivedAt: "2026-12-31T10:00:00Z", deliveredAt: "2026-12-31T10:00:02Z", attempts: 1, maxAttempts: 5 },
      ]);
      const serialized = JSON.stringify(detail);
      for (const leak of [EC_KEY, GH_KEY, "wh_secret_gh", "metadata-secret", "lease-secret-token", "payload-secret", "ec_secret_raw", "C:\\secret"]) {
        assert.equal(serialized.includes(leak), false, "detail never leaks " + leak);
      }
      const since = ec.requests.slice(before);
      assert.ok(since.every((r) => r.method === "GET"), "detail only reads");

      // Missing and foreign IDs are refused alike.
      await assert.rejects(async () => field(editorClient, sessionA, (remote) => remote.detail({ subscriptionId: randomUUID() }, ctx)));
      await assert.rejects(async () => field(editorClient, sessionA, (remote) => remote.detail({ subscriptionId: "sub-foreign" }, ctx)));
      // Ownership is rechecked on every call: a subscription moved to another consumer is refused.
      const moved = ec.subscriptions.find((row) => row.id === "sub-detail")!;
      moved.consumer_id = consumerB;
      try {
        await assert.rejects(async () => field(editorClient, sessionA, (remote) => remote.detail({ subscriptionId: "sub-detail" }, ctx)));
      } finally {
        moved.consumer_id = consumerA;
      }
      // A failed lookup is safe, mutates nothing, and never exposes the upstream body.
      const snapshotBeforeFailure = JSON.stringify({ subscriptions: ec.subscriptions, sources: ec.sources });
      ec.fail.set("GET /api/v1/deliveries", { status: 502, body: { detail: `deliveries raw secret ${EC_KEY}` } });
      const mark = ec.requests.length;
      try {
        await assert.rejects(async () => field(editorClient, sessionA, (remote) => remote.detail({ subscriptionId: "sub-detail" }, ctx)), (error: any) => {
          assert.match(String(error?.message), /HTTP 502/);
          assert.equal(String(error?.message).includes(EC_KEY), false);
          assert.equal(String(error?.message).includes("raw secret"), false);
          return true;
        });
      } finally {
        ec.fail.delete("GET /api/v1/deliveries");
      }
      assert.equal(JSON.stringify({ subscriptions: ec.subscriptions, sources: ec.sources }), snapshotBeforeFailure);
      assert.ok(ec.requests.slice(mark).every((r) => r.method === "GET"), "a failed detail mutates nothing");
    });

    await t.test("single-type event rules are exposed with sanitized conditions, fail closed when malformed, and never expose unknown filter fields", async () => {
      const { consumerA } = seedDetailFixtures();
      const rules = [
        { type: "github.issue.opened" },
        { type: "github.pull_request.*" },
        { type: "github.workflow_run.completed", conditions: [{ field: "conclusion", operator: "in", values: ["failure", "startup_failure", "timed_out"] }] },
        { type: "github.pull_request.opened" },
      ];
      addSubscription({
        id: "sub-rules", consumer_id: consumerA, source_id: "src-gh", enabled: true,
        filter: { rules, exclude_actors: ["blocked"], secret: "filter-secret" },
        scope_mode: "current", created_at: "2026-12-31T13:00:00Z",
      });
      addSubscription({
        id: "sub-conditions", consumer_id: consumerA, source_id: "src-gh", enabled: true,
        filter: { types: ["github.workflow_run.completed"], conditions: [{ field: "conclusion", operator: "in", values: ["failure", 1, true] }] },
        scope_mode: "current", created_at: "2026-12-31T13:01:00Z",
      });
      addSubscription({
        id: "sub-dirty", consumer_id: consumerA, source_id: "src-gh", enabled: true,
        filter: {
          rules: [
            {
              type: "github.issue.opened",
              conditions: [
                { field: "conclusion", operator: "in", values: ["failure", "1", 1, true, null, { nested: "condition-secret" }], token: "condition-secret" },
                { field: "bad field", operator: "in", values: ["ok"] },
                { field: "conclusion", operator: "neq", values: ["failure"] },
                { field: "conclusion", operator: "in", values: [] },
              ],
              secret: "rule-secret",
            },
            { type: "x".repeat(300), secret: "long-rule-secret" },
            { types: ["old.multi.event"], secret: "old-multi-secret" },
            { type: 7, conditions: "not-an-array" },
            "garbage",
          ],
          secret: "filter-secret",
        },
        scope_mode: "current", created_at: "2026-12-31T13:02:00Z",
      });
      addSubscription({
        id: "sub-empty-rules", consumer_id: consumerA, source_id: "src-gh", enabled: true,
        filter: { rules: [], exclude_actors: ["blocked"] },
        scope_mode: "current", created_at: "2026-12-31T13:03:00Z",
      });
      addSubscription({
        id: "sub-bad-rules", consumer_id: consumerA, source_id: "src-gh", enabled: true,
        filter: { rules: { type: "github.issue.opened" }, secret: "filter-secret" },
        scope_mode: "current", created_at: "2026-12-31T13:04:00Z",
      });

      const listed = await listOf(readerClient, sessionA);
      const item = listed.items.find((entry) => entry.subscriptionId === "sub-rules");
      assert.deepEqual(item, {
        subscriptionId: "sub-rules", sourceId: "src-gh", consumerId: consumerA, name: "pi-x-ide", repository: "acme/pi-x-ide",
        kind: "github", enabled: true, sourceStatus: "active", consumerStatus: "active",
        types: [], conditions: [], rules: [
          { type: "github.issue.opened", conditions: [] },
          { type: "github.pull_request.*", conditions: [] },
          { type: "github.workflow_run.completed", conditions: [{ field: "conclusion", operator: "in", values: ["failure", "startup_failure", "timed_out"] }] },
          { type: "github.pull_request.opened", conditions: [] },
        ],
        excludeActors: ["blocked"], scopeMode: "current", failed: false,
      });
      const detail = await field(readerClient, sessionA, (remote) => remote.detail({ subscriptionId: "sub-rules" }, ctx));
      assert.deepEqual(detail.routine, item);

      const conditioned = await field(readerClient, sessionA, (remote) => remote.detail({ subscriptionId: "sub-conditions" }, ctx));
      assert.deepEqual(conditioned.routine.conditions, [{ field: "conclusion", operator: "in", values: ["failure", 1, true] }]);
      assert.deepEqual(conditioned.routine.rules, []);

      const dirty = await field(readerClient, sessionA, (remote) => remote.detail({ subscriptionId: "sub-dirty" }, ctx));
      assert.deepEqual(dirty.routine.rules, [
        { type: "github.issue.opened", conditions: [{ field: "conclusion", operator: "in", values: ["failure", "1", 1, true] }] },
        { type: "", conditions: [] },
        { type: "", conditions: [] },
        { type: "", conditions: [] },
        { type: "", conditions: [] },
      ]);
      const emptyRules = await field(readerClient, sessionA, (remote) => remote.detail({ subscriptionId: "sub-empty-rules" }, ctx));
      assert.deepEqual(emptyRules.routine.rules, [{ type: "", conditions: [] }]);
      const badRules = await field(readerClient, sessionA, (remote) => remote.detail({ subscriptionId: "sub-bad-rules" }, ctx));
      assert.deepEqual(badRules.routine.rules, [{ type: "", conditions: [] }]);
      const serialized = JSON.stringify({ listed, detail, conditioned, dirty, emptyRules, badRules });
      for (const leak of ["filter-secret", "rule-secret", "long-rule-secret", "old-multi-secret", "condition-secret", "x".repeat(280), "old.multi.event"]) {
        assert.equal(serialized.includes(leak), false, "routine never leaks " + leak);
      }
    });

    await t.test("detail reads recent events with bounded concurrency and ignores deliveries outside the subscription and consumer", async () => {
      const { consumerA, consumerB } = seedDetailFixtures();
      for (let index = 0; index < 9; index++) {
        const stamp = `2026-12-31T09:0${index}:00Z`;
        addDelivery({ id: `del-extra-${index}`, subscription_id: "sub-detail", consumer_id: consumerA, event_id: `evt-extra-${index}`, status: "acknowledged", attempt_count: 1, max_attempts: 5, acked_at: stamp, created_at: stamp }, {
          id: `evt-extra-${index}`, source_id: "src-gh", external_id: String(10 + index), type: "github.issue.opened", payload: { secret: "payload-secret" }, occurred_at: stamp, received_at: stamp, duplicate_count: 0, cloudevent: {},
        });
      }
      addDelivery({ id: "del-foreign-detail", subscription_id: "sub-detail", consumer_id: consumerB, event_id: "evt-foreign-detail", status: "dead_letter", attempt_count: 5, max_attempts: 5, acked_at: null, last_error: "session_refused", created_at: "2026-12-31T12:30:01Z" }, {
        id: "evt-foreign-detail", source_id: "src-gh", external_id: "99", type: "github.issue.closed", payload: { secret: "payload-secret" }, occurred_at: "2026-12-31T12:30:00Z", received_at: "2026-12-31T12:30:00Z", duplicate_count: 0, cloudevent: {},
      });
      ec.eventDelayMs = 18;
      ec.eventInFlight = 0;
      ec.eventMaxInFlight = 0;
      const mark = ec.requests.length;
      try {
        const detail = await field(readerClient, sessionA, (remote) => remote.detail({ subscriptionId: "sub-detail" }, ctx));
        assert.equal(detail.deliveries.length, 12);
        assert.equal(detail.deliveries.some((delivery: any) => delivery.id === "del-foreign-detail"), false);
        assert.equal(ec.requests.slice(mark).some((r) => r.path === "/api/v1/events/evt-foreign-detail"), false, "a foreign delivery's event is never read");
        assert.ok(ec.eventMaxInFlight >= 2, "delivery events are read concurrently");
        assert.ok(ec.eventMaxInFlight <= 4, "delivery event concurrency stays bounded");
      } finally {
        ec.eventDelayMs = 0;
        ec.eventInFlight = 0;
        ec.eventMaxInFlight = 0;
      }
    });

    await t.test("check verifies GitHub registration read-only and reports unknown without evidence", async () => {
      const { consumerA, consumerB } = seedDetailFixtures();
      const hookUrl = "https://events.test/hooks/wh_secret_gh";
      gh.requests.length = 0;
      gh.failures.clear();
      const check = (subscriptionId: string) => field(readerClient, sessionA, (remote) => remote.check({ subscriptionId }, ctx));
      const ecMark = ec.requests.length;

      gh.hooks.set("acme/pi-x-ide", [{ id: 9001, active: true, events: ["issues", "pull_request", "release", "ping"], config: { url: hookUrl } }]);
      const verified = await check("sub-detail");
      assert.deepEqual(verified, { status: "verified", events: ["issues", "pull_request", "release", "ping"] });
      assert.ok(gh.requests.length > 0 && gh.requests.every((r) => r.method === "GET" && r.auth === `Bearer ${GH_KEY}`));
      assert.ok(gh.requests.some((r) => r.path === "/repos/acme/pi-x-ide/hooks"));

      gh.hooks.set("acme/pi-x-ide", [{ id: 9001, active: false, events: ["issues"], config: { url: hookUrl } }]);
      assert.deepEqual(await check("sub-detail"), { status: "inactive", events: ["issues"] });

      gh.hooks.set("acme/pi-x-ide", [{ id: 9002, active: true, events: ["issues"], config: { url: "https://events.test/hooks/other" } }]);
      assert.deepEqual(await check("sub-detail"), { status: "missing", events: [] });

      gh.hooks.set("acme/pi-x-ide", []);
      assert.deepEqual(await check("sub-detail"), { status: "missing", events: [] });

      // A failed GitHub lookup (token route fails and no gh CLI is reachable) is unknown, never missing or verified.
      gh.failures.set("acme/pi-x-ide", 500);
      const savedPath = process.env.PATH;
      process.env.PATH = "";
      try {
        assert.deepEqual(await check("sub-detail"), { status: "unknown", events: [] });
      } finally {
        process.env.PATH = savedPath;
        gh.failures.delete("acme/pi-x-ide");
      }

      // Non-GitHub-webhook routines cannot be verified by a GitHub hook lookup and stay unknown without one.
      gh.hooks.set("acme/pi-x-ide", [{ id: 9001, active: true, events: ["issues"], config: { url: hookUrl } }]);
      const ghCount = gh.requests.length;
      assert.deepEqual(await check("sub-watch"), { status: "unknown", events: [] });
      assert.deepEqual(await check("sub-generic"), { status: "unknown", events: [] });
      assert.deepEqual(await check("sub-nourl"), { status: "unknown", events: [] });
      // A repository with path/query fragments is not a GitHub owner/repo and is never looked up.
      const badList = await listOf(editorClient, sessionA);
      assert.equal(badList.items.find(item => item.subscriptionId === "sub-badrepo")?.repository, "");
      assert.equal(badList.items.find(item => item.subscriptionId === "sub-badpath")?.repository, "");
      const badPath = process.env.PATH;
      process.env.PATH = "";
      try {
        assert.deepEqual(await check("sub-badrepo"), { status: "unknown", events: [] });
        assert.deepEqual(await check("sub-badpath"), { status: "unknown", events: [] });
      } finally {
        process.env.PATH = badPath;
      }
      assert.equal(gh.requests.length, ghCount, "non-webhook, URL-less or unsafe-repository sources trigger no GitHub lookup");

      await assert.rejects(async () => check(randomUUID()));
      await assert.rejects(async () => check("sub-foreign"));
      const moved = ec.subscriptions.find((row) => row.id === "sub-detail")!;
      moved.consumer_id = consumerB;
      const afterForeign = gh.requests.length;
      try {
        await assert.rejects(async () => check("sub-detail"));
        assert.equal(gh.requests.length, afterForeign, "a foreign ID is refused before any GitHub lookup");
      } finally {
        moved.consumer_id = consumerA;
      }
      assert.ok(ec.requests.slice(ecMark).every((r) => r.method === "GET"), "checks only read");
      assert.ok(gh.requests.every((r) => r.method === "GET"), "GitHub inspection is read-only");
      const serialized = JSON.stringify({ verified, inactive: "inactive", missing: "missing", unknown: "unknown" });
      assert.equal(serialized.includes("wh_secret_gh"), false);
      assert.equal(JSON.stringify(ec.subscriptions.find((row) => row.id === "sub-detail")!.consumer_id), JSON.stringify(consumerA));
    });

    await t.test("writes require editor ticks and recheck ownership, patching only enabled or deleting the owned subscription", async () => {
      const { consumerA, consumerB } = seedDetailFixtures();
      const before = ec.requests.length;
      const writesSince = (mark: number) => ec.requests.slice(mark).filter((r) => r.method !== "GET");

      // A viewer can read the list/detail but cannot write.
      await assert.rejects(async () => field(readerClient, sessionA, (remote) => remote.setEnabled({ subscriptionId: "sub-detail", enabled: false }, ctx)), /editor access/);
      await assert.rejects(async () => field(readerClient, sessionA, (remote) => remote.remove({ subscriptionId: "sub-detail" }, ctx)), /editor access/);
      assert.equal(ec.subscriptions.find((row) => row.id === "sub-detail")!.enabled, true);
      assert.equal(writesSince(before).length, 0, "reader writes cause no Event Center calls");

      let mark = ec.requests.length;
      await field(editorClient, sessionA, (remote) => remote.setEnabled({ subscriptionId: "sub-detail", enabled: false }, ctx));
      assert.equal(ec.subscriptions.find((row) => row.id === "sub-detail")!.enabled, false);
      let writes = writesSince(mark);
      assert.equal(writes.length, 1);
      assert.equal(writes[0]!.method, "PATCH");
      assert.equal(writes[0]!.path, "/api/v1/subscriptions/sub-detail");
      assert.deepEqual(writes[0]!.body, { enabled: false });
      const afterDisable = await field(editorClient, sessionA, (remote) => remote.detail({ subscriptionId: "sub-detail" }, ctx));
      assert.equal(afterDisable.routine.enabled, false);

      mark = ec.requests.length;
      await field(editorClient, sessionA, (remote) => remote.setEnabled({ subscriptionId: "sub-detail", enabled: true }, ctx));
      assert.equal(ec.subscriptions.find((row) => row.id === "sub-detail")!.enabled, true);
      writes = writesSince(mark);
      assert.equal(writes.length, 1);
      assert.equal(writes[0]!.method, "PATCH");
      assert.deepEqual(writes[0]!.body, { enabled: true });

      mark = ec.requests.length;
      await field(editorClient, sessionA, (remote) => remote.remove({ subscriptionId: "sub-watch" }, ctx));
      assert.equal(ec.subscriptions.some((row) => row.id === "sub-watch"), false);
      assert.equal(ec.subscriptions.some((row) => row.id === "sub-detail"), true);
      writes = writesSince(mark);
      assert.equal(writes.length, 1);
      assert.equal(writes[0]!.method, "DELETE");
      assert.equal(writes[0]!.path, "/api/v1/subscriptions/sub-watch");

      // Missing and foreign IDs are refused without a write.
      mark = ec.requests.length;
      await assert.rejects(async () => field(editorClient, sessionA, (remote) => remote.setEnabled({ subscriptionId: randomUUID(), enabled: false }, ctx)));
      await assert.rejects(async () => field(editorClient, sessionA, (remote) => remote.remove({ subscriptionId: randomUUID() }, ctx)));
      await assert.rejects(async () => field(editorClient, sessionA, (remote) => remote.setEnabled({ subscriptionId: "sub-foreign", enabled: false }, ctx)));
      await assert.rejects(async () => field(editorClient, sessionA, (remote) => remote.remove({ subscriptionId: "sub-foreign" }, ctx)));
      assert.equal(writesSince(mark).length, 0);
      const foreign = ec.subscriptions.find((row) => row.id === "sub-foreign");
      assert.ok(foreign);
      assert.equal(foreign.enabled, true);
      assert.equal(foreign.consumer_id, consumerB);

      // Ownership is rechecked on every call: after the subscription moves to another consumer, writes are refused.
      const moved = ec.subscriptions.find((row) => row.id === "sub-detail")!;
      moved.consumer_id = consumerB;
      mark = ec.requests.length;
      try {
        await assert.rejects(async () => field(editorClient, sessionA, (remote) => remote.setEnabled({ subscriptionId: "sub-detail", enabled: false }, ctx)));
        await assert.rejects(async () => field(editorClient, sessionA, (remote) => remote.remove({ subscriptionId: "sub-detail" }, ctx)));
      } finally {
        moved.consumer_id = consumerA;
      }
      assert.equal(writesSince(mark).length, 0);
      assert.equal(moved.enabled, true);

      // No source is paused or deleted, and every write body carries only enabled.
      assert.equal(ec.requests.some((r) => r.path.startsWith("/api/v1/sources") && r.method !== "GET"), false);
      assert.equal(ec.requests.some((r) => /\/keys(\/|$)/.test(r.path)), false);
      for (const request of ec.requests.filter((r) => r.method === "PATCH")) {
        assert.deepEqual(Object.keys(request.body), ["enabled"]);
      }
    });

  } finally {
    settings?.release?.();
    await host?.close(ctx).catch(() => {});
    for (const response of ec.streams.keys()) response.end();
    await Promise.all([ecServer, ghServer].map(server => new Promise<void>(resolve => server.close(() => resolve()))));
    for (const [key, value] of Object.entries({
      EVENT_CENTER_URL: savedEnv.url, EVENT_CENTER_ADMIN_KEY: savedEnv.admin,
      EVENT_CENTER_GITHUB_API_URL: savedEnv.ghUrl, EVENT_CENTER_GITHUB_TOKEN: savedEnv.ghToken,
      EVENT_CENTER_SESSION: savedEnv.ghSession, EVENT_CENTER_CONSUMER_ID: savedEnv.ghConsumer,
    })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
