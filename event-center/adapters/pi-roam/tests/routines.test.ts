// Session-scoped Routines remote against the real Pi Roam host: authorization through the session's agent thing,
// one-time link pairing into the session's own Vault reference, Receiver-only reads/writes with the per-session token,
// live transport state, revocation and rebinding. A local receiver-only Event Center HTTP stand-in replaces the
// upstream; no management API, real service, database or real credential is touched.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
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

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const file = path.join(dir, name);
    return statSync(file).isDirectory() ? files(file) : [file];
  });
}

type FakeSource = { source: Record<string, unknown> };
type FakeSubscription = { id: string; consumer_id: string; source_id: string; title?: string; enabled: boolean; filter: any; scope_mode: string; created_at: string; updated_at: string; instructions?: unknown; instructions_revision?: unknown; instructions_updated_at?: unknown; instructions_updated_by?: unknown };
type FakeDelivery = { id: string; subscription_id: string; consumer_id: string; event_id: string; status: string; attempt_count: number; max_attempts: number; next_attempt_at: string; lease_token?: string; lease_expires_at?: string | null; acked_at?: string | null; last_error?: string | null; created_at: string; updated_at: string };
type FakeEvent = { id: string; source_id: string; external_id: string; type: string; subject?: string; payload: any; occurred_at: string; received_at: string; duplicate_count: number; cloudevent: any };
type FakeReceiver = { token: string; connectionId: string; consumerId: string; name: string; status: "active" | "disabled"; revoked: boolean };
type FakeCode = { code: string; connectionId: string; consumerId: string; token: string; used: boolean };

function createEventCenter() {
  const ec = {
    baseUrl: "",
    receivers: [] as FakeReceiver[],
    codes: new Map<string, FakeCode>(),
    sources: new Map<string, FakeSource>(),
    subscriptions: [] as FakeSubscription[],
    deliveries: [] as FakeDelivery[],
    events: new Map<string, FakeEvent>(),
    requests: [] as { method: string; path: string; query: string; body: any; authorization: string | undefined }[],
    streams: new Map<ServerResponse, { token: string; consumerId: string }>(),
    fail: new Map<string, { status: number; body: any }>(),
    failToken: new Map<string, { status: number; body: any }>(),
    leakForeignSubscriptions: false,
    eventDelayMs: 0,
    eventInFlight: 0,
    eventMaxInFlight: 0,
    instructionNow: "2026-12-31T13:05:00Z",
    seq: 0,
  };
  const send = (res: ServerResponse, status: number, value?: unknown, headers: Record<string, string> = {}) => {
    if (value === undefined) { res.writeHead(status, headers); res.end(); return; }
    res.writeHead(status, { "Content-Type": "application/json", ...headers });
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
  const receiverOf = (req: IncomingMessage): FakeReceiver | undefined => {
    const token = (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
    return ec.receivers.find((entry) => entry.token === token && !entry.revoked);
  };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const method = req.method ?? "GET";
    const body = await readBody(req);
    ec.requests.push({ method, path: url.pathname, query: url.search, body, authorization: req.headers.authorization });
    const fail = ec.fail.get(`${method} ${url.pathname}`);
    if (fail) return send(res, fail.status, fail.body);

    if (method === "POST" && url.pathname === "/api/v1/receiver/pair") {
      if (!body || typeof body !== "object" || Object.keys(body).length !== 1 || typeof body.code !== "string") {
        return send(res, 400, { status: 400, title: "Bad Request", detail: "invalid pair request" });
      }
      const entry = ec.codes.get(body.code);
      if (!entry || entry.used) {
        return send(res, 400, { status: 400, title: "Bad Request", detail: `rejected code ${body.code} raw` }, { "Cache-Control": "no-store" });
      }
      entry.used = true;
      return send(res, 200, { connection_id: entry.connectionId, consumer_id: entry.consumerId, token: entry.token }, { "Cache-Control": "no-store" });
    }

    if (!url.pathname.startsWith("/api/v1/receiver/") && url.pathname !== "/api/v1/receiver") {
      return send(res, 404, { status: 404, title: "Not Found", detail: "management routes are not available to session routines" });
    }

    const receiver = receiverOf(req);
    if (!receiver) {
      return send(res, 401, { status: 401, title: "Unauthorized", detail: `rejected credential raw-secret-body ${req.headers.authorization}` });
    }
    if (receiver.status !== "active") {
      return send(res, 403, { status: 403, title: "Forbidden", detail: "consumer disabled" });
    }
    const tokenFail = ec.failToken.get(receiver.token);
    if (tokenFail && method === "GET" && url.pathname === "/api/v1/receiver/subscriptions") {
      return send(res, tokenFail.status, tokenFail.body);
    }

    if (method === "GET" && url.pathname === "/api/v1/receiver/stream") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store, no-transform" });
      res.write(": connected\n\n");
      ec.streams.set(res, { token: receiver.token, consumerId: receiver.consumerId });
      res.on("close", () => ec.streams.delete(res));
      return;
    }

    if (method === "GET" && url.pathname === "/api/v1/receiver") {
      return send(res, 200, { connection_id: receiver.connectionId, consumer_id: receiver.consumerId, name: receiver.name, status: receiver.status });
    }

    if (method === "GET" && url.pathname === "/api/v1/receiver/subscriptions") {
      const own = ec.subscriptions
        .filter((row) => row.consumer_id === receiver.consumerId)
        .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id));
      const paged = page(own, url);
      if (ec.leakForeignSubscriptions && !url.searchParams.get("cursor")) {
        const foreign = ec.subscriptions.find((row) => row.consumer_id !== receiver.consumerId);
        if (foreign) paged.items = [...paged.items, foreign];
      }
      return send(res, 200, paged);
    }

    const subscriptionMatch = /^\/api\/v1\/receiver\/subscriptions\/([^/]+)$/.exec(url.pathname);
    if (subscriptionMatch) {
      const id = decodeURIComponent(subscriptionMatch[1]!);
      const index = ec.subscriptions.findIndex((row) => row.id === id && row.consumer_id === receiver.consumerId);
      if (index === -1) return send(res, 404, { status: 404, title: "Not Found", detail: "subscription not found" });
      const row = ec.subscriptions[index]!;
      if (method === "GET") return send(res, 200, row);
      if (method === "PATCH") {
        const keys = body && typeof body === "object" && !Array.isArray(body) ? Object.keys(body) : [];
        const isEnabled = keys.length === 1 && keys[0] === "enabled" && typeof body.enabled === "boolean";
        if (isEnabled) {
          row.enabled = body.enabled;
          row.updated_at = "2026-12-31T13:00:00Z";
          return send(res, 200, row);
        }
        const isInstructions =
          keys.length === 2 &&
          Object.prototype.hasOwnProperty.call(body, "instructions") &&
          Object.prototype.hasOwnProperty.call(body, "expected_revision") &&
          typeof body.instructions === "string";
        if (!isInstructions) {
          return send(res, 400, { status: 400, title: "Bad Request", detail: "patch accepts only enabled or instructions with expected_revision" });
        }
        const requestedRevision = body.expected_revision;
        const validRevision = typeof requestedRevision === "number" && Number.isSafeInteger(requestedRevision) && requestedRevision >= 0;
        const validText = !body.instructions.includes("\u0000") && [...body.instructions].length <= 16000;
        if (!validRevision || !validText) {
          return send(res, 400, { status: 400, title: "Bad Request", detail: "invalid instructions patch" });
        }
        const currentText = typeof row.instructions === "string" ? row.instructions : "";
        const currentRevision =
          typeof row.instructions_revision === "number" && Number.isSafeInteger(row.instructions_revision) && row.instructions_revision >= 0
            ? row.instructions_revision
            : 0;
        if (requestedRevision !== currentRevision) {
          return send(res, 409, {
            status: 409,
            title: "Instructions conflict",
            type: "about:blank#instructions_conflict",
            detail: "instructions_revision is stale",
          });
        }
        if (body.instructions !== currentText) {
          row.instructions = body.instructions;
          row.instructions_revision = currentRevision + 1;
          row.instructions_updated_at = ec.instructionNow;
          row.instructions_updated_by = "receiver";
          row.updated_at = ec.instructionNow;
        }
        return send(res, 200, row);
      }
      if (method === "DELETE") {
        ec.subscriptions.splice(index, 1);
        return send(res, 204);
      }
    }

    const sourceMatch = /^\/api\/v1\/receiver\/sources\/([^/]+)$/.exec(url.pathname);
    if (method === "GET" && sourceMatch) {
      const id = decodeURIComponent(sourceMatch[1]!);
      const used = ec.subscriptions.some((row) => row.consumer_id === receiver.consumerId && row.source_id === id);
      const entry = used ? ec.sources.get(id) : undefined;
      if (!entry) return send(res, 404, { status: 404, title: "Not Found", detail: "source not found" });
      return send(res, 200, entry);
    }

    if (method === "GET" && url.pathname === "/api/v1/receiver/deliveries") {
      const subscriptionId = url.searchParams.get("subscription_id");
      if (!subscriptionId) return send(res, 400, { status: 400, title: "Bad Request", detail: "subscription_id is required" });
      const owned = ec.subscriptions.some((row) => row.id === subscriptionId && row.consumer_id === receiver.consumerId);
      if (!owned) return send(res, 404, { status: 404, title: "Not Found", detail: "subscription not found" });
      const status = url.searchParams.get("status");
      const eventId = url.searchParams.get("event_id");
      const rows = ec.deliveries
        .filter((row) => row.subscription_id === subscriptionId && (!status || row.status === status) && (!eventId || row.event_id === eventId))
        .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id));
      return send(res, 200, page(rows, url));
    }

    const eventMatch = /^\/api\/v1\/receiver\/events\/([^/]+)$/.exec(url.pathname);
    if (method === "GET" && eventMatch) {
      const id = decodeURIComponent(eventMatch[1]!);
      const owned = ec.deliveries.some(
        (delivery) =>
          delivery.event_id === id &&
          delivery.consumer_id === receiver.consumerId &&
          ec.subscriptions.some((row) => row.id === delivery.subscription_id && row.consumer_id === receiver.consumerId),
      );
      const event = owned ? ec.events.get(id) : undefined;
      if (!event) return send(res, 404, { status: 404, title: "Not Found", detail: "event not found" });
      ec.eventInFlight++;
      ec.eventMaxInFlight = Math.max(ec.eventMaxInFlight, ec.eventInFlight);
      try {
        if (ec.eventDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, ec.eventDelayMs));
        return send(res, 200, event);
      } finally {
        ec.eventInFlight--;
      }
    }

    return send(res, 404, { status: 404, title: "Not Found", detail: `unknown receiver path ${url.pathname}` });
  });

  const issueLink = (consumerId: string, name: string) => {
    ec.seq++;
    const code = `pair-code-${ec.seq}-secret`;
    const token = `receiver-token-${ec.seq}-secret`;
    const connectionId = `conn-${ec.seq}`;
    ec.receivers.push({ token, connectionId, consumerId, name, status: "active", revoked: false });
    ec.codes.set(code, { code, connectionId, consumerId, token, used: false });
    return { url: `${ec.baseUrl}/connect#${code}`, code, token, connectionId, consumerId };
  };
  const latestReceiver = (consumerId: string): FakeReceiver => {
    const found = [...ec.receivers].reverse().find((entry) => entry.consumerId === consumerId && !entry.revoked);
    assert.ok(found, "consumer has an active receiver link");
    return found;
  };
  const revokeConsumer = (consumerId: string) => {
    for (const entry of ec.receivers) {
      if (entry.consumerId !== consumerId) continue;
      entry.revoked = true;
      for (const [response, info] of ec.streams) {
        if (info.consumerId === consumerId) response.end();
      }
    }
  };
  return { ec, server, issueLink, latestReceiver, revokeConsumer };
}

