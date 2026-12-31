import { describe, expect, test } from "bun:test";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { EventCenterClient, EventConsumer } from "../src/index.ts";

type ClaimBody = { consumer_id?: string; limit?: number; wait_seconds?: number };
type AckBody = { consumer_id?: string; lease_token?: string };
type NackBody = { consumer_id?: string; lease_token?: string; error?: string };

type MockSSEHandler = {
  url: string;
  claims: ClaimBody[];
  streamRequests: number;
  streamConsumerIds: string[];
  acks: string[];
  ackBodies: Array<{ id: string; body: AckBody }>;
  nacks: string[];
  nackBodies: Array<{ id: string; body: NackBody }>;
  send: (chunk: string | Uint8Array) => void;
  closeStream: () => void;
  close: () => Promise<void>;
  setOnStream: (fn: (req: IncomingMessage, res: ServerResponse) => void) => void;
  setOnClaim: (fn: (body: ClaimBody, req: IncomingMessage, res: ServerResponse) => void) => void;
};

async function startMockServer(): Promise<MockSSEHandler> {
  const claims: ClaimBody[] = [];
  const streamConsumerIds: string[] = [];
  const acks: string[] = [];
  const ackBodies: Array<{ id: string; body: AckBody }> = [];
  const nacks: string[] = [];
  const nackBodies: Array<{ id: string; body: NackBody }> = [];
  const activeRes = new Set<ServerResponse>();
  let streamRequests = 0;

  const missingConsumer = (res: ServerResponse) => {
    res.writeHead(400, { "Content-Type": "application/problem+json" });
    res.end(JSON.stringify({ status: 400, detail: "consumer_id is required" }));
  };
  let onStream: (req: IncomingMessage, res: ServerResponse) => void = (_req, res) => {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-store, no-transform",
    });
    res.write(": connected\n\n");
  };

  let onClaim: (body: ClaimBody, req: IncomingMessage, res: ServerResponse) => void = (_body, _req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ items: [] }));
  };

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/api/v1/deliveries/stream") {
      streamRequests++;
      const consumerId = url.searchParams.get("consumer_id") ?? "";
      streamConsumerIds.push(consumerId);
      if (!consumerId) {
        missingConsumer(res);
        return;
      }
      activeRes.add(res);
      res.on("close", () => activeRes.delete(res));
      onStream(req, res);
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.from(c)));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? JSON.parse(raw) : {};
      if (req.method === "POST" && url.pathname === "/api/v1/deliveries/claim") {
        claims.push(body);
        if (typeof body.consumer_id !== "string" || !body.consumer_id) {
          missingConsumer(res);
          return;
        }
        onClaim(body, req, res);
        return;
      }
      if (req.method === "POST" && url.pathname.endsWith("/ack")) {
        const id = url.pathname.split("/")[4]!;
        ackBodies.push({ id, body });
        if (typeof body.consumer_id !== "string" || !body.consumer_id) {
          missingConsumer(res);
          return;
        }
        acks.push(id);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id, status: "acknowledged" }));
        return;
      }
      if (req.method === "POST" && url.pathname.endsWith("/nack")) {
        const id = url.pathname.split("/")[4]!;
        nackBodies.push({ id, body });
        if (typeof body.consumer_id !== "string" || !body.consumer_id) {
          missingConsumer(res);
          return;
        }
        nacks.push(id);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id, status: "retry" }));
        return;
      }
      res.writeHead(404, { "Content-Type": "application/problem+json" });
      res.end(JSON.stringify({ status: 404, detail: "not found" }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("failed to bind mock server");

  return {
    url: `http://127.0.0.1:${addr.port}`,
    claims,
    get streamRequests() {
      return streamRequests;
    },
    streamConsumerIds,
    acks,
    ackBodies,
    nacks,
    nackBodies,
    send(chunk) {
      for (const r of activeRes) r.write(chunk);
    },
    closeStream() {
      for (const r of activeRes) {
        r.end();
        activeRes.delete(r);
      }
    },
    async close() {
      for (const r of activeRes) r.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
    setOnStream(fn) {
      onStream = fn;
    },
    setOnClaim(fn) {
      onClaim = fn;
    },
  };
}

function makeDelivery(id: string) {
  return {
    delivery_id: id,
    lease_token: `tok-${id}`,
    lease_expires_at: new Date(Date.now() + 30_000).toISOString(),
    event: {
      id: `evt-${id}`,
      source_id: "src-1",
      external_id: `ext-${id}`,
      type: "custom.ping",
      payload: { ok: true },
      occurred_at: new Date().toISOString(),
      received_at: new Date().toISOString(),
      cloudevent: {
        specversion: "1.0" as const,
        id: `evt-${id}`,
        source: "urn:test",
        type: "custom.ping",
        time: new Date().toISOString(),
        datacontenttype: "application/json" as const,
        data: { ok: true },
      },
    },
  };
}

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("timed out waiting for condition");
    await delay(10);
  }
}

