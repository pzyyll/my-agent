// Isolated in-process stand-in for the Event Center Receiver API (and its one-time pairing exchange). It speaks only
// HTTP on 127.0.0.1 and never touches a database or a live service. Every request is recorded for assertions.
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

export type FixtureRequest = { method: string; path: string; query: string; auth: string | undefined; body: any };
export type FixtureConnection = {
  connectionId: string;
  consumerId: string;
  name: string;
  token: string;
  status: "active" | "revoked";
  disabled?: boolean;
  code?: string;
  codeUsed?: boolean;
  expired?: boolean;
};
export type FixtureSubscription = {
  id: string;
  consumer_id: string;
  title: string;
  instructions: string;
  instructions_revision: number;
};
export const DEFAULT_SUBSCRIPTION_ID = "00000000-0000-4000-8000-000000000001";

export type FixtureDelivery = {
  id: string;
  subscription_id: string;
  consumer_id: string;
  event_id: string;
  event: any;
  status: "pending" | "leased" | "retry" | "acknowledged" | "dead_letter";
  leaseToken?: string;
  attempt_count: number;
  ack_attempts?: number;
  max_attempts: number;
  acked_at?: string;
  last_error?: string;
  created_at: string;
  updated_at: string;
};

function json(res: ServerResponse, status: number, value?: unknown) {
  if (res.writableEnded) return;
  if (value === undefined) { res.writeHead(status); res.end(); return; }
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(value));
}

function problem(res: ServerResponse, status: number, detail: string) {
  json(res, status, { status, title: status === 401 ? "Unauthorized" : status === 404 ? "Not Found" : "Request failed", detail });
}

async function readBody(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : undefined;
}