test("Event Center routines: receiver-only reads and writes for one paired session", async (t) => {
  const { ec, server: ecServer, issueLink, latestReceiver, revokeConsumer } = createEventCenter();
  const ecUrl = await listen(ecServer);
  ec.baseUrl = ecUrl;
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "ec-routines-")));
  const savedEnv = {
    url: process.env.EVENT_CENTER_URL, admin: process.env.EVENT_CENTER_ADMIN_KEY, ghUrl: process.env.EVENT_CENTER_GITHUB_API_URL,
    ghToken: process.env.EVENT_CENTER_GITHUB_TOKEN, ghSession: process.env.EVENT_CENTER_SESSION, ghConsumer: process.env.EVENT_CENTER_CONSUMER_ID,
    consumerKey: process.env.EVENT_CENTER_CONSUMER_KEY, transport: process.env.EVENT_CENTER_TRANSPORT,
  };
  for (const key of ["EVENT_CENTER_URL", "EVENT_CENTER_ADMIN_KEY", "EVENT_CENTER_GITHUB_TOKEN", "EVENT_CENTER_GITHUB_API_URL", "EVENT_CENTER_SESSION", "EVENT_CENTER_CONSUMER_ID", "EVENT_CENTER_CONSUMER_KEY", "EVENT_CENTER_TRANSPORT"]) {
    delete process.env[key];
  }
  let host: TestServer | undefined;
  let settings: any;
  try {
    host = await testServer({ plugins: [ROOT], leaveOut: ["ssh"] }, ctx);
    const boss = await owner(host, ctx);
    let ownerClient = await host.client(boss, ctx);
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
    let readerClient = await host.client(readerA, ctx);
    let editorClient = await host.client(editorA, ctx);
    const outsiderClient = await host.client(outsider, ctx);
    let editorBClient = await host.client(editorB, ctx);

    const openRoutines = (client: typeof readerClient, session: string) => client.get(EventCenterRoutines, { session }, ctx);
    type RoutinesRemote = Awaited<ReturnType<typeof openRoutines>>;
    const field = async <T>(client: typeof readerClient, session: string, run: (remote: RoutinesRemote) => Promise<T>) => {
      const remote = await openRoutines(client, session);
      try { return await run(remote); } finally { remote.release(); }
    };
    const listOf = (client: typeof readerClient, session: string) => field(client, session, (remote) => remote.list({}, ctx));
    const directoryOf = (client: typeof readerClient, session: string) => field(client, session, (remote) => remote.directory({}, ctx));
    const connectOf = (client: typeof readerClient, session: string, connectionUrl: string) =>
      field(client, session, (remote) => remote.connect({ connectionUrl }, ctx));
    const disconnectOf = (client: typeof readerClient, session: string) =>
      field(client, session, (remote) => remote.disconnect({}, ctx));

    const consumerA = `consumer-a-${randomUUID()}`;
    const consumerB = `consumer-b-${randomUUID()}`;
    const addSubscription = (row: Partial<FakeSubscription> & { consumer_id: string; source_id: string }): FakeSubscription => {
      const id = row.id ?? `sub-${ec.subscriptions.length + 1}`;
      const sub: FakeSubscription = {
        id,
        consumer_id: row.consumer_id,
        source_id: row.source_id,
        title: row.title ?? `Title ${id}`,
        enabled: row.enabled ?? true,
        filter: row.filter ?? {},
        scope_mode: row.scope_mode ?? "current",
        created_at: row.created_at ?? "2026-12-31T08:00:00Z",
        updated_at: row.updated_at ?? row.created_at ?? "2026-12-31T08:00:00Z",
      };
      for (const key of ["instructions", "instructions_revision", "instructions_updated_at", "instructions_updated_by"] as const) {
        if (Object.prototype.hasOwnProperty.call(row, key)) sub[key] = row[key];
      }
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
    const assertNoSecret = (value: unknown, secrets: string[], label: string) => {
      const serialized = JSON.stringify(value);
      for (const secret of secrets) assert.equal(serialized.includes(secret), false, `${label} never leaks ${secret}`);
    };
    const forbiddenPrefixes = ["/api/v1/consumers", "/api/v1/subscriptions", "/api/v1/deliveries", "/api/v1/sources", "/api/v1/events", "/api/v1/keys", "/api/v1/receiver/claim", "/api/v1/receiver/deliveries/"];

    await t.test("authorizes the session and shows an unpaired session without any Event Center request", async () => {
      await assert.rejects(async () => listOf(editorClient, randomUUID()));
      await assert.rejects(async () => listOf(outsiderClient, sessionA));
      await assert.rejects(async () => listOf(editorClient, sessionB));
      assert.deepEqual(await listOf(editorClient, sessionA), { configured: false, canEdit: true, stream: "unknown", connection: { state: "unpaired" }, items: [] });
      assert.deepEqual(await listOf(readerClient, sessionA), { configured: false, canEdit: false, stream: "unknown", connection: { state: "unpaired" }, items: [] });
      assert.deepEqual(await directoryOf(editorClient, sessionA), { configured: true, items: [] });
      await assert.rejects(async () => directoryOf(outsiderClient, sessionA));
      assert.equal(ec.requests.length, 0, "no Event Center call for an unpaired session");

      // Viewers and outsiders cannot pair or disconnect.
      await assert.rejects(
        () => connectOf(readerClient, sessionA, "https://events.example/connect#reader-code-secret"),
        /editor access/,
      );
      await assert.rejects(
        () => connectOf(outsiderClient, sessionA, "https://events.example/connect#outsider-code-secret"),
        /no access/,
      );
      await assert.rejects(() => disconnectOf(readerClient, sessionA), /editor access/);
      assert.equal(ec.requests.length, 0, "unauthorized actions never reach Event Center");

      // Malformed and non-HTTPS links are rejected locally without touching Event Center or echoing the link.
      const badLinks = [
        "http://events.example/connect#bad-code-secret",
        `https://user:pass@127.0.0.1:${new URL(ecUrl).port}/connect#bad-code-secret`,
        `${ecUrl}/connect?x=1#bad-code-secret`,
        `${ecUrl}/other#bad-code-secret`,
        `${ecUrl}/connect`,
        "ftp://events.example/connect#bad-code-secret",
      ];
      for (const link of badLinks) {
        await assert.rejects(
          () => connectOf(editorClient, sessionA, link),
          (error: any) => {
            assert.match(String(error?.message), /pairing failed/);
            assert.equal(String(error?.message).includes("bad-code-secret"), false);
            assert.equal(String(error?.message).includes("user:pass"), false);
            return true;
          },
        );
      }
      assert.equal(ec.requests.length, 0, "invalid links never reach Event Center");

      // An unknown or otherwise rejected code stays a safe generic failure and leaves the session unpaired.
      await assert.rejects(
        () => connectOf(editorClient, sessionA, `${ecUrl}/connect#unknown-code-secret`),
        (error: any) => {
          assert.match(String(error?.message), /pairing failed/);
          assert.equal(String(error?.message).includes("unknown-code-secret"), false);
          assert.equal(String(error?.message).includes("raw"), false);
          return true;
        },
      );
      assert.equal(ec.requests.length, 1);
      assert.equal(ec.requests[0]!.method, "POST");
      assert.equal(ec.requests[0]!.path, "/api/v1/receiver/pair");
      assert.deepEqual(ec.requests[0]!.body, { code: "unknown-code-secret" });
      assert.equal(ec.requests[0]!.query, "");
      assert.deepEqual(await listOf(editorClient, sessionA), { configured: false, canEdit: true, stream: "unknown", connection: { state: "unpaired" }, items: [] });
    });

    let linkA = { url: "", token: "", connectionId: "", code: "" };
    await t.test("pairs once with a one-time link, stores the receiver token in Pi Vault and uses only the Receiver API", async () => {
      linkA = issueLink(consumerA, `pi-roam-${sessionA}`);
      const connection = await connectOf(editorClient, sessionA, linkA.url);
      assert.equal(connection.state, "active");
      assert.equal(connection.consumerId, consumerA);
      assert.equal(connection.connectionId, linkA.connectionId);
      assert.equal(typeof connection.pairedAt, "string");
      assert.deepEqual(Object.keys(connection).sort(), ["connectionId", "consumerId", "name", "pairedAt", "state"]);
      assert.equal(connection.name, `pi-roam-${sessionA}`);
      assertNoSecret(connection, [linkA.token, linkA.code, EC_KEY, GH_KEY], "connect result");

      const snapshot = await listOf(editorClient, sessionA);
      assert.equal(snapshot.configured, true);
      assert.equal(snapshot.canEdit, true);
      assert.equal(snapshot.consumerId, consumerA);
      assert.equal(snapshot.connection.state, "active");
      assert.equal(snapshot.connection.consumerId, consumerA);
      assert.equal(snapshot.connection.connectionId, linkA.connectionId);
      assert.equal(snapshot.connection.name, `pi-roam-${sessionA}`);
      assert.deepEqual(snapshot.items, []);
      assertNoSecret(snapshot, [linkA.token, linkA.code, EC_KEY, GH_KEY], "snapshot");

      // The same one-time link cannot be used again or for another session.
      const pairRequestsBefore = ec.requests.filter((r) => r.path === "/api/v1/receiver/pair").length;
      await assert.rejects(
        () => connectOf(editorBClient, sessionB, linkA.url),
        (error: any) => {
          assert.match(String(error?.message), /pairing failed/);
          assert.equal(String(error?.message).includes(linkA.code), false);
          assert.equal(String(error?.message).includes(linkA.token), false);
          return true;
        },
      );
      assert.equal(ec.requests.filter((r) => r.path === "/api/v1/receiver/pair").length, pairRequestsBefore + 1);
      assert.deepEqual(await listOf(editorBClient, sessionB), { configured: false, canEdit: true, stream: "unknown", connection: { state: "unpaired" }, items: [] });

      // Every receiver request after pairing carries the per-session bearer token; no consumer_id parameter exists.
      const receiverRequests = ec.requests.filter((r) => r.path !== "/api/v1/receiver/pair");
      assert.ok(receiverRequests.length > 0);
      for (const request of receiverRequests) {
        assert.equal(request.authorization, `Bearer ${linkA.token}`, "receiver requests use the session token");
        assert.equal(new URLSearchParams(request.query).has("consumer_id"), false, "receiver API never takes a consumer_id parameter");
        assert.equal(request.query.includes(linkA.code) || request.query.includes(linkA.token), false);
        for (const prefix of forbiddenPrefixes) assert.equal(request.path.startsWith(prefix), false, "receiver-only path " + request.path);
      }
      assert.equal(ec.requests.some((r) => r.authorization?.includes(EC_KEY)), false, "management key is never sent");

      // The receiver token is stored only in Pi Vault: plain host files do not contain it or the one-time code.
      for (const file of files(host!.dataDir)) {
        const data = readFileSync(file);
        assert.equal(data.includes(Buffer.from(linkA.token)), false, "token is not stored in plaintext");
        assert.equal(data.includes(Buffer.from(linkA.code)), false, "one-time code is not stored in plaintext");
      }

      // A viewer reads the active connection but cannot change it.
      const readerView = await listOf(readerClient, sessionA);
      assert.equal(readerView.canEdit, false);
      assert.equal(readerView.consumerId, consumerA);
      await assert.rejects(() => disconnectOf(readerClient, sessionA), /editor access/);
      await assert.rejects(() => connectOf(readerClient, sessionA, `${ecUrl}/connect#viewer-code-secret`), /editor access/);
      assert.equal((await listOf(editorClient, sessionA)).consumerId, consumerA);
    });

    await t.test("streams the session runner's live transport state and reconnects after a stream EOF", async () => {
      const remote = await openRoutines(readerClient, sessionA);
      const watch = await remote.stream.watch(ctx);
      const seen: string[] = [watch.value];
      let cursor = 0;
      watch.start(async (call) => {
        if (call.kind === "value") seen.push(call.value);
      });
      const expectState = (state: string, what: string, timeoutMs = 15000) =>
        waitFor(() => {
          for (let index = cursor; index < seen.length; index++) {
            if (seen[index] === state) {
              cursor = index + 1;
              return true;
            }
          }
          return undefined;
        }, what, timeoutMs, 10);
      try {
        await expectState("connected", "live stream connected");
        assert.ok(
          ec.requests.some((r) => r.method === "GET" && r.path === "/api/v1/receiver/stream" && r.authorization === `Bearer ${linkA.token}`),
          "the runner streams with the session's receiver token",
        );
        for (const [response, info] of ec.streams) {
          if (info.consumerId === consumerA) response.end();
        }
        await expectState("reconnecting", "live stream reconnecting after EOF", 5000);
        await expectState("connected", "live stream connected after reconnect");
        const snapshot = await listOf(readerClient, sessionA);
        assert.equal(snapshot.stream, "connected", "list snapshot agrees with live state");
      } finally {
        await watch.stop();
        remote.release?.();
      }
    });

    await t.test("lists only the session's own subscriptions with pagination, safe sources, delivery summary and safe failures", async () => {
      // Pair session B with its own link and token; the two sessions share one Event Center source.
      const linkB = issueLink(consumerB, `pi-roam-${sessionB}`);
      const connectionB = await connectOf(editorBClient, sessionB, linkB.url);
      assert.equal(connectionB.state, "active");
      const tokenA = linkA.token;
      const tokenB = linkB.token;

      ec.sources = new Map([
        ["src-shared", { source: { id: "src-shared", name: "Shared repo", kind: "webhook", provider: "github", external_id: "acme/shared", status: "active", metadata: { secret: "metadata-secret", github_hook_id: 7 }, webhook: { source_id: "src-shared", url: "https://events.test/hooks/wh_secret_shared", verification_type: "hmac_sha256" } } }],
        ["src-watch", { source: { id: "src-watch", name: "Release watch", kind: "watcher", provider: "github", external_id: "acme/widget", status: "active" } }],
        ["src-generic", { source: { id: "src-generic", name: "部署通知", kind: "webhook", provider: "generic", status: "paused", metadata: { secret: "metadata-secret" } } }],
        ["src-unrelated", { source: { id: "src-unrelated", name: "Unrelated repo", kind: "webhook", provider: "github", external_id: "acme/unrelated", status: "active" } }],
      ]);
      ec.subscriptions = [];
      ec.deliveries = [];
      ec.events.clear();
      const subShared = addSubscription({ id: "sub-shared", consumer_id: consumerA, source_id: "src-shared", title: "Shared issues watch", enabled: true, filter: { types: ["github.issue.opened", "github.pull_request.*"], exclude_actors: ["dependabot[bot]"] }, scope_mode: "current", created_at: "2026-12-31T07:00:00Z" });
      const subWatch = addSubscription({ id: "sub-watch", consumer_id: consumerA, source_id: "src-watch", title: "Release alerts", enabled: false, filter: { types: ["github.release.published"] }, scope_mode: "legacy_v1", created_at: "2026-12-31T06:00:00Z" });
      const subGeneric = addSubscription({ id: "sub-generic", consumer_id: consumerA, source_id: "src-generic", title: "Generic alerts", enabled: true, filter: {}, scope_mode: "current", created_at: "2026-12-31T05:00:00Z" });
      for (let i = 0; i < 49; i++) {
        addSubscription({ id: `sub-filler-${i}`, consumer_id: consumerA, source_id: "src-shared", enabled: true, filter: {}, scope_mode: "current", created_at: `2026-12-30T00:${String(i % 60).padStart(2, "0")}:00Z` });
      }
      const subB = addSubscription({ id: "sub-b", consumer_id: consumerB, source_id: "src-shared", title: "B release watch", enabled: false, filter: { types: ["github.release.published"] }, scope_mode: "current", created_at: "2026-12-31T04:00:00Z" });

      addDelivery({ id: "del-ack", subscription_id: subShared.id, consumer_id: consumerA, event_id: "evt-old", status: "acknowledged", attempt_count: 1, max_attempts: 5, acked_at: "2026-12-31T10:00:02Z", created_at: "2026-12-31T10:00:01Z" }, {
        id: "evt-old", source_id: "src-shared", external_id: "1", type: "github.issue.opened", subject: "issue", payload: { secret: "payload-secret" }, occurred_at: "2026-12-31T10:00:00Z", received_at: "2026-12-31T10:00:00Z", duplicate_count: 0, cloudevent: {},
      });
      addDelivery({ id: "del-dead", subscription_id: subShared.id, consumer_id: consumerA, event_id: "evt-new", status: "dead_letter", attempt_count: 5, max_attempts: 5, acked_at: null, last_error: "session_refused", created_at: "2026-12-31T11:00:01Z" }, {
        id: "evt-new", source_id: "src-shared", external_id: "2", type: "github.pull_request.closed", subject: "pr", payload: { secret: "payload-secret" }, occurred_at: "2026-12-31T11:00:00Z", received_at: "2026-12-31T11:00:00Z", duplicate_count: 0, cloudevent: {},
      });
      // A delivery for this subscription that belongs to another consumer must never be counted or resolved.
      addDelivery({ id: "del-foreign-generic", subscription_id: subGeneric.id, consumer_id: consumerB, event_id: "evt-foreign-generic", status: "dead_letter", attempt_count: 5, max_attempts: 5, acked_at: null, last_error: "session_refused", created_at: "2026-12-31T12:30:01Z" }, {
        id: "evt-foreign-generic", source_id: "src-generic", external_id: "9", type: "deploy.failed", subject: "deploy", payload: { secret: "payload-secret" }, occurred_at: "2026-12-31T12:30:00Z", received_at: "2026-12-31T12:30:00Z", duplicate_count: 0, cloudevent: {},
      });

      ec.leakForeignSubscriptions = true;
      const before = ec.requests.length;
      const snapshotEditor = await listOf(editorClient, sessionA);
      ec.leakForeignSubscriptions = false;
      assert.equal(snapshotEditor.configured, true);
      assert.equal(snapshotEditor.canEdit, true);
      assert.equal(snapshotEditor.items.length, 52);
      assert.ok(snapshotEditor.items.every((item) => item.consumerId === consumerA));
      assert.equal(snapshotEditor.items.some((item) => item.subscriptionId === subB.id || item.subscriptionId === "sub-foreign"), false);
      const since = ec.requests.slice(before);
      const subQueries = since.filter((r) => r.method === "GET" && r.path === "/api/v1/receiver/subscriptions");
      assert.ok(subQueries.length >= 2, "subscriptions are read across pages");
      assert.ok(subQueries.every((r) => r.authorization === `Bearer ${tokenA}`));
      assert.ok(subQueries.every((r) => !new URLSearchParams(r.query).has("consumer_id")), "receiver list is scoped by token");
      assert.ok(subQueries.some((r) => new URLSearchParams(r.query).get("cursor")), "a next page is requested by cursor");
      assert.equal(since.some((r) => r.path === "/api/v1/sources"), false, "the full source directory is never listed");
      const sourceRequests = since.filter((r) => r.path.startsWith("/api/v1/receiver/sources/"));
      assert.equal(sourceRequests.filter((r) => r.path === "/api/v1/receiver/sources/src-shared").length, 1, "a shared source is fetched once");
      assert.equal(sourceRequests.filter((r) => r.path === "/api/v1/receiver/sources/src-watch").length, 1);
      assert.equal(sourceRequests.filter((r) => r.path === "/api/v1/receiver/sources/src-generic").length, 1);
      assert.equal(sourceRequests.filter((r) => r.path === "/api/v1/receiver/sources/src-unrelated").length, 0, "unrelated sources are not fetched");
      assert.equal(since.some((r) => r.path === "/api/v1/receiver/events/evt-foreign-generic"), false, "foreign deliveries are not resolved");

      const shared = snapshotEditor.items.find((item) => item.subscriptionId === subShared.id);
      assert.deepEqual(shared, {
        subscriptionId: "sub-shared", sourceId: "src-shared", consumerId: consumerA, title: "Shared issues watch", repository: "acme/shared",
        kind: "github", enabled: true, sourceStatus: "active", consumerStatus: "active",
        types: ["github.issue.opened", "github.pull_request.*"], conditions: [], rules: [], excludeActors: ["dependabot[bot]"], scopeMode: "current",
        lastReceivedAt: "2026-12-31T11:00:00Z", lastDeliveredAt: "2026-12-31T10:00:02Z", failed: true, hasInstructions: false,
      });
      const watch = snapshotEditor.items.find((item) => item.subscriptionId === subWatch.id);
      assert.deepEqual(watch, {
        subscriptionId: "sub-watch", sourceId: "src-watch", consumerId: consumerA, title: "Release alerts", repository: "acme/widget",
        kind: "watcher", enabled: false, sourceStatus: "active", consumerStatus: "active",
        types: ["github.release.published"], conditions: [], rules: [], excludeActors: [], scopeMode: "legacy_v1", failed: false, hasInstructions: false,
      });
      const generic = snapshotEditor.items.find((item) => item.subscriptionId === subGeneric.id);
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
      assert.equal(snapshotB.items[0]!.subscriptionId, subB.id);
      assert.equal(snapshotB.items[0]!.consumerId, consumerB);
      assert.equal(snapshotB.items[0]!.title, "B release watch");

      assertNoSecret(snapshotEditor, [EC_KEY, GH_KEY, tokenA, tokenB, linkA.code, "wh_secret_shared", "wh_secret_deploy", "metadata-secret", "lease-secret-token", "payload-secret", "session_refused"], "snapshot");

      // API failures stay distinct from missing configuration and never expose upstream bodies or credentials.
      ec.fail.set("GET /api/v1/receiver/subscriptions", { status: 503, body: { detail: `upstream raw secret ${tokenA}` } });
      try {
        await assert.rejects(() => listOf(editorClient, sessionA), (error: any) => {
          assert.match(String(error?.message), /HTTP 503/);
          assert.equal(String(error?.message).includes(tokenA), false);
          assert.equal(String(error?.message).includes("upstream raw"), false);
          return true;
        });
      } finally {
        ec.fail.delete("GET /api/v1/receiver/subscriptions");
      }
      ec.fail.set("GET /api/v1/receiver/sources/src-shared", { status: 502, body: { detail: "source backend raw error" } });
      try {
        await assert.rejects(() => listOf(editorClient, sessionA), /HTTP 502/);
      } finally {
        ec.fail.delete("GET /api/v1/receiver/sources/src-shared");
      }
    });

    let sessionC: SessionId;
    await t.test("directory lists only readable paired sessions with subscriptions and reads each through its own token", async () => {
      sessionC = await makeSession("Session C");
      const consumerC = `consumer-c-${randomUUID()}`;
      const linkC = issueLink(consumerC, `pi-roam-${sessionC}`);
      // The owner can manage every session; use the session's editor remote route for pairing C.
      const connectionC = await connectOf(ownerClient, sessionC, linkC.url);
      assert.equal(connectionC.state, "active");
      // Reset fixtures: A has six subscriptions (five enabled), B has one, C has none.
      ec.subscriptions = [];
      ec.deliveries = [];
      ec.events.clear();
      ec.sources = new Map([["src-shared", { source: { id: "src-shared", name: "Shared repo", kind: "webhook", provider: "github", external_id: "acme/shared", status: "active" } }]]);
      for (let i = 0; i < 6; i++) {
        addSubscription({ id: `sub-a-${i}`, consumer_id: consumerA, source_id: "src-shared", enabled: i !== 5, filter: {}, scope_mode: "current", created_at: `2026-12-30T00:0${i}:00Z` });
      }
      addSubscription({ id: "sub-b-1", consumer_id: consumerB, source_id: "src-shared", enabled: true, filter: {}, scope_mode: "current", created_at: "2026-12-31T04:00:00Z" });

      const both = await person(host!, { name: "Reader Both", in: [sessionA, sessionB, sessionC], role: "viewer" }, ctx);
      const bothClient = await host!.client(both, ctx);
      const tokenA = latestReceiver(consumerA).token;
      const tokenB = latestReceiver(consumerB).token;
      const tokenC = latestReceiver(consumerC).token;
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
      const subRequests = requests.filter((r) => r.path === "/api/v1/receiver/subscriptions");
      assert.equal(subRequests.length, 3, "one list query per readable bound session, including the empty one");
      assert.deepEqual(
        [...new Set(subRequests.map((r) => r.authorization))].sort(),
        [`Bearer ${tokenA}`, `Bearer ${tokenB}`, `Bearer ${tokenC}`].sort(),
        "each session is read with its own receiver token",
      );
      assert.ok(subRequests.every((r) => !new URLSearchParams(r.query).has("consumer_id")));
      const serialized = JSON.stringify(bothDirectory);
      for (const value of [EC_KEY, GH_KEY, tokenA, tokenB, tokenC, consumerA, consumerB, consumerC, "wh_secret_shared"]) {
        assert.equal(serialized.includes(value), false, "directory exposes no credential or consumer id: " + value);
      }

      // A reader of A alone sees A, and B/C tokens are not used.
      const beforeSingle = ec.requests.length;
      assert.deepEqual(await directoryOf(editorClient, sessionA), {
        configured: true,
        items: [{ session: sessionA, total: 6, enabled: 5, paused: 1 }],
      });
      const singleRequests = ec.requests.slice(beforeSingle);
      assert.ok(singleRequests.every((r) => r.authorization === `Bearer ${tokenA}`), "unreadable sessions are not queried");

      // A failed upstream read stays safe and marks nothing revoked on a transient failure.
      ec.failToken.set(tokenB, { status: 503, body: { detail: `directory raw ${tokenB}` } });
      try {
        await assert.rejects(() => directoryOf(bothClient, sessionA), (error: any) => {
          assert.match(String(error?.message), /HTTP 503/);
          assert.equal(String(error?.message).includes(tokenB), false);
          assert.equal(String(error?.message).includes("directory raw"), false);
          return true;
        });
      } finally {
        ec.failToken.delete(tokenB);
      }
      assert.equal((await listOf(editorBClient, sessionB)).configured, true, "a transient directory failure leaves B active");
    });

    const seedDetailFixtures = () => {
      ec.sources = new Map([
        ["src-gh", { source: { id: "src-gh", name: "pi-x-ide", kind: "webhook", provider: "github", external_id: "acme/pi-x-ide", status: "active", metadata: { github_hook_id: 9001, secret: "metadata-secret" }, webhook: { source_id: "src-gh", url: "https://events.test/hooks/wh_secret_gh", verification_type: "hmac_sha256" } } }],
        ["src-watch", { source: { id: "src-watch", name: "Release watch", kind: "watcher", provider: "github", external_id: "acme/widget", status: "active" } }],
        ["src-generic", { source: { id: "src-generic", name: "部署通知", kind: "webhook", provider: "generic", status: "paused", metadata: { secret: "metadata-secret" } } }],
        ["src-nourl", { source: { id: "src-nourl", name: "No webhook URL", kind: "webhook", provider: "github", external_id: "acme/nourl", status: "active" } }],
        ["src-badrepo", { source: { id: "src-badrepo", name: "Unsafe repository", kind: "webhook", provider: "github", external_id: "acme/repo?per_page=1#hooks", status: "active" } }],
        ["src-badpath", { source: { id: "src-badpath", name: "Path repository", kind: "webhook", provider: "github", external_id: "acme/repo/extra", status: "active" } }],
      ]);
      ec.subscriptions = [];
      ec.deliveries = [];
      ec.events.clear();
      addSubscription({ id: "sub-detail", consumer_id: consumerA, source_id: "src-gh", title: "Issue triage watch", enabled: true, filter: { types: ["github.issue.opened", "github.pull_request.*"], exclude_actors: ["bot"] }, scope_mode: "current", created_at: "2026-12-31T07:00:00Z" });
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
    };

    await t.test("detail returns the owned routine and safe recent deliveries, refusing missing or foreign ids alike", async () => {
      seedDetailFixtures();
      const tokenA = latestReceiver(consumerA).token;
      const before = ec.requests.length;
      const detail = await field(readerClient, sessionA, (remote) => remote.detail({ subscriptionId: "sub-detail" }, ctx));
      assert.equal(detail.routine.subscriptionId, "sub-detail");
      assert.equal(detail.routine.title, "Issue triage watch");
      assert.equal("name" in detail.routine, false, "Routine carries the subscription title, not the source name");
      assert.equal(detail.routine.repository, "acme/pi-x-ide");
      assert.equal(detail.routine.consumerId, consumerA);
      assert.equal(detail.routine.lastReceivedAt, "2026-12-31T12:00:00Z");
      assert.equal(detail.routine.lastDeliveredAt, "2026-12-31T10:00:02Z");
      assert.equal(detail.routine.failed, true);
      assert.deepEqual(detail.deliveries, [
        { id: "del-dead", type: "github.pull_request.closed", status: "dead_letter", receivedAt: "2026-12-31T12:00:00Z", attempts: 5, maxAttempts: 5 },
        { id: "del-retry", type: "github.pull_request.opened", status: "retry", receivedAt: "2026-12-31T11:00:00Z", attempts: 2, maxAttempts: 5 },
        { id: "del-ack", type: "github.issue.opened", status: "acknowledged", receivedAt: "2026-12-31T10:00:00Z", deliveredAt: "2026-12-31T10:00:02Z", attempts: 1, maxAttempts: 5 },
      ]);
      assertNoSecret(detail, [EC_KEY, GH_KEY, tokenA, "wh_secret_gh", "metadata-secret", "lease-secret-token", "payload-secret", "ec_secret_raw", "session_refused"], "detail");
      const since = ec.requests.slice(before);
      assert.ok(since.every((r) => r.method === "GET" && r.authorization === `Bearer ${tokenA}`), "detail only reads with the session token");
      assert.equal(since.some((r) => r.path.startsWith("/api/v1/receiver/subscriptions/") && r.path.endsWith("/sub-detail")), true);
      assert.equal(since.some((r) => r.path === "/api/v1/receiver/subscriptions/sub-detail"), true, "ownership is checked through the receiver detail endpoint");

      // Missing and foreign IDs fail with the same not-found error and make no write.
      const missingError = await field(editorClient, sessionA, (remote) => remote.detail({ subscriptionId: randomUUID() }, ctx)).then(
        () => undefined,
        (error: any) => error,
      );
      const foreignError = await field(editorClient, sessionA, (remote) => remote.detail({ subscriptionId: "sub-foreign" }, ctx)).then(
        () => undefined,
        (error: any) => error,
      );
      assert.ok(missingError && foreignError);
      assert.match(String(missingError.message), /subscription not found/);
      assert.equal(String(foreignError.message), String(missingError.message), "foreign resources look like missing resources");

      // A subscription moved to another consumer is refused on the next read.
      const moved = ec.subscriptions.find((row) => row.id === "sub-detail")!;
      moved.consumer_id = consumerB;
      try {
        await assert.rejects(
          () => field(editorClient, sessionA, (remote) => remote.detail({ subscriptionId: "sub-detail" }, ctx)),
          /subscription not found/,
        );
      } finally {
        moved.consumer_id = consumerA;
      }

      // A failed lookup is safe, mutates nothing, and never exposes the upstream body or token.
      const snapshotBeforeFailure = JSON.stringify({ subscriptions: ec.subscriptions, sources: [...ec.sources] });
      ec.fail.set("GET /api/v1/receiver/deliveries", { status: 502, body: { detail: `deliveries raw secret ${tokenA}` } });
      const mark = ec.requests.length;
      try {
        await assert.rejects(
          () => field(editorClient, sessionA, (remote) => remote.detail({ subscriptionId: "sub-detail" }, ctx)),
          (error: any) => {
            assert.match(String(error?.message), /HTTP 502/);
            assert.equal(String(error?.message).includes(tokenA), false);
            assert.equal(String(error?.message).includes("raw secret"), false);
            return true;
          },
        );
      } finally {
        ec.fail.delete("GET /api/v1/receiver/deliveries");
      }
      assert.equal(JSON.stringify({ subscriptions: ec.subscriptions, sources: [...ec.sources] }), snapshotBeforeFailure);
      assert.ok(ec.requests.slice(mark).every((r) => r.method === "GET"), "a failed detail mutates nothing");
    });

    await t.test("routine title comes from the subscription with source-name and Untitled fallbacks for old services", async () => {
      seedDetailFixtures();
      addSubscription({ id: "sub-title", consumer_id: consumerA, source_id: "src-gh", title: "  Triage issues  ", enabled: true, filter: {}, scope_mode: "current", created_at: "2026-12-31T08:10:00Z" });
      const oldService = addSubscription({ id: "sub-old", consumer_id: consumerA, source_id: "src-gh", enabled: true, filter: {}, scope_mode: "current", created_at: "2026-12-31T08:20:00Z" });
      delete oldService.title;
      const blankTitle = addSubscription({ id: "sub-blank-title", consumer_id: consumerA, source_id: "src-watch", title: "   ", enabled: true, filter: {}, scope_mode: "current", created_at: "2026-12-31T08:25:00Z" });
      ec.sources.set("src-unnamed", { source: { id: "src-unnamed", name: "   ", kind: "webhook", provider: "generic", status: "active" } });
      const unnamedSource = addSubscription({ id: "sub-unnamed", consumer_id: consumerA, source_id: "src-unnamed", enabled: true, filter: {}, scope_mode: "current", created_at: "2026-12-31T08:30:00Z" });
      delete unnamedSource.title;
      const missingSource = addSubscription({ id: "sub-missing-source", consumer_id: consumerA, source_id: "src-missing", enabled: true, filter: {}, scope_mode: "current", created_at: "2026-12-31T08:40:00Z" });
      delete missingSource.title;

      const listed = await listOf(readerClient, sessionA);
      const titleOfItem = (id: string) => listed.items.find((item) => item.subscriptionId === id)?.title;
      assert.equal(titleOfItem("sub-title"), "Triage issues", "a stored subscription title is trimmed and shown instead of the source name");
      assert.equal(titleOfItem("sub-old"), "pi-x-ide", "an old service without title falls back to the source name");
      assert.equal(titleOfItem("sub-blank-title"), "Release watch", "a blank title falls back to the source name");
      assert.equal(titleOfItem("sub-unnamed"), "Untitled", "a blank source name falls back to Untitled");
      assert.equal(titleOfItem("sub-missing-source"), "Untitled", "a missing source falls back to Untitled");
      assert.equal("name" in listed.items.find((item) => item.subscriptionId === "sub-title")!, false);

      const detail = await field(readerClient, sessionA, (remote) => remote.detail({ subscriptionId: "sub-title" }, ctx));
      assert.equal(detail.routine.title, "Triage issues");
      assert.equal("name" in detail.routine, false);
      const oldDetail = await field(readerClient, sessionA, (remote) => remote.detail({ subscriptionId: "sub-old" }, ctx));
      assert.equal(oldDetail.routine.title, "pi-x-ide");
    });

    await t.test("single-type event rules are exposed with sanitized conditions, fail closed when malformed, and never expose unknown filter fields", async () => {
      seedDetailFixtures();
      const rules = [
        { type: "github.issue.opened" },
        { type: "github.pull_request.*" },
        { type: "github.workflow_run.completed", conditions: [{ field: "conclusion", operator: "in", values: ["failure", "startup_failure", "timed_out"] }] },
        { type: "github.pull_request.opened" },
      ];
      addSubscription({ id: "sub-rules", consumer_id: consumerA, source_id: "src-gh", title: "Rule watch", enabled: true, filter: { rules, exclude_actors: ["blocked"], secret: "filter-secret" }, scope_mode: "current", created_at: "2026-12-31T13:00:00Z" });
      addSubscription({ id: "sub-conditions", consumer_id: consumerA, source_id: "src-gh", enabled: true, filter: { types: ["github.workflow_run.completed"], conditions: [{ field: "conclusion", operator: "in", values: ["failure", 1, true] }] }, scope_mode: "current", created_at: "2026-12-31T13:01:00Z" });
      addSubscription({
        id: "sub-dirty", consumer_id: consumerA, source_id: "src-gh", enabled: true,
        filter: {
          rules: [
            { type: "github.issue.opened", conditions: [
              { field: "conclusion", operator: "in", values: ["failure", "1", 1, true, null, { nested: "condition-secret" }], token: "condition-secret" },
              { field: "bad field", operator: "in", values: ["ok"] },
              { field: "conclusion", operator: "neq", values: ["failure"] },
              { field: "conclusion", operator: "in", values: [] },
            ], secret: "rule-secret" },
            { type: "x".repeat(300), secret: "long-rule-secret" },
            { types: ["old.multi.event"], secret: "old-multi-secret" },
            { type: 7, conditions: "not-an-array" },
            "garbage",
          ],
          secret: "filter-secret",
        },
        scope_mode: "current", created_at: "2026-12-31T13:02:00Z",
      });
      addSubscription({ id: "sub-empty-rules", consumer_id: consumerA, source_id: "src-gh", enabled: true, filter: { rules: [], exclude_actors: ["blocked"] }, scope_mode: "current", created_at: "2026-12-31T13:03:00Z" });
      addSubscription({ id: "sub-bad-rules", consumer_id: consumerA, source_id: "src-gh", enabled: true, filter: { rules: { type: "github.issue.opened" }, secret: "filter-secret" }, scope_mode: "current", created_at: "2026-12-31T13:04:00Z" });

      const listed = await listOf(readerClient, sessionA);
      const item = listed.items.find((entry) => entry.subscriptionId === "sub-rules");
      assert.deepEqual(item, {
        subscriptionId: "sub-rules", sourceId: "src-gh", consumerId: consumerA, title: "Rule watch", repository: "acme/pi-x-ide",
        kind: "github", enabled: true, sourceStatus: "active", consumerStatus: "active",
        types: [], conditions: [], rules: [
          { type: "github.issue.opened", conditions: [] },
          { type: "github.pull_request.*", conditions: [] },
          { type: "github.workflow_run.completed", conditions: [{ field: "conclusion", operator: "in", values: ["failure", "startup_failure", "timed_out"] }] },
          { type: "github.pull_request.opened", conditions: [] },
        ],
        excludeActors: ["blocked"], scopeMode: "current", failed: false, hasInstructions: false,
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
      assertNoSecret(
        { listed, detail, conditioned, dirty, emptyRules, badRules },
        ["filter-secret", "rule-secret", "long-rule-secret", "old-multi-secret", "condition-secret", "x".repeat(280), "old.multi.event"],
        "sanitized routines",
      );
    });

    await t.test("detail reads recent events with bounded concurrency and ignores deliveries outside the subscription and consumer", async () => {
      seedDetailFixtures();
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
        assert.equal(ec.requests.slice(mark).some((r) => r.path === "/api/v1/receiver/events/evt-foreign-detail"), false, "a foreign delivery's event is never read");
        assert.ok(ec.eventMaxInFlight >= 2, "delivery events are read concurrently");
        assert.ok(ec.eventMaxInFlight <= 4, "delivery event concurrency stays bounded");
      } finally {
        ec.eventDelayMs = 0;
        ec.eventInFlight = 0;
        ec.eventMaxInFlight = 0;
      }
    });

    await t.test("check performs no GitHub calls, reports not checked and rechecks ownership; bad repositories stay hidden", async () => {
      seedDetailFixtures();
      const check = (subscriptionId: string) => field(readerClient, sessionA, (remote) => remote.check({ subscriptionId }, ctx));
      const mark = ec.requests.length;
      for (const id of ["sub-detail", "sub-watch", "sub-generic", "sub-nourl", "sub-badrepo", "sub-badpath"]) {
        assert.deepEqual(await check(id), { status: "unknown", events: [] });
      }
      await listOf(readerClient, sessionA);
      await field(readerClient, sessionA, (remote) => remote.detail({ subscriptionId: "sub-detail" }, ctx));
      const badList = await listOf(editorClient, sessionA);
      assert.equal(badList.items.find((item) => item.subscriptionId === "sub-badrepo")?.repository, "");
      assert.equal(badList.items.find((item) => item.subscriptionId === "sub-badpath")?.repository, "");
      await assert.rejects(() => check(randomUUID()), /subscription not found/);
      await assert.rejects(() => check("sub-foreign"), /subscription not found/);
      const moved = ec.subscriptions.find((row) => row.id === "sub-detail")!;
      moved.consumer_id = consumerB;
      try {
        await assert.rejects(() => check("sub-detail"), /subscription not found/);
      } finally {
        moved.consumer_id = consumerA;
      }
      assert.ok(ec.requests.slice(mark).every((r) => r.method === "GET"), "checks only read");
      assert.equal(ec.requests.slice(mark).some((r) => r.path.includes("github")), false, "no GitHub lookup happens anywhere in routines");
    });

    await t.test("writes require editor ticks and patch only enabled or delete the owned subscription through the receiver API", async () => {
      seedDetailFixtures();
      const tokenA = latestReceiver(consumerA).token;
      const before = ec.requests.length;
      const writesSince = (mark: number) => ec.requests.slice(mark).filter((r) => r.method !== "GET");

      // A viewer can read but cannot write.
      await assert.rejects(async () => field(readerClient, sessionA, (remote) => remote.setEnabled({ subscriptionId: "sub-detail", enabled: false }, ctx)), /editor access/);
      await assert.rejects(async () => field(readerClient, sessionA, (remote) => remote.remove({ subscriptionId: "sub-detail" }, ctx)), /editor access/);
      assert.equal(ec.subscriptions.find((row) => row.id === "sub-detail")!.enabled, true);
      assert.equal(writesSince(before).length, 0, "viewer writes cause no Event Center calls");

      let mark = ec.requests.length;
      await field(editorClient, sessionA, (remote) => remote.setEnabled({ subscriptionId: "sub-detail", enabled: false }, ctx));
      assert.equal(ec.subscriptions.find((row) => row.id === "sub-detail")!.enabled, false);
      let writes = writesSince(mark);
      assert.equal(writes.length, 1);
      assert.equal(writes[0]!.method, "PATCH");
      assert.equal(writes[0]!.path, "/api/v1/receiver/subscriptions/sub-detail");
      assert.equal(writes[0]!.authorization, `Bearer ${tokenA}`);
      assert.deepEqual(writes[0]!.body, { enabled: false });

      mark = ec.requests.length;
      await field(editorClient, sessionA, (remote) => remote.setEnabled({ subscriptionId: "sub-detail", enabled: true }, ctx));
      assert.equal(ec.subscriptions.find((row) => row.id === "sub-detail")!.enabled, true);
      writes = writesSince(mark);
      assert.equal(writes.length, 1);
      assert.deepEqual(writes[0]!.body, { enabled: true });

      mark = ec.requests.length;
      await field(editorClient, sessionA, (remote) => remote.remove({ subscriptionId: "sub-watch" }, ctx));
      assert.equal(ec.subscriptions.some((row) => row.id === "sub-watch"), false);
      assert.equal(ec.subscriptions.some((row) => row.id === "sub-detail"), true);
      writes = writesSince(mark);
      assert.equal(writes.length, 1);
      assert.equal(writes[0]!.method, "DELETE");
      assert.equal(writes[0]!.path, "/api/v1/receiver/subscriptions/sub-watch");

      // Missing and foreign IDs are refused without a write.
      mark = ec.requests.length;
      await assert.rejects(() => field(editorClient, sessionA, (remote) => remote.setEnabled({ subscriptionId: randomUUID(), enabled: false }, ctx)), /subscription not found/);
      await assert.rejects(() => field(editorClient, sessionA, (remote) => remote.remove({ subscriptionId: randomUUID() }, ctx)), /subscription not found/);
      await assert.rejects(() => field(editorClient, sessionA, (remote) => remote.setEnabled({ subscriptionId: "sub-foreign", enabled: false }, ctx)), /subscription not found/);
      await assert.rejects(() => field(editorClient, sessionA, (remote) => remote.remove({ subscriptionId: "sub-foreign" }, ctx)), /subscription not found/);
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
        await assert.rejects(() => field(editorClient, sessionA, (remote) => remote.setEnabled({ subscriptionId: "sub-detail", enabled: false }, ctx)), /subscription not found/);
        await assert.rejects(() => field(editorClient, sessionA, (remote) => remote.remove({ subscriptionId: "sub-detail" }, ctx)), /subscription not found/);
      } finally {
        moved.consumer_id = consumerA;
      }
      assert.equal(writesSince(mark).length, 0);
      assert.equal(moved.enabled, true);
      assert.equal(ec.requests.some((r) => r.path.includes("/sources") && r.method !== "GET"), false);
      for (const request of ec.requests.filter((r) => r.method === "PATCH")) {
        assert.deepEqual(Object.keys(request.body), ["enabled"]);
      }
    });

    await t.test("lists an instructions marker and returns persisted instructions with legacy defaults in detail", async () => {
      seedDetailFixtures();
      const docText = "Follow **release notes**\n- verify the checksum\n<b>not html</b>";
      addSubscription({
        id: "sub-doc", consumer_id: consumerA, source_id: "src-gh", enabled: true, filter: {}, scope_mode: "current", created_at: "2026-12-31T04:00:00Z",
        instructions: docText, instructions_revision: 4, instructions_updated_at: "2027-01-01T09:30:00Z", instructions_updated_by: "management",
      });
      addSubscription({
        id: "sub-explicit-empty", consumer_id: consumerA, source_id: "src-gh", enabled: true, filter: {}, scope_mode: "current", created_at: "2026-12-31T04:10:00Z",
        instructions: "", instructions_revision: 0, instructions_updated_at: "2026-12-31T04:10:00Z", instructions_updated_by: "legacy",
      });
      addSubscription({
        id: "sub-dirty-instructions", consumer_id: consumerA, source_id: "src-gh", enabled: true, filter: {}, scope_mode: "current", created_at: "2026-12-31T04:20:00Z",
        instructions: 7, instructions_revision: -2, instructions_updated_at: "", instructions_updated_by: "bogus",
      });

      const listed = await listOf(readerClient, sessionA);
      assert.equal(listed.items.find((item) => item.subscriptionId === "sub-doc")?.hasInstructions, true);
      assert.equal(listed.items.find((item) => item.subscriptionId === "sub-detail")?.hasInstructions, false);
      assert.equal(listed.items.find((item) => item.subscriptionId === "sub-explicit-empty")?.hasInstructions, false);
      assert.equal(listed.items.find((item) => item.subscriptionId === "sub-dirty-instructions")?.hasInstructions, false);
      assert.equal(JSON.stringify(listed).includes("Follow **release notes**"), false, "the list carries only the configuration marker");
      assert.equal("instructions" in listed.items.find((item) => item.subscriptionId === "sub-doc")!, false);

      const doc = await field(readerClient, sessionA, (remote) => remote.detail({ subscriptionId: "sub-doc" }, ctx));
      assert.deepEqual(doc.instructions, {
        text: docText,
        revision: 4,
        updatedAt: "2027-01-01T09:30:00Z",
        updatedBy: "management",
      });
      assert.equal(doc.routine.hasInstructions, true);

      const legacy = await field(readerClient, sessionA, (remote) => remote.detail({ subscriptionId: "sub-detail" }, ctx));
      assert.deepEqual(legacy.instructions, { text: "", revision: 0, updatedAt: "2026-12-31T07:00:00Z", updatedBy: "legacy" });
      assert.equal(legacy.routine.hasInstructions, false);

      const explicitEmpty = await field(readerClient, sessionA, (remote) => remote.detail({ subscriptionId: "sub-explicit-empty" }, ctx));
      assert.deepEqual(explicitEmpty.instructions, { text: "", revision: 0, updatedAt: "2026-12-31T04:10:00Z", updatedBy: "legacy" });

      const dirty = await field(readerClient, sessionA, (remote) => remote.detail({ subscriptionId: "sub-dirty-instructions" }, ctx));
      assert.deepEqual(dirty.instructions, { text: "", revision: 0, updatedAt: "2026-12-31T04:20:00Z", updatedBy: "legacy" });
      assert.equal(dirty.routine.hasInstructions, false);
    });

    await t.test("instruction writes are editor-only, ownership-checked, validated server-side and use exact CAS payloads", async () => {
      seedDetailFixtures();
      const target = ec.subscriptions.find((row) => row.id === "sub-detail")!;
      target.instructions = "old **rule**\nline";
      target.instructions_revision = 2;
      target.instructions_updated_at = "2026-12-31T09:00:00Z";
      target.instructions_updated_by = "management";
      const writesSince = (mark: number) => ec.requests.slice(mark).filter((r) => r.method !== "GET");
      const setInstructions = (client: typeof editorClient, session: string, args: unknown) =>
        field(client, session, (remote) => (remote as any).setInstructions(args, ctx));

      let mark = ec.requests.length;
      await assert.rejects(() => setInstructions(readerClient, sessionA, { subscriptionId: "sub-detail", instructions: "viewer draft", expectedRevision: 2 }), /editor access/);
      await assert.rejects(() => setInstructions(outsiderClient, sessionA, { subscriptionId: "sub-detail", instructions: "outsider draft", expectedRevision: 2 }), /./);
      await assert.rejects(() => setInstructions(editorBClient, sessionA, { subscriptionId: "sub-detail", instructions: "other session draft", expectedRevision: 2 }), /./);
      assert.equal(writesSince(mark).length, 0, "viewer and foreign callers cause no Event Center write");
      assert.equal(target.instructions, "old **rule**\nline");

      mark = ec.requests.length;
      const saved = await setInstructions(editorClient, sessionA, {
        subscriptionId: "sub-detail", instructions: "new rules\nFollow **markdown** <b>literally</b>", expectedRevision: 2,
      });
      assert.deepEqual(saved, {
        status: "saved",
        instructions: { text: "new rules\nFollow **markdown** <b>literally</b>", revision: 3, updatedAt: ec.instructionNow, updatedBy: "receiver" },
      });
      assert.equal(target.instructions, "new rules\nFollow **markdown** <b>literally</b>");
      assert.equal(target.instructions_revision, 3);
      assert.equal(target.instructions_updated_by, "receiver");
      let writes = writesSince(mark);
      assert.equal(writes.length, 1);
      assert.equal(writes[0]!.method, "PATCH");
      assert.equal(writes[0]!.path, "/api/v1/receiver/subscriptions/sub-detail");
      assert.equal(writes[0]!.authorization, `Bearer ${latestReceiver(consumerA).token}`);
      assert.deepEqual(writes[0]!.body, { instructions: "new rules\nFollow **markdown** <b>literally</b>", expected_revision: 2 });
      const detail = await field(readerClient, sessionA, (remote) => remote.detail({ subscriptionId: "sub-detail" }, ctx));
      assert.equal(detail.routine.hasInstructions, true);
      assert.equal(detail.instructions.revision, 3);
      assert.equal(detail.instructions.text, "new rules\nFollow **markdown** <b>literally</b>");

      // Saving the same text at the current revision returns the same revision without a write.
      mark = ec.requests.length;
      const same = await setInstructions(editorClient, sessionA, {
        subscriptionId: "sub-detail", instructions: "new rules\nFollow **markdown** <b>literally</b>", expectedRevision: 3,
      });
      assert.deepEqual(same, {
        status: "saved",
        instructions: { text: "new rules\nFollow **markdown** <b>literally</b>", revision: 3, updatedAt: ec.instructionNow, updatedBy: "receiver" },
      });
      assert.equal(target.instructions_revision, 3, "same-value save never bumps the revision");

      // An empty string clears the persisted instructions and advances the revision.
      mark = ec.requests.length;
      const cleared = await setInstructions(editorClient, sessionA, { subscriptionId: "sub-detail", instructions: "", expectedRevision: 3 });
      assert.deepEqual(cleared, { status: "saved", instructions: { text: "", revision: 4, updatedAt: ec.instructionNow, updatedBy: "receiver" } });
      writes = writesSince(mark);
      assert.equal(writes.length, 1);
      assert.deepEqual(writes[0]!.body, { instructions: "", expected_revision: 3 });
      const clearedDetail = await field(readerClient, sessionA, (remote) => remote.detail({ subscriptionId: "sub-detail" }, ctx));
      assert.equal(clearedDetail.routine.hasInstructions, false);
      assert.equal(clearedDetail.instructions.text, "");

      // Missing, foreign and moved subscriptions are refused before any write.
      mark = ec.requests.length;
      for (const id of [randomUUID(), "sub-foreign"]) {
        await assert.rejects(() => setInstructions(editorClient, sessionA, { subscriptionId: id, instructions: "should not write", expectedRevision: 0 }), /subscription not found/);
      }
      assert.equal(writesSince(mark).length, 0);
      assert.equal(ec.subscriptions.find((row) => row.id === "sub-foreign")!.instructions, undefined);
      const moved = ec.subscriptions.find((row) => row.id === "sub-detail")!;
      moved.consumer_id = consumerB;
      mark = ec.requests.length;
      try {
        await assert.rejects(() => setInstructions(editorClient, sessionA, { subscriptionId: "sub-detail", instructions: "moved write", expectedRevision: 4 }), /subscription not found/);
      } finally {
        moved.consumer_id = consumerA;
      }
      assert.equal(writesSince(mark).length, 0);
      assert.equal(moved.instructions, "");

      // Invalid drafts are refused server-side before any upstream call and never echo the body.
      const draftSentinel = "DRAFT_SENTINEL_NEVER_ECHO";
      const invalidCalls = [
        { args: { subscriptionId: "sub-detail", instructions: draftSentinel + "😀".repeat(16001), expectedRevision: 4 }, label: "over 16000 code points" },
        { args: { subscriptionId: "sub-detail", instructions: "😀".repeat(16001), expectedRevision: 4 }, label: "over 16000 astral code points" },
        { args: { subscriptionId: "sub-detail", instructions: draftSentinel + "\u0000tail", expectedRevision: 4 }, label: "NUL" },
        { args: { subscriptionId: "sub-detail", instructions: null, expectedRevision: 4 }, label: "null instructions" },
        { args: { subscriptionId: "sub-detail", instructions: draftSentinel, expectedRevision: -1 }, label: "negative revision" },
        { args: { subscriptionId: "sub-detail", instructions: draftSentinel, expectedRevision: 1.5 }, label: "fractional revision" },
        { args: { subscriptionId: "sub-detail", instructions: draftSentinel, expectedRevision: "4" }, label: "string revision" },
        { args: { subscriptionId: "sub-detail", instructions: draftSentinel, expectedRevision: Number.MAX_SAFE_INTEGER + 1 }, label: "unsafe revision" },
        { args: { subscriptionId: "sub-detail", instructions: draftSentinel }, label: "missing revision" },
        { args: { subscriptionId: "sub-detail", expectedRevision: 4 }, label: "missing instructions" },
        { args: { subscriptionId: "sub-detail", instructions: draftSentinel, expectedRevision: 4, enabled: true }, label: "mixed enabled" },
        { args: { subscriptionId: "sub-detail", instructions: draftSentinel, expectedRevision: 4, extra: true }, label: "unknown field" },
      ];
      for (const { args, label } of invalidCalls) {
        mark = ec.requests.length;
        await assert.rejects(
          () => setInstructions(editorClient, sessionA, args),
          (error: any) => {
            assert.equal(String(error?.message).includes(draftSentinel), false, `${label}: error must not echo the draft`);
            assert.equal(String(error?.message).includes("😀"), false, `${label}: error must not echo emoji`);
            return true;
          },
          label,
        );
        assert.equal(writesSince(mark).length, 0, `${label}: no upstream write`);
      }
      assert.equal(target.instructions, "");
      assert.equal(target.instructions_revision, 4);

      // Exactly 16000 Unicode code points (astral code points count once) is accepted.
      mark = ec.requests.length;
      const maxText = "😀".repeat(16000);
      const maxSaved = await setInstructions(editorClient, sessionA, { subscriptionId: "sub-detail", instructions: maxText, expectedRevision: 4 });
      assert.deepEqual(maxSaved, {
        status: "saved",
        instructions: { text: maxText, revision: 5, updatedAt: ec.instructionNow, updatedBy: "receiver" },
      });
      writes = writesSince(mark);
      assert.equal(writes.length, 1);
      assert.deepEqual(writes[0]!.body, { instructions: maxText, expected_revision: 4 });

      // A stale revision returns conflict without partial writes or automatic retries.
      target.instructions = "written elsewhere";
      target.instructions_revision = 6;
      target.instructions_updated_at = "2027-01-01T10:00:00Z";
      target.instructions_updated_by = "mcp";
      mark = ec.requests.length;
      const conflict = await setInstructions(editorClient, sessionA, { subscriptionId: "sub-detail", instructions: "stale draft", expectedRevision: 5 });
      assert.deepEqual(conflict, { status: "conflict" });
      writes = writesSince(mark);
      assert.equal(writes.length, 1, "a conflict is not retried automatically");
      assert.deepEqual(writes[0]!.body, { instructions: "stale draft", expected_revision: 5 });
      assert.equal(target.instructions, "written elsewhere");
      assert.equal(target.instructions_revision, 6);
      assert.equal(JSON.stringify(conflict).includes("stale draft"), false);
      assert.equal(JSON.stringify(conflict).includes("written elsewhere"), false);
      const merged = await setInstructions(editorClient, sessionA, { subscriptionId: "sub-detail", instructions: "stale draft", expectedRevision: 6 });
      assert.deepEqual(merged, { status: "saved", instructions: { text: "stale draft", revision: 7, updatedAt: ec.instructionNow, updatedBy: "receiver" } });

      // The conflict marker also accepts the bare problem type; other 409 problems stay safe errors.
      ec.fail.set("PATCH /api/v1/receiver/subscriptions/sub-detail", { status: 409, body: { status: 409, title: "Conflict", type: "instructions_conflict" } });
      try {
        const conflictType = await setInstructions(editorClient, sessionA, { subscriptionId: "sub-detail", instructions: "variant draft", expectedRevision: 7 });
        assert.deepEqual(conflictType, { status: "conflict" });
      } finally {
        ec.fail.delete("PATCH /api/v1/receiver/subscriptions/sub-detail");
      }
      ec.fail.set("PATCH /api/v1/receiver/subscriptions/sub-detail", {
        status: 409,
        body: { status: 409, title: "Other conflict", type: "about:blank#lease_conflict", code: "lease_conflict", detail: `${draftSentinel} upstream` },
      });
      try {
        await assert.rejects(
          () => setInstructions(editorClient, sessionA, { subscriptionId: "sub-detail", instructions: draftSentinel, expectedRevision: 7 }),
          (error: any) => {
            assert.match(String(error?.message), /HTTP 409/);
            assert.equal(String(error?.message).includes(draftSentinel), false);
            return true;
          },
        );
      } finally {
        ec.fail.delete("PATCH /api/v1/receiver/subscriptions/sub-detail");
      }

      // Upstream failures stay safe and leave the subscription unchanged.
      mark = ec.requests.length;
      const tokenBeforeFailure = latestReceiver(consumerA).token;
      ec.fail.set("PATCH /api/v1/receiver/subscriptions/sub-detail", {
        status: 502,
        body: { detail: `raw upstream ${draftSentinel} ${tokenBeforeFailure}` },
      });
      try {
        await assert.rejects(
          () => setInstructions(editorClient, sessionA, { subscriptionId: "sub-detail", instructions: draftSentinel, expectedRevision: 7 }),
          (error: any) => {
            assert.match(String(error?.message), /HTTP 502/);
            assert.equal(String(error?.message).includes(draftSentinel), false);
            assert.equal(String(error?.message).includes(tokenBeforeFailure), false);
            return true;
          },
        );
      } finally {
        ec.fail.delete("PATCH /api/v1/receiver/subscriptions/sub-detail");
      }
      assert.equal(target.instructions, "stale draft");
      assert.equal(target.instructions_revision, 7);

      // A 401 during an instruction write marks the binding revoked like other receiver writes.
      ec.fail.set("PATCH /api/v1/receiver/subscriptions/sub-detail", { status: 401, body: { detail: `revoked ${tokenBeforeFailure}` } });
      try {
        await assert.rejects(
          () => setInstructions(editorClient, sessionA, { subscriptionId: "sub-detail", instructions: draftSentinel, expectedRevision: 7 }),
          /HTTP 401/,
        );
      } finally {
        ec.fail.delete("PATCH /api/v1/receiver/subscriptions/sub-detail");
      }
      const revoked = await listOf(editorClient, sessionA);
      assert.equal(revoked.connection.state, "revoked");
      assert.equal(revoked.configured, false);
      assert.deepEqual(revoked.items, []);
      assertNoSecret(revoked, [tokenBeforeFailure], "revoked after instruction write");
      const relink = issueLink(consumerA, `pi-roam-${sessionA}`);
      const repaired = await connectOf(editorClient, sessionA, relink.url);
      assert.equal(repaired.state, "active");
      const afterRepair = await listOf(editorClient, sessionA);
      assert.equal(afterRepair.configured, true);
      assert.equal(afterRepair.connection.state, "active");
      assert.equal(ec.subscriptions.find((row) => row.id === "sub-detail")!.instructions, "stale draft");
    });

    await t.test("keeps an active binding across a plugin restart and rejects a failed pairing without breaking it", async () => {
      seedDetailFixtures();
      const tokenA = latestReceiver(consumerA).token;
      const pairCalls = ec.requests.filter((r) => r.path === "/api/v1/receiver/pair").length;
      const beforeSnapshot = await listOf(editorClient, sessionA);
      assert.equal(beforeSnapshot.connection.state, "active");
      assert.equal(beforeSnapshot.consumerId, consumerA);

      const restarted = await host!.restart(ctx);
      host = restarted;
      const boss2 = await owner(restarted, ctx);
      ownerClient = await restarted.client(boss2, ctx);
      const editorA2 = await person(restarted, { name: "Editor A Restarted", in: [sessionA], role: "editor" }, ctx);
      const readerA2 = await person(restarted, { name: "Reader A Restarted", in: [sessionA], role: "viewer" }, ctx);
      const editorB2 = await person(restarted, { name: "Editor B Restarted", in: [sessionB], role: "editor" }, ctx);
      editorClient = await restarted.client(editorA2, ctx);
      readerClient = await restarted.client(readerA2, ctx);
      editorBClient = await restarted.client(editorB2, ctx);

      const mark = ec.requests.length;
      const afterRestart = await listOf(editorClient, sessionA);
      assert.equal(afterRestart.configured, true);
      assert.equal(afterRestart.connection.state, "active");
      assert.equal(afterRestart.consumerId, consumerA);
      assert.equal(afterRestart.connection.connectionId, beforeSnapshot.connection.connectionId);
      assert.equal(afterRestart.items.length, 6);
      assert.equal(ec.requests.filter((r) => r.path === "/api/v1/receiver/pair").length, pairCalls, "restart reuses the stored binding without pairing again");
      const restartedRequests = ec.requests.slice(mark).filter((r) => r.path !== "/api/v1/receiver/stream");
      assert.ok(restartedRequests.length > 0);
      assert.ok(restartedRequests.every((r) => r.authorization === `Bearer ${tokenA}`), "the stored Vault token is reused after restart");
      assertNoSecret(afterRestart, [tokenA, EC_KEY, GH_KEY], "restarted snapshot");

      // A failed pairing attempt (expired or unknown link) leaves the existing binding and token intact.
      const markFailure = ec.requests.length;
      await assert.rejects(
        () => connectOf(editorClient, sessionA, `${ecUrl}/connect#expired-link-secret`),
        (error: any) => {
          assert.match(String(error?.message), /pairing failed/);
          assert.equal(String(error?.message).includes("expired-link-secret"), false);
          return true;
        },
      );
      assert.equal(ec.requests.slice(markFailure).filter((r) => r.path === "/api/v1/receiver/pair").length, 1);
      const afterFailure = await listOf(editorClient, sessionA);
      assert.equal(afterFailure.consumerId, consumerA);
      assert.equal(afterFailure.connection.connectionId, beforeSnapshot.connection.connectionId);
      assert.equal(afterFailure.items.length, 6);
    });

    await t.test("revocation stops receiving and retrying; a new link pairs the same session again", async () => {
      seedDetailFixtures();
      const oldReceiver = latestReceiver(consumerA);
      revokeConsumer(consumerA);

      const revokedSnapshot = await listOf(editorClient, sessionA);
      assert.equal(revokedSnapshot.configured, false);
      assert.equal(revokedSnapshot.canEdit, true);
      assert.equal(revokedSnapshot.stream, "unknown");
      assert.equal(revokedSnapshot.connection.state, "revoked");
      assert.equal(revokedSnapshot.connection.consumerId, consumerA);
      assert.equal(revokedSnapshot.connection.connectionId, oldReceiver.connectionId);
      assert.deepEqual(revokedSnapshot.items, []);
      assertNoSecret(revokedSnapshot, [oldReceiver.token, EC_KEY, GH_KEY], "revoked snapshot");

      // Once revoked, the plugin makes no further receiver requests for that binding.
      const mark = ec.requests.length;
      const again = await listOf(editorClient, sessionA);
      assert.equal(again.connection.state, "revoked");
      assert.equal(ec.requests.length, mark, "revoked bindings never retry Event Center");
      await assert.rejects(() => field(editorClient, sessionA, (remote) => remote.detail({ subscriptionId: "sub-detail" }, ctx)), /subscription not found/);
      assert.equal(ec.requests.length, mark);

      // Rebinding uses a fresh link and the new token only.
      const linkNew = issueLink(consumerA, `pi-roam-${sessionA}`);
      const rebound = await connectOf(editorClient, sessionA, linkNew.url);
      assert.equal(rebound.state, "active");
      assert.equal(rebound.consumerId, consumerA);
      assert.equal(rebound.connectionId, linkNew.connectionId);
      const markNew = ec.requests.length;
      const afterRebind = await listOf(readerClient, sessionA);
      assert.equal(afterRebind.configured, true);
      assert.equal(afterRebind.connection.state, "active");
      assert.equal(afterRebind.consumerId, consumerA);
      assert.equal(afterRebind.items.length, 6);
      const newRequests = ec.requests.slice(markNew).filter((r) => r.path !== "/api/v1/receiver/stream");
      assert.ok(newRequests.length > 0);
      assert.ok(newRequests.every((r) => r.authorization === `Bearer ${linkNew.token}`), "the old revoked token is never reused");
      assertNoSecret(afterRebind, [linkNew.token, oldReceiver.token], "rebound snapshot");

      // Revocation mid-request is handled: a 401 from the receiver marks the binding revoked and returns revoked state.
      const current = latestReceiver(consumerA);
      ec.fail.set("GET /api/v1/receiver", { status: 401, body: { detail: `revoked ${current.token}` } });
      try {
        const midRevoke = await listOf(editorClient, sessionA);
        assert.equal(midRevoke.connection.state, "revoked");
        assert.equal(midRevoke.configured, false);
        assert.deepEqual(midRevoke.items, []);
      } finally {
        ec.fail.delete("GET /api/v1/receiver");
      }
      const afterMid = ec.requests.length;
      assert.equal((await listOf(editorClient, sessionA)).connection.state, "revoked");
      assert.equal(ec.requests.length, afterMid, "a 401 marks revoked and does not retry");
    });

    await t.test("disconnect removes the local binding and Vault reference without touching Event Center resources", async () => {
      // Re-pair A after the revoked state of the previous test.
      const linkFinal = issueLink(consumerA, `pi-roam-${sessionA}`);
      const paired = await connectOf(editorClient, sessionA, linkFinal.url);
      assert.equal(paired.state, "active");
      const snapshotBefore = await listOf(editorClient, sessionA);
      assert.equal(snapshotBefore.configured, true);
      const tokenNow = latestReceiver(consumerA).token;

      const mark = ec.requests.length;
      const disconnected = await disconnectOf(editorClient, sessionA);
      assert.equal(disconnected.state, "unpaired");
      assert.deepEqual(Object.keys(disconnected), ["state"]);
      // Disconnect is local: no Event Center request, no subscription/source change.
      assert.equal(ec.requests.length, mark, "disconnect calls no management or receiver API");
      const snapshotAfter = await listOf(editorClient, sessionA);
      assert.deepEqual(snapshotAfter, { configured: false, canEdit: true, stream: "unknown", connection: { state: "unpaired" }, items: [] });
      assert.equal(ec.subscriptions.filter((row) => row.consumer_id === consumerA).length, 6, "disconnect keeps subscriptions on the Consumer");
      assert.equal(ec.subscriptions.some((row) => row.id === "sub-foreign" && row.consumer_id === consumerB), true, "other sessions' subscriptions are unchanged");
      assert.equal(ec.requests.length, mark, "unpaired reads make no receiver requests");

      // The local Vault reference is gone: the token no longer appears in the data directory.
      for (const file of files(host!.dataDir)) {
        assert.equal(readFileSync(file).includes(Buffer.from(tokenNow)), false, "disconnected token is removed from Vault");
      }

      // The used link cannot be reused; a new link pairs the session again.
      await assert.rejects(() => connectOf(editorClient, sessionA, linkFinal.url), /pairing failed/);
      const linkAgain = issueLink(consumerA, `pi-roam-${sessionA}`);
      const pairedAgain = await connectOf(readerClient, sessionA, linkAgain.url).then(
        () => undefined,
        (error: any) => error,
      );
      assert.match(String(pairedAgain?.message), /editor access/);
      assert.equal((await connectOf(editorClient, sessionA, linkAgain.url)).state, "active");
      const finalSnapshot = await listOf(editorClient, sessionA);
      assert.equal(finalSnapshot.configured, true);
      assert.equal(finalSnapshot.connection.consumerId, consumerA);
    });

    await t.test("only receiver endpoints were ever contacted and no credential leaked", async () => {
      assert.ok(ec.requests.length > 0);
      for (const request of ec.requests) {
        const allowed = request.path === "/api/v1/receiver/pair" || request.path === "/api/v1/receiver" || request.path.startsWith("/api/v1/receiver/");
        assert.ok(allowed, "unexpected upstream path " + request.path);
        assert.equal(request.query.includes("consumer_id"), false, "receiver API never takes consumer_id");
      }
      assert.equal(ec.requests.some((r) => r.authorization?.includes(EC_KEY) || r.authorization?.includes(GH_KEY)), false);
    });
  } finally {
    settings?.release?.();
    await host?.close(ctx).catch(() => {});
    for (const response of ec.streams.keys()) response.end();
    await new Promise<void>((resolve) => ecServer.close(() => resolve()));
    for (const [key, value] of Object.entries({
      EVENT_CENTER_URL: savedEnv.url, EVENT_CENTER_ADMIN_KEY: savedEnv.admin, EVENT_CENTER_GITHUB_API_URL: savedEnv.ghUrl,
      EVENT_CENTER_GITHUB_TOKEN: savedEnv.ghToken, EVENT_CENTER_SESSION: savedEnv.ghSession, EVENT_CENTER_CONSUMER_ID: savedEnv.ghConsumer,
      EVENT_CENTER_CONSUMER_KEY: savedEnv.consumerKey, EVENT_CENTER_TRANSPORT: savedEnv.transport,
    })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