describe("Event Center SDK SSE stream", () => {
  test("makes zero idle claims across heartbeats before first hint", async () => {
    const srv = await startMockServer();
    const ac = new AbortController();
    try {
      const client = new EventCenterClient({ baseUrl: srv.url, apiKey: "ec_test", consumerId: "cons-1" });
      const consumer = new EventConsumer({
        client,
        onEvent: async () => {},
        signal: ac.signal,
        backoffBaseMs: 20,
      });
      const runP = consumer.run();
      await delay(120);
      srv.send(": ping\n\n");
      await delay(120);
      expect(srv.streamRequests).toBeGreaterThanOrEqual(1);
      expect(srv.streamConsumerIds.length).toBeGreaterThanOrEqual(1);
      expect(srv.streamConsumerIds.every((id) => id === "cons-1")).toBe(true);
      expect(srv.claims.length).toBe(0);
      ac.abort();
      await runP;
    } finally {
      ac.abort();
      await srv.close();
    }
  });

  test("parses split UTF-8, CRLF, comments, multiline data and rejects oversized frames", async () => {
    const srv = await startMockServer();
    const ac = new AbortController();
    try {
      const client = new EventCenterClient({ baseUrl: srv.url, apiKey: "ec_test", consumerId: "cons-1" });
      const received: Array<{ event: string; data: string }> = [];
      const watch = (client as unknown as {
        watchAvailability: (signal: AbortSignal, opts?: { maxFrameBytes?: number }) => AsyncIterable<{ event: string; data: string }>;
      }).watchAvailability(ac.signal, { maxFrameBytes: 128 });
      const readP = (async () => {
        for await (const frame of watch) {
          received.push(frame);
        }
      })();
      await delay(80);
      const utf8 = new TextEncoder().encode(": 中文注释\r\nevent: delivery.available\r\ndata: {\r\ndata: }\r\n\r\n");
      srv.send(utf8.subarray(0, 6));
      await delay(15);
      srv.send(utf8.subarray(6, 20));
      await delay(15);
      srv.send(utf8.subarray(20));
      await delay(80);
      expect(received).toEqual([{ event: "delivery.available", data: "{\n}" }]);
      ac.abort();
      await readP;

      // Oversized frame should terminate the iterator with an error.
      let oversizedErr: unknown = null;
      const ac2 = new AbortController();
      const watch2 = (client as unknown as {
        watchAvailability: (signal: AbortSignal, opts?: { maxFrameBytes?: number }) => AsyncIterable<{ event: string; data: string }>;
      }).watchAvailability(ac2.signal, { maxFrameBytes: 32 });
      const p2 = (async () => {
        try {
          for await (const _ of watch2) {
            // noop
          }
        } catch (err) {
          oversizedErr = err;
        }
      })();
      await delay(60);
      srv.send("event: delivery.available\ndata: " + "x".repeat(80) + "\n\n");
      await p2;
      ac2.abort();
      expect(oversizedErr).toBeTruthy();
    } finally {
      ac.abort();
      await srv.close();
    }
  });

  test("drains multiple batches with wait_seconds=0 and honors hint during final claim", async () => {
    const srv = await startMockServer();
    const ac = new AbortController();
    let callIdx = 0;
    const seen: string[] = [];
    srv.setOnClaim((body, _req, res) => {
      expect(body.wait_seconds).toBe(0);
      callIdx++;
      let items: ReturnType<typeof makeDelivery>[] = [];
      if (callIdx === 1) items = [makeDelivery("d1"), makeDelivery("d2")];
      else if (callIdx === 2) items = [makeDelivery("d3"), makeDelivery("d4")];
      else if (callIdx === 3) {
        // Hint arrives during the final short claim -> must trigger one more drain.
        srv.send("event: delivery.available\ndata: {}\n\n");
        items = [makeDelivery("d5")];
      } else if (callIdx === 4) {
        items = [makeDelivery("d6")];
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ items }));
    });
    try {
      const client = new EventCenterClient({ baseUrl: srv.url, apiKey: "ec_test", consumerId: "cons-1" });
      const consumer = new EventConsumer({
        client,
        limit: 2,
        signal: ac.signal,
        backoffBaseMs: 20,
        onEvent: async (_ev, d) => {
          seen.push(d.delivery_id);
        },
      });
      const runP = consumer.run();
      await delay(60);
      // Duplicate hints coalesce into a single drain loop.
      srv.send("event: delivery.available\ndata: {}\n\nevent: delivery.available\ndata: {}\n\n");
      await delay(250);
      expect(seen).toEqual(["d1", "d2", "d3", "d4", "d5", "d6"]);
      expect(srv.acks).toEqual(["d1", "d2", "d3", "d4", "d5", "d6"]);
      expect(srv.ackBodies).toEqual(["d1", "d2", "d3", "d4", "d5", "d6"].map((id) => ({ id, body: { lease_token: `tok-${id}`, consumer_id: "cons-1" } })));
      expect(srv.claims.length).toBe(4);
      expect(srv.claims.every((body) => body.consumer_id === "cons-1")).toBe(true);
      ac.abort();
      await runP;
    } finally {
      ac.abort();
      await srv.close();
    }
  });

  test("retries retained wake on transient claim failure, reconnects on 5xx/Retry-After, stops on 401/403 and 404", async () => {
    const srv = await startMockServer();
    let failClaimOnce = true;
    const seen: string[] = [];
    srv.setOnClaim((_body, _req, res) => {
      if (failClaimOnce) {
        failClaimOnce = false;
        res.writeHead(500, { "Content-Type": "application/problem+json" });
        res.end(JSON.stringify({ status: 500, detail: "boom" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ items: seen.length === 0 ? [makeDelivery("rec-1")] : [] }));
    });

    // 1. Transient claim failure retains wake and retries.
    const ac1 = new AbortController();
    try {
      const client = new EventCenterClient({ baseUrl: srv.url, apiKey: "ec_test", consumerId: "cons-1" });
      const consumer = new EventConsumer({
        client,
        signal: ac1.signal,
        backoffBaseMs: 25,
        onEvent: async (_ev, d) => { seen.push(d.delivery_id); },
      });
      const p1 = consumer.run();
      await delay(50);
      srv.send("event: delivery.available\ndata: {}\n\n");
      await delay(220);
      expect(seen).toEqual(["rec-1"]);
      expect(srv.claims.length).toBe(2);
      expect(srv.claims.every((body) => body.consumer_id === "cons-1")).toBe(true);
      ac1.abort();
      await p1;
    } finally {
      ac1.abort();
    }

    // 2. 429 with Retry-After reconnects after delay.
    let sCount = 0;
    const timestamps: number[] = [];
    srv.setOnStream((_req, res) => {
      sCount++;
      timestamps.push(Date.now());
      if (sCount === 1) {
        res.writeHead(429, { "Content-Type": "application/problem+json", "Retry-After": "1" });
        res.end(JSON.stringify({ status: 429, detail: "slow down" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(": connected\n\n");
    });
    const ac2 = new AbortController();
    const c2 = new EventConsumer({
      client: new EventCenterClient({ baseUrl: srv.url, apiKey: "ec_test", consumerId: "cons-1" }),
      signal: ac2.signal,
      backoffBaseMs: 20,
      onEvent: async () => {},
    });
    const p2 = c2.run();
    await delay(1150);
    ac2.abort();
    await p2;
    expect(sCount).toBeGreaterThanOrEqual(2);
    expect(timestamps[1]! - timestamps[0]!).toBeGreaterThanOrEqual(850);

    // 3. 401 stops without falling back to long polling.
    const claimsBefore401 = srv.claims.length;
    srv.setOnStream((_req, res) => {
      res.writeHead(401, { "Content-Type": "application/problem+json" });
      res.end(JSON.stringify({ status: 401, detail: "revoked" }));
    });
    const errs401: unknown[] = [];
    const c3 = new EventConsumer({
      client: new EventCenterClient({ baseUrl: srv.url, apiKey: "ec_bad", consumerId: "cons-1" }),
      onError: (e) => errs401.push(e),
      onEvent: async () => {},
    });
    await c3.run();
    expect(errs401.length).toBeGreaterThanOrEqual(1);
    expect(srv.claims.length).toBe(claimsBefore401);

    // 4. Unsupported 404 reports error without silently falling back to long polling.
    const claimsBefore404 = srv.claims.length;
    srv.setOnStream((_req, res) => {
      res.writeHead(404, { "Content-Type": "application/problem+json" });
      res.end(JSON.stringify({ status: 404, detail: "unsupported" }));
    });
    const errs404: unknown[] = [];
    const c4 = new EventConsumer({
      client: new EventCenterClient({ baseUrl: srv.url, apiKey: "ec_test", consumerId: "cons-1" }),
      onError: (e) => errs404.push(e),
      onEvent: async () => {},
    });
    await c4.run();
    expect(errs404.length).toBeGreaterThanOrEqual(1);
    expect(srv.claims.length).toBe(claimsBefore404);

    // 5. Explicit long-poll compatibility mode still claims immediately.
    const ac5 = new AbortController();
    const claimsBeforeLP = srv.claims.length;
    const c5 = new EventConsumer({
      client: new EventCenterClient({ baseUrl: srv.url, apiKey: "ec_test", consumerId: "cons-1" }),
      transport: "long-poll",
      waitSeconds: 0,
      backoffBaseMs: 30,
      signal: ac5.signal,
      onEvent: async () => {},
    } as never);
    const p5 = c5.run();
    await delay(60);
    ac5.abort();
    await p5;
    expect(srv.claims.length).toBeGreaterThan(claimsBeforeLP);

    await srv.close();
  });

  test("aborts hanging ACK and NACK requests promptly on shutdown", async () => {
    const hangResponses = new Set<ServerResponse>();
    let ackRequested = false;
    let nackRequested = false;
    let ackClosed = false;
    let nackClosed = false;
    let ackBody: any;
    let nackBody: any;
    let mode: "ack" | "nack" = "ack";
    let claimServed = false;
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/api/v1/deliveries/stream") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(": connected\n\nevent: delivery.available\ndata: {}\n\n");
        hangResponses.add(res);
        res.on("close", () => hangResponses.delete(res));
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(Buffer.from(c)));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        const body = raw ? JSON.parse(raw) : {};
        if (req.method === "POST" && url.pathname === "/api/v1/deliveries/claim") {
          res.writeHead(200, { "Content-Type": "application/json" });
          if (!claimServed) {
            claimServed = true;
            res.end(JSON.stringify({ items: [makeDelivery(mode === "ack" ? "hang-ack" : "hang-nack")] }));
          } else {
            res.end(JSON.stringify({ items: [] }));
          }
          return;
        }
        if (req.method === "POST" && url.pathname.endsWith("/ack")) {
          ackBody = body;
          ackRequested = true;
          hangResponses.add(res);
          res.on("close", () => { ackClosed = true; hangResponses.delete(res); });
          return;
        }
        if (req.method === "POST" && url.pathname.endsWith("/nack")) {
          nackBody = body;
          nackRequested = true;
          hangResponses.add(res);
          res.on("close", () => { nackClosed = true; hangResponses.delete(res); });
          return;
        }
        res.writeHead(404).end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("failed to bind");
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    try {
      // 1. Hanging ACK aborts promptly when consumer signal aborts.
      const acAck = new AbortController();
      const ackConsumer = new EventConsumer({
        client: new EventCenterClient({ baseUrl, apiKey: "ec_test", consumerId: "cons-1" }),
        signal: acAck.signal,
        backoffBaseMs: 20,
        onEvent: async () => {},
      });
      const ackRun = ackConsumer.run();
      for (let i = 0; i < 40 && !ackRequested; i++) await delay(20);
      expect(ackRequested).toBe(true);
      expect(ackBody).toEqual({ lease_token: "tok-hang-ack", consumer_id: "cons-1" });
      const t0 = Date.now();
      acAck.abort();
      const ackDone = await Promise.race([
        ackRun.then(() => "done"),
        delay(800).then(() => "timeout"),
      ]);
      expect(ackDone).toBe("done");
      expect(Date.now() - t0).toBeLessThan(800);
      await delay(50);
      expect(ackClosed).toBe(true);

      // 2. Hanging NACK aborts promptly when consumer signal aborts.
      mode = "nack";
      claimServed = false;
      const acNack = new AbortController();
      const nackConsumer = new EventConsumer({
        client: new EventCenterClient({ baseUrl, apiKey: "ec_test", consumerId: "cons-1" }),
        signal: acNack.signal,
        backoffBaseMs: 20,
        onEvent: async () => { throw new Error("refused"); },
      });
      const nackRun = nackConsumer.run();
      for (let i = 0; i < 40 && !nackRequested; i++) await delay(20);
      expect(nackRequested).toBe(true);
      expect(nackBody).toEqual({ lease_token: "tok-hang-nack", consumer_id: "cons-1", error: "refused" });
      const t1 = Date.now();
      acNack.abort();
      const nackDone = await Promise.race([
        nackRun.then(() => "done"),
        delay(800).then(() => "timeout"),
      ]);
      expect(nackDone).toBe("done");
      expect(Date.now() - t1).toBeLessThan(800);
      await delay(50);
      expect(nackClosed).toBe(true);
    } finally {
      for (const r of hangResponses) r.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("reports connecting and connected when the idle availability stream opens", async () => {
    const srv = await startMockServer();
    const ac = new AbortController();
    const states: string[] = [];
    try {
      const client = new EventCenterClient({ baseUrl: srv.url, apiKey: "ec_test", consumerId: "cons-1" });
      const consumer = new EventConsumer({
        client,
        signal: ac.signal,
        backoffBaseMs: 20,
        onEvent: async () => {},
        onState: (state) => states.push(state),
      });
      const runP = consumer.run();
      await waitFor(() => states.includes("connected"));
      expect(states).toEqual(["connecting", "connected"]);
      expect(srv.claims.length).toBe(0);
      ac.abort();
      await runP;
    } finally {
      ac.abort();
      await srv.close();
    }
  });

  test("reports disconnected without reconnecting on fatal stream authorization", async () => {
    const srv = await startMockServer();
    const states: string[] = [];
    const errors: unknown[] = [];
    srv.setOnStream((_req, res) => {
      res.writeHead(401, { "Content-Type": "application/problem+json" });
      res.end(JSON.stringify({ status: 401, detail: "revoked" }));
    });
    try {
      const client = new EventCenterClient({ baseUrl: srv.url, apiKey: "ec_bad", consumerId: "cons-1" });
      const consumer = new EventConsumer({
        client,
        onEvent: async () => {},
        onError: (error) => errors.push(error),
        onState: (state) => states.push(state),
      });
      await consumer.run();
      expect(states).toEqual(["connecting", "disconnected"]);
      expect(errors.length).toBeGreaterThanOrEqual(1);
    } finally {
      await srv.close();
    }
  });

  test("reports disconnected when an active availability stream is aborted", async () => {
    const srv = await startMockServer();
    const ac = new AbortController();
    const states: string[] = [];
    try {
      const client = new EventCenterClient({ baseUrl: srv.url, apiKey: "ec_test", consumerId: "cons-1" });
      const consumer = new EventConsumer({
        client,
        signal: ac.signal,
        onEvent: async () => {},
        onState: (state) => states.push(state),
      });
      const runP = consumer.run();
      await waitFor(() => states.includes("connected"));
      ac.abort();
      await runP;
      expect(states).toEqual(["connecting", "connected", "disconnected"]);
    } finally {
      ac.abort();
      await srv.close();
    }
  });

  test("reports reconnecting across EOF and a retryable failure before reopening", async () => {
    const srv = await startMockServer();
    const ac = new AbortController();
    const states: string[] = [];
    let reconnectAttempts = 0;
    try {
      const client = new EventCenterClient({ baseUrl: srv.url, apiKey: "ec_test", consumerId: "cons-1" });
      const consumer = new EventConsumer({
        client,
        signal: ac.signal,
        backoffBaseMs: 20,
        onEvent: async () => {},
        onState: (state) => states.push(state),
      });
      const runP = consumer.run();
      await waitFor(() => states.includes("connected"));
      srv.setOnStream((_req, res) => {
        reconnectAttempts++;
        if (reconnectAttempts === 1) {
          res.writeHead(503, { "Content-Type": "application/problem+json" });
          res.end(JSON.stringify({ status: 503, detail: "temporarily unavailable" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(": connected\n\n");
      });
      srv.closeStream();
      await waitFor(
        () => reconnectAttempts >= 2 && states.filter((state) => state === "connected").length >= 2,
      );
      ac.abort();
      await runP;
      expect(states).toEqual(["connecting", "connected", "reconnecting", "connected", "disconnected"]);
      expect(srv.streamRequests).toBeGreaterThanOrEqual(3);
      expect(srv.claims.length).toBe(0);
    } finally {
      ac.abort();
      await srv.close();
    }
  });

  test("reports transport states for long-poll retry and abort", async () => {
    const srv = await startMockServer();
    const ac = new AbortController();
    const states: string[] = [];
    let claimAttempts = 0;
    srv.setOnClaim((_body, _req, res) => {
      claimAttempts++;
      if (claimAttempts === 1) {
        res.writeHead(500, { "Content-Type": "application/problem+json" });
        res.end(JSON.stringify({ status: 500, detail: "unavailable" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ items: [] }));
    });
    try {
      const client = new EventCenterClient({ baseUrl: srv.url, apiKey: "ec_test", consumerId: "cons-1" });
      const consumer = new EventConsumer({
        client,
        transport: "long-poll",
        waitSeconds: 0,
        backoffBaseMs: 20,
        signal: ac.signal,
        onEvent: async () => {},
        onState: (state) => states.push(state),
      });
      const runP = consumer.run();
      await waitFor(() => states.includes("connected"));
      ac.abort();
      await runP;
      expect(states).toEqual(["connecting", "reconnecting", "connected", "disconnected"]);
      expect(claimAttempts).toBeGreaterThanOrEqual(2);
    } finally {
      ac.abort();
      await srv.close();
    }
  });
});