export async function createReceiverFixture() {
  const state = {
    connections: [] as FixtureConnection[],
    deliveries: [] as FixtureDelivery[],
    requests: [] as FixtureRequest[],
    streams: new Map<string, Set<ServerResponse>>(),
    streamRequests: [] as { consumerId: string; auth: string | undefined; accepted: boolean }[],
    claimBodies: [] as any[],
    ackBodies: [] as any[],
    nackBodies: [] as any[],
    subscriptions: [] as FixtureSubscription[],
    legacyClaimSnapshot: false,
    omitClaimSubscriptionId: false,
    offline: false,
    ackFailures: 0,
    probeFailures: 0,
    failStreamOnce: false,
    seq: 0,
  };
  const consumerOf = (token: string | undefined): FixtureConnection | undefined => {
    const raw = (token ?? "").replace(/^Bearer\s+/i, "");
    const connection = state.connections.find((item) => item.token === raw);
    if (!connection || connection.status !== "active" || connection.disabled) return undefined;
    return connection;
  };
  const safeDelivery = (row: FixtureDelivery) => ({
    id: row.id, subscription_id: row.subscription_id, consumer_id: row.consumer_id, event_id: row.event_id,
    status: row.status, attempt_count: row.attempt_count, max_attempts: row.max_attempts,
    next_attempt_at: new Date().toISOString(), lease_expires_at: null, acked_at: row.acked_at ?? null,
    created_at: row.created_at, updated_at: row.updated_at,
  });
  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const method = req.method ?? "GET";
    let body: any;
    try { body = await readBody(req); } catch { return problem(res, 400, "invalid JSON"); }
    state.requests.push({ method, path: url.pathname, query: url.search, auth: req.headers.authorization, body });

    // Pairing exchange: no Authorization, one-time code only.
    if (method === "POST" && url.pathname === "/api/v1/receiver/pair") {
      if (body === null || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some((key) => key !== "code") || typeof body.code !== "string") {
        return problem(res, 400, "invalid pairing request");
      }
      const connection = state.connections.find((item) => item.code === body.code);
      if (!connection || connection.codeUsed || connection.expired) return problem(res, 400, "invalid or expired pairing code");
      if (connection.disabled) return problem(res, 403, "consumer disabled");
      connection.codeUsed = true;
      return json(res, 200, { connection_id: connection.connectionId, consumer_id: connection.consumerId, token: connection.token });
    }

    if (!url.pathname.startsWith("/api/v1/receiver")) return problem(res, 404, "not found");
    const connection = consumerOf(req.headers.authorization);
    if (!connection) return problem(res, 401, "unauthorized");

    if (method === "GET" && url.pathname === "/api/v1/receiver/stream") {
      state.streamRequests.push({ consumerId: connection.consumerId, auth: req.headers.authorization, accepted: true });
      if (state.offline) {
        res.writeHead(503, { "Content-Type": "application/problem+json", "Retry-After": "0.05" });
        res.end(JSON.stringify({ status: 503, title: "Service Unavailable" }));
        return;
      }
      if (state.failStreamOnce) {
        state.failStreamOnce = false;
        res.writeHead(503, { "Content-Type": "application/problem+json", "Retry-After": "0.05" });
        res.end(JSON.stringify({ status: 503, title: "Service Unavailable" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store, no-transform" });
      res.write(": connected\n\n");
      let set = state.streams.get(connection.consumerId);
      if (!set) { set = new Set(); state.streams.set(connection.consumerId, set); }
      set.add(res);
      const cleanup = () => { set!.delete(res); };
      req.on("close", cleanup);
      res.on("close", cleanup);
      return;
    }

    if (state.offline) {
      res.writeHead(503, { "Content-Type": "application/problem+json" });
      res.end(JSON.stringify({ status: 503, title: "Service Unavailable" }));
      return;
    }

    if (method === "GET" && url.pathname === "/api/v1/receiver") {
      if (state.probeFailures > 0) {
        state.probeFailures--;
        return problem(res, 503, "receiver lookup temporarily unavailable");
      }
      return json(res, 200, { connection_id: connection.connectionId, consumer_id: connection.consumerId, name: connection.name, status: "active" });
    }
    if (method === "GET" && url.pathname === "/api/v1/receiver/subscriptions") {
      return json(res, 200, { items: state.subscriptions.filter((row) => row.consumer_id === connection.consumerId) });
    }
    if (method === "POST" && url.pathname === "/api/v1/receiver/claim") {
      state.claimBodies.push(body ?? {});
      if (body && typeof body === "object") {
        const keys = Object.keys(body);
        if (keys.some((key) => key !== "limit" && key !== "wait_seconds")) return problem(res, 400, "unknown claim field");
      }
      const limit = Number.isInteger(body?.limit) ? Math.min(10, Math.max(1, body.limit)) : 10;
      const items = state.deliveries
        .filter((row) => row.consumer_id === connection.consumerId && (row.status === "pending" || row.status === "retry"))
        .slice(0, limit)
        .map((row) => {
          row.status = "leased";
          row.leaseToken = `lease-${++state.seq}-${randomUUID().slice(0, 6)}`;
          row.updated_at = new Date().toISOString();
          const subscription = state.subscriptions.find(
            (item) => item.id === row.subscription_id && item.consumer_id === connection.consumerId,
          );
          const snapshot = state.legacyClaimSnapshot
            ? {}
            : {
                ...(state.omitClaimSubscriptionId ? {} : { subscription_id: row.subscription_id }),
                instructions: subscription?.instructions ?? "",
                instructions_revision: subscription?.instructions_revision ?? 0,
              };
          return {
            delivery_id: row.id,
            lease_token: row.leaseToken,
            lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
            event: row.event,
            ...snapshot,
          };
        });
      return json(res, 200, { items });
    }
    const ack = /^\/api\/v1\/receiver\/deliveries\/([^/]+)\/ack$/.exec(url.pathname);
    if (method === "POST" && ack) {
      state.ackBodies.push({ id: decodeURIComponent(ack[1]!), ...(body ?? {}) });
      const ackRow = state.deliveries.find((item) => item.id === decodeURIComponent(ack[1]!));
      if (ackRow) ackRow.ack_attempts = (ackRow.ack_attempts ?? 0) + 1;
      if (state.ackFailures > 0) {
        state.ackFailures--;
        return problem(res, 503, "ack temporarily unavailable");
      }
      const row = state.deliveries.find((item) => item.id === decodeURIComponent(ack[1]!));
      if (!row) return problem(res, 404, "not found");
      if (row.consumer_id !== connection.consumerId || row.status !== "leased" || row.leaseToken !== body?.lease_token) {
        return problem(res, 409, "lease conflict");
      }
      if (body && Object.keys(body).some((key) => key !== "lease_token")) return problem(res, 400, "unknown ack field");
      row.status = "acknowledged";
      row.acked_at = new Date().toISOString();
      row.updated_at = row.acked_at;
      return json(res, 200, safeDelivery(row));
    }
    const nack = /^\/api\/v1\/receiver\/deliveries\/([^/]+)\/nack$/.exec(url.pathname);
    if (method === "POST" && nack) {
      state.nackBodies.push({ id: decodeURIComponent(nack[1]!), ...(body ?? {}) });
      const row = state.deliveries.find((item) => item.id === decodeURIComponent(nack[1]!));
      if (!row) return problem(res, 404, "not found");
      if (row.consumer_id !== connection.consumerId || row.status !== "leased" || row.leaseToken !== body?.lease_token) {
        return problem(res, 409, "lease conflict");
      }
      if (body && Object.keys(body).some((key) => key !== "lease_token" && key !== "error")) return problem(res, 400, "unknown nack field");
      row.status = "retry";
      row.attempt_count += 1;
      row.last_error = typeof body?.error === "string" ? body.error : null;
      row.leaseToken = undefined;
      row.updated_at = new Date().toISOString();
      // Simulate the scheduler making the retried delivery available again shortly.
      const timer = setTimeout(() => emit(connection.consumerId), 60);
      timer.unref?.();
      return json(res, 200, safeDelivery(row));
    }
    return problem(res, 404, "not found");
  });

  function emit(consumerId: string) {
    const set = state.streams.get(consumerId);
    if (!set) return;
    for (const res of [...set]) {
      try { res.write("event: delivery.available\ndata: {}\n\n"); } catch { /* closed */ }
    }
  }
  function closeStreams(consumerId?: string) {
    for (const [id, set] of [...state.streams]) {
      if (consumerId !== undefined && id !== consumerId) continue;
      for (const res of [...set]) { try { res.end(); } catch { /* closed */ } }
      set.clear();
    }
  }
  function openStreams(consumerId: string): number {
    return state.streams.get(consumerId)?.size ?? 0;
  }
  function addConnection(options: { connectionId?: string; consumerId?: string; name?: string; code?: string } = {}): FixtureConnection {
    const connection: FixtureConnection = {
      connectionId: options.connectionId ?? randomUUID(),
      consumerId: options.consumerId ?? randomUUID(),
      name: options.name ?? "Pi test consumer",
      token: `rcv_${randomUUID().replace(/-/g, "")}`,
      status: "active",
      code: options.code ?? `code_${randomUUID().replace(/-/g, "")}`,
    };
    state.connections.push(connection);
    return connection;
  }
  function linkFor(connection: FixtureConnection, base = baseUrl()): string {
    return `${base}/connect#${connection.code}`;
  }
  function issueConnection(options: { connectionId?: string; consumerId?: string; name?: string; code?: string } = {}) {
    const connection = addConnection(options);
    return { connection, link: linkFor(connection), consumerId: connection.consumerId, connectionId: connection.connectionId, token: connection.token };
  }
  function revokeConnection(connectionId: string) {
    for (const connection of state.connections) {
      if (connection.connectionId !== connectionId) continue;
      connection.status = "revoked";
      closeStreams(connection.consumerId);
    }
  }
  function addDelivery(consumerId: string, eventId: string, type: string, payload: Record<string, unknown>, options: { subscriptionId?: string; event?: Record<string, unknown> } = {}): FixtureDelivery {
    const now = new Date().toISOString();
    const subscriptionId = options.subscriptionId ?? DEFAULT_SUBSCRIPTION_ID;
    const existing = state.deliveries.find((item) => item.subscription_id === subscriptionId && item.event_id === eventId);
    if (existing) return existing;
    const row: FixtureDelivery = {
      id: randomUUID(),
      subscription_id: subscriptionId,
      consumer_id: consumerId,
      event_id: eventId,
      event: {
        id: eventId, source_id: "00000000-0000-4000-8000-000000000002", external_id: eventId, type,
        subject: "issue/1", occurred_at: "2026-12-28T08:00:00Z", payload, received_at: "2026-12-28T08:00:01Z",
        duplicate_count: 0, cloudevent: {}, ...(options.event ?? {}),
      },
      status: "pending", attempt_count: 0, max_attempts: 5, created_at: now, updated_at: now,
    };
    state.deliveries.push(row);
    return row;
  }
  // Upsert one subscription snapshot used by later claims; edits between deliveries take effect on the next claim.
  function putSubscription(options: { id?: string; consumerId: string; title?: string; instructions?: string; instructionsRevision?: number }): FixtureSubscription {
    const id = options.id ?? DEFAULT_SUBSCRIPTION_ID;
    let row = state.subscriptions.find((item) => item.id === id);
    if (!row) {
      row = { id, consumer_id: options.consumerId, title: options.title ?? `Subscription ${id}`, instructions: "", instructions_revision: 0 };
      state.subscriptions.push(row);
    }
    row.consumer_id = options.consumerId;
    if (options.title !== undefined) row.title = options.title;
    if (options.instructions !== undefined) row.instructions = options.instructions;
    if (options.instructionsRevision !== undefined) row.instructions_revision = options.instructionsRevision;
    return row;
  }
  // Technical replay reuses the same delivery record and delivery_id, returning it to pending.
  function replayDelivery(deliveryId: string): FixtureDelivery {
    const row = state.deliveries.find((item) => item.id === deliveryId);
    if (!row) throw new Error("fixture: unknown delivery " + deliveryId);
    row.status = "pending";
    row.leaseToken = undefined;
    row.acked_at = undefined;
    row.updated_at = new Date().toISOString();
    return row;
  }
  let url = "";
  async function listen(): Promise<string> {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    if (!address || typeof address !== "object") throw new Error("fixture did not bind");
    url = `http://127.0.0.1:${address.port}`;
    return url;
  }
  function baseUrl(): string { return url; }
  async function close() {
    closeStreams();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  return { state, server, listen, baseUrl, close, issueConnection, addConnection, linkFor, revokeConnection, addDelivery, putSubscription, replayDelivery, emit, closeStreams, openStreams };
}
export type ReceiverFixture = Awaited<ReturnType<typeof createReceiverFixture>>;
