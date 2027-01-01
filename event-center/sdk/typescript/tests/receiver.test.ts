import { describe, expect, test } from "bun:test";
import {
  ConnectionLinkError,
  EventCenterClient,
  EventCenterError,
  EventConsumer,
  ReceiverClient,
  StreamRetryableError,
  StreamUnsupportedError,
  pairReceiverFromLink,
  parseConnectionLink,
  type AvailabilityEvent,
  type ConsumerState,
} from "../src/index.ts";

const TOKEN = "rcv_abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const CODE = "ecl_abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ01";

type RecordedCall = {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
  redirect: RequestRedirect | undefined;
  signal: AbortSignal | undefined;
};

type FetchHandler = (call: RecordedCall, init: RequestInit) => Response | Promise<Response>;

function recordFetch(handler: FetchHandler): { fetchImpl: typeof fetch; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
    const bodyText = typeof init.body === "string" ? init.body : undefined;
    const call: RecordedCall = {
      url,
      method: (init.method ?? "GET").toUpperCase(),
      headers,
      body: bodyText === undefined ? undefined : JSON.parse(bodyText),
      redirect: init.redirect,
      signal: init.signal ?? undefined,
    };
    calls.push(call);
    return handler(call, init);
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

function sseResponse(chunks: string[], init: { status?: number; contentType?: string; signal?: AbortSignal } = {}): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      init.signal?.addEventListener(
        "abort",
        () => {
          try {
            controller.error(new DOMException("aborted", "AbortError"));
          } catch {
            // Already closed.
          }
        },
        { once: true },
      );
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(stream, {
    status: init.status ?? 200,
    headers: { "Content-Type": init.contentType ?? "text/event-stream" },
  });
}

async function collect(iterable: AsyncIterable<AvailabilityEvent>): Promise<AvailabilityEvent[]> {
  const events: AvailabilityEvent[] = [];
  for await (const event of iterable) events.push(event);
  return events;
}

describe("parseConnectionLink", () => {
  test("accepts HTTPS links and loopback HTTP links with the code in the fragment", () => {
    expect(parseConnectionLink(`https://events.example.com/connect#${CODE}`)).toEqual({
      baseUrl: "https://events.example.com",
      code: CODE,
    });
    expect(parseConnectionLink(`https://events.example.com:8443/connect#${CODE}`)).toEqual({
      baseUrl: "https://events.example.com:8443",
      code: CODE,
    });
    expect(parseConnectionLink(`http://localhost:8080/connect#${CODE}`)).toEqual({
      baseUrl: "http://localhost:8080",
      code: CODE,
    });
    expect(parseConnectionLink(`http://127.0.0.1:8080/connect#${CODE}`)).toEqual({
      baseUrl: "http://127.0.0.1:8080",
      code: CODE,
    });
    expect(parseConnectionLink(`http://[::1]:8080/connect#${CODE}`)).toEqual({
      baseUrl: "http://[::1]:8080",
      code: CODE,
    });
  });

  test.each([
    ["non-loopback HTTP", `http://events.example.com/connect#${CODE}`],
    ["localhost lookalike", `http://localhost.evil.test/connect#${CODE}`],
    ["loopback lookalike", `http://127.0.0.1.evil.test/connect#${CODE}`],
    ["userinfo username", `https://user@events.example.com/connect#${CODE}`],
    ["userinfo password", `https://user:pass@events.example.com/connect#${CODE}`],
    ["query parameter", `https://events.example.com/connect?x=1#${CODE}`],
    ["empty query", `https://events.example.com/connect?#${CODE}`],
    ["root path", `https://events.example.com/#${CODE}`],
    ["wrong path", `https://events.example.com/api/connect#${CODE}`],
    ["trailing slash", `https://events.example.com/connect/#${CODE}`],
    ["missing fragment", "https://events.example.com/connect"],
    ["empty fragment", "https://events.example.com/connect#"],
    ["extra fragment separator", `https://events.example.com/connect#${CODE}#more`],
    ["fragment parameters", `https://events.example.com/connect#${CODE}&x=1`],
    ["fragment equals", `https://events.example.com/connect#${CODE}=1`],
    ["encoded fragment", "https://events.example.com/connect#ecl_abc%20def"],
    ["relative URL", `/connect#${CODE}`],
    ["javascript scheme", `javascript:alert(1)//connect#${CODE}`],
    ["empty string", ""],
    ["embedded newline", `https://events.example.com/con\nnect#${CODE}`],
    ["backslash", `https://events.example.com\\connect#${CODE}`],
  ])("rejects %s", (_label, link) => {
    expect(() => parseConnectionLink(link)).toThrow(ConnectionLinkError);
  });

  test("never echoes the code or link in the validation error", () => {
    let error: unknown;
    try {
      parseConnectionLink(`http://events.example.com/connect#${CODE}`);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ConnectionLinkError);
    expect(String((error as Error).message)).not.toContain(CODE);
    expect(String((error as Error).message)).not.toContain("events.example.com");
  });
});

describe("pairReceiverFromLink", () => {
  test("redeems the fragment code in a POST body and returns the scoped identity without leaking credentials", async () => {
    const { fetchImpl, calls } = recordFetch(() =>
      Response.json({ connection_id: "conn-1", consumer_id: "cons-1", token: TOKEN }, { status: 200 }),
    );
    const result = await pairReceiverFromLink(`https://events.example.com/connect#${CODE}`, { fetch: fetchImpl });

    expect(result).toEqual({
      baseUrl: "https://events.example.com",
      connectionId: "conn-1",
      consumerId: "cons-1",
      token: TOKEN,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.url).toBe("https://events.example.com/api/v1/receiver/pair");
    expect(calls[0]!.url).not.toContain(CODE);
    expect(calls[0]!.url).not.toContain(TOKEN);
    expect(calls[0]!.body).toEqual({ code: CODE });
    expect(calls[0]!.headers["content-type"]).toBe("application/json");
    expect(calls[0]!.headers.authorization).toBeUndefined();
    expect(calls[0]!.redirect).toBe("manual");
  });

  test("accepts a loopback HTTP link and forwards the abort signal", async () => {
    const { fetchImpl, calls } = recordFetch(() =>
      Response.json({ connection_id: "conn-1", consumer_id: "cons-1", token: TOKEN }),
    );
    const controller = new AbortController();
    const result = await pairReceiverFromLink(`http://localhost:8080/connect#${CODE}`, { fetch: fetchImpl, signal: controller.signal });
    expect(result.baseUrl).toBe("http://localhost:8080");
    expect(calls[0]!.url).toBe("http://localhost:8080/api/v1/receiver/pair");
    expect(calls[0]!.signal).toBe(controller.signal);
  });

  test("rejects an invalid link before any network call", async () => {
    const { fetchImpl, calls } = recordFetch(() => {
      throw new Error("must not fetch");
    });
    await expect(pairReceiverFromLink(`http://events.example.com/connect#${CODE}`, { fetch: fetchImpl })).rejects.toBeInstanceOf(ConnectionLinkError);
    expect(calls).toHaveLength(0);
  });

  test("refuses redirects and never follows them to another origin", async () => {
    const { fetchImpl, calls } = recordFetch(
      () => new Response(null, { status: 302, headers: { Location: "https://evil.example/steal" } }),
    );
    let error: unknown;
    try {
      await pairReceiverFromLink(`https://events.example.com/connect#${CODE}`, { fetch: fetchImpl });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(EventCenterError);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.redirect).toBe("manual");
    expect(String((error as Error).message)).not.toContain(CODE);
    expect(String((error as Error).message)).not.toContain(TOKEN);
  });

  test("surfaces Problem Details without echoing the code or token", async () => {
    const { fetchImpl } = recordFetch(() =>
      Response.json({ status: 410, title: "Gone", detail: `code ${CODE} expired` }, { status: 410, headers: { "Content-Type": "application/problem+json" } }),
    );
    let error: unknown;
    try {
      await pairReceiverFromLink(`https://events.example.com/connect#${CODE}`, { fetch: fetchImpl });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(EventCenterError);
    expect((error as EventCenterError).status).toBe(410);
    expect(String((error as Error).message)).not.toContain(CODE);
    expect(JSON.stringify((error as EventCenterError).problem)).not.toContain(CODE);
  });

  test("rejects malformed pair responses instead of returning partial credentials", async () => {
    for (const body of [{}, { connection_id: "conn-1", consumer_id: "cons-1" }, { connection_id: "conn-1", consumer_id: "cons-1", token: "" }, { connection_id: "", consumer_id: "cons-1", token: TOKEN }, { connection_id: "conn-1", consumer_id: "", token: TOKEN }]) {
      const { fetchImpl } = recordFetch(() => Response.json(body));
      await expect(pairReceiverFromLink(`https://events.example.com/connect#${CODE}`, { fetch: fetchImpl })).rejects.toThrow();
    }
  });
});

describe("ReceiverClient request contract", () => {
  test.each([
    ["non-loopback HTTP", "http://events.example.com", TOKEN],
    ["userinfo", "https://user:pass@events.example.com", TOKEN],
    ["query", "https://events.example.com?x=1", TOKEN],
    ["hash", "https://events.example.com#x", TOKEN],
    ["path prefix", "https://events.example.com/prefix", TOKEN],
    ["empty token", "https://events.example.com", ""],
    ["token whitespace", "https://events.example.com", "rcv_bad token"],
    ["token newline", "https://events.example.com", "rcv_bad\ntoken"],
  ] as const)("rejects invalid constructor input: %s", (_label, baseUrl, token) => {
    expect(() => new ReceiverClient({ baseUrl, token, fetch: (async () => new Response()) as unknown as typeof fetch })).toThrow(TypeError);
  });

  test("keeps the receiver token out of properties, stringification and JSON", () => {
    const client = new ReceiverClient({ baseUrl: "https://events.example.com/", token: TOKEN });
    expect(client.baseUrl).toBe("https://events.example.com");
    expect(Object.keys(client).join(",")).not.toContain(TOKEN);
    expect(String(client)).not.toContain(TOKEN);
    expect(JSON.stringify(client)).not.toContain(TOKEN);
    expect(`${client}`).not.toContain(TOKEN);
    expect(Object.getOwnPropertyNames(client).join(",")).not.toContain(TOKEN);
  });

  test("uses only the scoped receiver endpoints with Bearer auth and no consumer_id", async () => {
    const { fetchImpl, calls } = recordFetch((call) => {
      if (call.method === "DELETE") return new Response(null, { status: 204 });
      if (call.url.endsWith("/ack") || call.url.endsWith("/nack")) return Response.json({ id: "del-1", status: "acknowledged" });
      if (call.url.includes("/receiver/subscriptions/")) return Response.json({ id: "sub/1", title: "Receiver alerts", enabled: true });
      if (call.url.includes("/receiver/subscriptions?")) return Response.json({ items: [] });
      if (call.url.includes("/receiver/sources/")) return Response.json({ source: { id: "src-1", provider: "github" } });
      if (call.url.includes("/receiver/deliveries?")) return Response.json({ items: [] });
      if (call.url.includes("/receiver/events/")) return Response.json({ id: "evt-1", type: "t", occurred_at: "2026-01-01T00:00:00Z", received_at: "2026-01-01T00:00:01Z" });
      if (call.url.endsWith("/receiver/claim")) return Response.json({ items: [] });
      return Response.json({ connection_id: "conn-1", consumer_id: "cons-1", name: "pi session", status: "active" });
    });
    const client = new ReceiverClient({ baseUrl: "https://events.example.com/", token: TOKEN, fetch: fetchImpl });

    expect(await client.getReceiver()).toEqual({ connection_id: "conn-1", consumer_id: "cons-1", name: "pi session", status: "active" });
    expect(await client.listSubscriptions({ limit: 20, cursor: "cur/=+" })).toEqual({ items: [] });
    expect(await client.getSubscription("sub/1")).toEqual({ id: "sub/1", title: "Receiver alerts", enabled: true });
    expect(await client.patchSubscription("sub/1", { enabled: false })).toEqual({ id: "sub/1", title: "Receiver alerts", enabled: true });
    expect(await client.deleteSubscription("sub/1")).toBeUndefined();
    expect(await client.getSource("src-1")).toEqual({ source: { id: "src-1", provider: "github" } });
    expect(await client.listDeliveries({ subscription_id: "sub/1", limit: 5, cursor: "c1", status: "retry", event_id: "evt-1" })).toEqual({ items: [] });
    expect(await client.getEvent("evt-1")).toEqual({ id: "evt-1", type: "t", occurred_at: "2026-01-01T00:00:00Z", received_at: "2026-01-01T00:00:01Z" });
    expect(await client.claim()).toEqual({ items: [] });
    expect(await client.claim({ limit: 3, wait_seconds: 0 })).toEqual({ items: [] });
    expect(await client.ack("del-1", "lease-1")).toEqual({ id: "del-1", status: "acknowledged" });
    expect(await client.nack("del-1", "lease-1", "boom")).toEqual({ id: "del-1", status: "acknowledged" });
    expect(await client.nack("del-1", "lease-1")).toEqual({ id: "del-1", status: "acknowledged" });

    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      "GET https://events.example.com/api/v1/receiver",
      "GET https://events.example.com/api/v1/receiver/subscriptions?limit=20&cursor=cur%2F%3D%2B",
      "GET https://events.example.com/api/v1/receiver/subscriptions/sub%2F1",
      "PATCH https://events.example.com/api/v1/receiver/subscriptions/sub%2F1",
      "DELETE https://events.example.com/api/v1/receiver/subscriptions/sub%2F1",
      "GET https://events.example.com/api/v1/receiver/sources/src-1",
      "GET https://events.example.com/api/v1/receiver/deliveries?subscription_id=sub%2F1&limit=5&cursor=c1&status=retry&event_id=evt-1",
      "GET https://events.example.com/api/v1/receiver/events/evt-1",
      "POST https://events.example.com/api/v1/receiver/claim",
      "POST https://events.example.com/api/v1/receiver/claim",
      "POST https://events.example.com/api/v1/receiver/deliveries/del-1/ack",
      "POST https://events.example.com/api/v1/receiver/deliveries/del-1/nack",
      "POST https://events.example.com/api/v1/receiver/deliveries/del-1/nack",
    ]);
    for (const call of calls) {
      expect(call.headers.authorization).toBe(`Bearer ${TOKEN}`);
      expect(call.headers.accept).toBe("application/json");
      expect(call.redirect).toBe("manual");
      expect(call.url).not.toContain(TOKEN);
      expect(call.url).not.toContain("consumer_id");
    }
    expect(calls[3]!.body).toEqual({ enabled: false });
    expect(calls[8]!.body).toEqual({});
    expect(calls[9]!.body).toEqual({ limit: 3, wait_seconds: 0 });
    expect(calls[10]!.body).toEqual({ lease_token: "lease-1" });
    expect(calls[11]!.body).toEqual({ lease_token: "lease-1", error: "boom" });
    expect(calls[12]!.body).toEqual({ lease_token: "lease-1" });
    for (const body of calls.map((call) => call.body)) {
      expect(JSON.stringify(body ?? {})).not.toContain(TOKEN);
      expect(JSON.stringify(body ?? {})).not.toContain('"consumer_id"');
    }
  });

  test("rejects invalid method input before making a request", async () => {
    const { fetchImpl, calls } = recordFetch(() => Response.json({}));
    const client = new ReceiverClient({ baseUrl: "https://events.example.com", token: TOKEN, fetch: fetchImpl });
    await expect(client.listDeliveries({} as never)).rejects.toThrow(TypeError);
    await expect(client.listDeliveries({ subscription_id: "" })).rejects.toThrow(TypeError);
    await expect(client.patchSubscription("sub-1", {} as never)).rejects.toThrow(TypeError);
    await expect(client.patchSubscription("sub-1", { enabled: "yes" } as never)).rejects.toThrow(TypeError);
    await expect(client.patchSubscription("sub-1", { enabled: true, filter: {} } as never)).rejects.toThrow(TypeError);
    await expect(client.getSubscription("")).rejects.toThrow(TypeError);
    await expect(client.ack("", "lease-1")).rejects.toThrow(TypeError);
    await expect(client.ack("del-1", "")).rejects.toThrow(TypeError);
    expect(calls).toHaveLength(0);
  });

  test("maps Problem Details to EventCenterError and redacts the token from hostile responses and errors", async () => {
    const { fetchImpl } = recordFetch((call) => {
      if (call.url.endsWith("/receiver/subscriptions")) {
        return Response.json({ status: 404, title: "Not Found", detail: `missing ${TOKEN}` }, { status: 404, headers: { "Content-Type": "application/problem+json" } });
      }
      if (call.url.endsWith("/receiver/events/x")) {
        return new Response(`upstream failure echoing ${TOKEN}`, { status: 502, headers: { "Content-Type": "text/plain" } });
      }
      if (call.url.endsWith("/receiver/sources/s1")) {
        return Response.json({ detail: "bad json", echoed: TOKEN }, { status: 200 });
      }
      return Response.json({}, { status: 403 });
    });
    const client = new ReceiverClient({ baseUrl: "https://events.example.com", token: TOKEN, fetch: fetchImpl });

    let problemError: unknown;
    try {
      await client.listSubscriptions();
    } catch (caught) {
      problemError = caught;
    }
    expect(problemError).toBeInstanceOf(EventCenterError);
    expect((problemError as EventCenterError).status).toBe(404);
    expect(String((problemError as Error).message)).not.toContain(TOKEN);
    expect(JSON.stringify((problemError as EventCenterError).problem)).not.toContain(TOKEN);

    let textError: unknown;
    try {
      await client.getEvent("x");
    } catch (caught) {
      textError = caught;
    }
    expect(textError).toBeInstanceOf(EventCenterError);
    expect((textError as EventCenterError).status).toBe(502);
    expect(String((textError as Error).message)).not.toContain(TOKEN);
    expect(JSON.stringify((textError as EventCenterError).problem)).not.toContain(TOKEN);
  });

  test("rejects malformed JSON success bodies and network errors that echo the token", async () => {
    const malformed = recordFetch(() => new Response("{not json", { status: 200, headers: { "Content-Type": "application/json" } }));
    const client = new ReceiverClient({ baseUrl: "https://events.example.com", token: TOKEN, fetch: malformed.fetchImpl });
    let parseError: unknown;
    try {
      await client.getReceiver();
    } catch (caught) {
      parseError = caught;
    }
    expect(parseError).toBeInstanceOf(EventCenterError);
    expect(String((parseError as Error).message)).not.toContain(TOKEN);

    const throwing = recordFetch(() => {
      throw new Error(`socket closed while sending ${TOKEN}`);
    });
    const failing = new ReceiverClient({ baseUrl: "https://events.example.com", token: TOKEN, fetch: throwing.fetchImpl });
    let networkError: unknown;
    try {
      await failing.getReceiver();
    } catch (caught) {
      networkError = caught;
    }
    expect(String(networkError)).not.toContain(TOKEN);
  });

  test("refuses redirects without following them and never retries on another origin", async () => {
    const { fetchImpl, calls } = recordFetch(() => new Response(null, { status: 307, headers: { Location: "https://evil.example/receiver" } }));
    const client = new ReceiverClient({ baseUrl: "https://events.example.com", token: TOKEN, fetch: fetchImpl });
    let error: unknown;
    try {
      await client.getReceiver();
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(EventCenterError);
    expect((error as EventCenterError).status).toBe(307);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.redirect).toBe("manual");
    expect(String((error as Error).message)).not.toContain(TOKEN);

    const followed = recordFetch(
      () => ({
        ok: true,
        status: 200,
        redirected: true,
        type: "basic",
        url: "",
        headers: new Headers({ "Content-Type": "application/json" }),
        text: async () => JSON.stringify({ connection_id: "c", consumer_id: "u", name: "n", status: "active" }),
      }) as unknown as Response,
    );
    const redirected = new ReceiverClient({ baseUrl: "https://events.example.com", token: TOKEN, fetch: followed.fetchImpl });
    await expect(redirected.getReceiver()).rejects.toBeInstanceOf(EventCenterError);
  });
});

describe("ReceiverClient stream", () => {
  test("opens /api/v1/receiver/stream with Bearer auth, no query credentials and parses split SSE frames", async () => {
    const { fetchImpl, calls } = recordFetch((call, init) =>
      sseResponse(
        [
          ": heartbeat\n\n",
          "event: delivery.available\ndata: {\"hint\":",
          "1}\r\n\r\n",
          "event: message\ndata: a\ndata: b",
          "\n\n",
        ],
        { signal: call.signal ?? init.signal ?? undefined },
      ),
    );
    const client = new ReceiverClient({ baseUrl: "https://events.example.com/", token: TOKEN, fetch: fetchImpl });
    const controller = new AbortController();
    const events = await collect(client.watchAvailability(controller.signal, { heartbeatTimeoutMs: 0 }));
    expect(events).toEqual([
      { event: "delivery.available", data: '{"hint":1}' },
      { event: "message", data: "a\nb" },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("GET");
    expect(calls[0]!.url).toBe("https://events.example.com/api/v1/receiver/stream");
    expect(calls[0]!.url).not.toContain(TOKEN);
    expect(calls[0]!.url).not.toContain("consumer_id");
    expect(calls[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(calls[0]!.headers.accept).toBe("text/event-stream");
    expect(calls[0]!.redirect).toBe("manual");
  });

  test("maps receiver stream failures to the shared stream error types", async () => {
    const clientFor = (handler: FetchHandler) => {
      const { fetchImpl, calls } = recordFetch(handler);
      return { client: new ReceiverClient({ baseUrl: "https://events.example.com", token: TOKEN, fetch: fetchImpl }), calls };
    };

    const unsupported = clientFor(() => Response.json({ status: 404, detail: "not found" }, { status: 404 }));
    await expect(collect(unsupported.client.watchAvailability(new AbortController().signal))).rejects.toBeInstanceOf(StreamUnsupportedError);

    const unauthorized = clientFor(() => Response.json({ status: 401, detail: `unauthorized ${TOKEN}` }, { status: 401 }));
    let unauthorizedError: unknown;
    try {
      await collect(unauthorized.client.watchAvailability(new AbortController().signal));
    } catch (caught) {
      unauthorizedError = caught;
    }
    expect(unauthorizedError).toBeInstanceOf(EventCenterError);
    expect((unauthorizedError as EventCenterError).status).toBe(401);
    expect(String((unauthorizedError as Error).message)).not.toContain(TOKEN);
    expect(JSON.stringify((unauthorizedError as EventCenterError).problem)).not.toContain(TOKEN);

    const retryable = clientFor(() => Response.json({ status: 429, detail: "slow down" }, { status: 429, headers: { "Retry-After": "2" } }));
    let retryError: unknown;
    try {
      await collect(retryable.client.watchAvailability(new AbortController().signal));
    } catch (caught) {
      retryError = caught;
    }
    expect(retryError).toBeInstanceOf(StreamRetryableError);
    expect((retryError as StreamRetryableError).retryAfterMs).toBe(2000);

    const redirected = clientFor(() => new Response(null, { status: 302, headers: { Location: "https://evil.example/stream" } }));
    let redirectError: unknown;
    try {
      await collect(redirected.client.watchAvailability(new AbortController().signal));
    } catch (caught) {
      redirectError = caught;
    }
    expect(redirectError).toBeInstanceOf(EventCenterError);
    expect((redirectError as EventCenterError).status).toBe(302);
    expect(redirected.calls).toHaveLength(1);
    expect(redirected.calls[0]!.redirect).toBe("manual");
  });
});

describe("EventConsumer with ReceiverClient", () => {
  const event = {
    id: "evt-1",
    source_id: "src-1",
    external_id: "ext-1",
    type: "github.issue.opened",
    subject: "acme/repo#1",
    payload: { repository: "acme/repo" },
    occurred_at: "2026-01-01T00:00:00Z",
    received_at: "2026-01-01T00:00:01Z",
    duplicate_count: 0,
    cloudevent: { specversion: "1.0", id: "evt-1", source: "/sources/src-1", type: "github.issue.opened", time: "2026-01-01T00:00:00Z", datacontenttype: "application/json", data: {} },
  };
  const claimed = {
    delivery_id: "del-1",
    lease_token: "lease-1",
    lease_expires_at: "2026-01-01T00:05:00Z",
    event,
  };

  test("consumes receiver SSE hints, claims and ACKs through receiver endpoints without consumer_id", async () => {
    let ackResolve!: () => void;
    const acked = new Promise<void>((resolve) => { ackResolve = resolve; });
    let hintSent = false;
    const { fetchImpl, calls } = recordFetch((call, init) => {
      if (call.method === "GET" && call.url.endsWith("/api/v1/receiver/stream")) {
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const sendHint = () => {
              if (hintSent) return;
              hintSent = true;
              controller.enqueue(encoder.encode("event: delivery.available\ndata: {}\n\n"));
            };
            setTimeout(sendHint, 0);
            (call.signal ?? init.signal)?.addEventListener(
              "abort",
              () => {
                try {
                  controller.error(new DOMException("aborted", "AbortError"));
                } catch {
                  // Already closed.
                }
              },
              { once: true },
            );
          },
        });
        return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }
      if (call.method === "POST" && call.url.endsWith("/api/v1/receiver/claim")) {
        return Response.json({ items: calls.filter((c) => c.url.endsWith("/claim")).length === 1 ? [claimed] : [] });
      }
      if (call.method === "POST" && call.url.endsWith("/api/v1/receiver/deliveries/del-1/ack")) {
        ackResolve();
        return Response.json({ id: "del-1", status: "acknowledged" });
      }
      throw new Error(`unexpected request ${call.method} ${call.url}`);
    });
    const client = new ReceiverClient({ baseUrl: "https://events.example.com", token: TOKEN, fetch: fetchImpl });
    const controller = new AbortController();
    const states: ConsumerState[] = [];
    const handled: string[] = [];
    const consumer = new EventConsumer({
      client,
      limit: 3,
      heartbeatTimeoutMs: 0,
      signal: controller.signal,
      onState: (state) => states.push(state),
      onEvent: async (received) => { handled.push(received.id); },
      sleep: async () => {},
    });
    const run = consumer.run();
    await acked;
    controller.abort();
    await run;

    expect(handled).toEqual(["evt-1"]);
    expect(states[0]).toBe("connecting");
    expect(states).toContain("connected");
    expect(states.at(-1)).toBe("disconnected");

    const streamCall = calls.find((call) => call.url.endsWith("/api/v1/receiver/stream"))!;
    expect(streamCall.url).toBe("https://events.example.com/api/v1/receiver/stream");
    expect(streamCall.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(streamCall.redirect).toBe("manual");
    const claimCall = calls.find((call) => call.url.endsWith("/api/v1/receiver/claim"))!;
    expect(claimCall.body).toEqual({ limit: 3, wait_seconds: 0 });
    expect(JSON.stringify(claimCall.body)).not.toContain("consumer_id");
    const ackCall = calls.find((call) => call.url.endsWith("/deliveries/del-1/ack"))!;
    expect(ackCall.body).toEqual({ lease_token: "lease-1" });
    for (const call of calls) {
      expect(call.headers.authorization).toBe(`Bearer ${TOKEN}`);
      expect(call.url).not.toContain(TOKEN);
      expect(call.url).not.toContain("consumer_id");
    }
  });

  test("NACKs refused receiver events with the lease token only", async () => {
    let nackResolve!: () => void;
    const nacked = new Promise<void>((resolve) => { nackResolve = resolve; });
    let hintSent = false;
    const { fetchImpl, calls } = recordFetch((call, init) => {
      if (call.method === "GET" && call.url.endsWith("/api/v1/receiver/stream")) {
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            setTimeout(() => {
              if (hintSent) return;
              hintSent = true;
              controller.enqueue(encoder.encode("event: delivery.available\ndata: {}\n\n"));
            }, 0);
            (call.signal ?? init.signal)?.addEventListener(
              "abort",
              () => {
                try {
                  controller.error(new DOMException("aborted", "AbortError"));
                } catch {
                  // Already closed.
                }
              },
              { once: true },
            );
          },
        });
        return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }
      if (call.method === "POST" && call.url.endsWith("/api/v1/receiver/claim")) {
        return Response.json({ items: calls.filter((c) => c.url.endsWith("/claim")).length === 1 ? [claimed] : [] });
      }
      if (call.method === "POST" && call.url.endsWith("/api/v1/receiver/deliveries/del-1/nack")) {
        nackResolve();
        return Response.json({ id: "del-1", status: "retry" });
      }
      throw new Error(`unexpected request ${call.method} ${call.url}`);
    });
    const client = new ReceiverClient({ baseUrl: "https://events.example.com", token: TOKEN, fetch: fetchImpl });
    const controller = new AbortController();
    const errors: unknown[] = [];
    const consumer = new EventConsumer({
      client,
      heartbeatTimeoutMs: 0,
      signal: controller.signal,
      onEvent: async () => { throw new Error("session refused"); },
      onError: (error) => errors.push(error),
      sleep: async () => {},
    });
    const run = consumer.run();
    await nacked;
    controller.abort();
    await run;

    const nackCall = calls.find((call) => call.url.endsWith("/deliveries/del-1/nack"))!;
    expect(nackCall.body).toEqual({ lease_token: "lease-1", error: "session refused" });
    expect(JSON.stringify(nackCall.body)).not.toContain("consumer_id");
    expect(errors.some((error) => error instanceof Error && error.message === "session refused")).toBe(true);
  });

  test("stops on receiver stream 401 without reconnecting", async () => {
    const { fetchImpl, calls } = recordFetch(() => Response.json({ status: 401, detail: "revoked" }, { status: 401 }));
    const client = new ReceiverClient({ baseUrl: "https://events.example.com", token: TOKEN, fetch: fetchImpl });
    const errors: unknown[] = [];
    const states: ConsumerState[] = [];
    const consumer = new EventConsumer({
      client,
      heartbeatTimeoutMs: 0,
      onEvent: async () => {},
      onError: (error) => errors.push(error),
      onState: (state) => states.push(state),
      sleep: async () => {},
    });
    await consumer.run();
    expect(calls).toHaveLength(1);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(EventCenterError);
    expect((errors[0] as EventCenterError).status).toBe(401);
    expect(states.at(-1)).toBe("disconnected");
  });
});

describe("EventCenterClient consumer connection management", () => {
  test("creates, lists and revokes consumer connections on the management API", async () => {
    const created = { id: "conn-1", consumer_id: "cons-1", connection_url: `https://events.example.com/connect#${CODE}`, expires_at: "2026-01-01T00:10:00Z" };
    const summary = { id: "conn-1", consumer_id: "cons-1", status: "pending", created_at: "2026-01-01T00:00:00Z", expires_at: "2026-01-01T00:10:00Z" };
    const { fetchImpl, calls } = recordFetch((call) => {
      if (call.method === "POST") return Response.json(created, { status: 201 });
      if (call.method === "GET") return Response.json({ items: [summary] });
      return new Response(null, { status: 204 });
    });
    const client = new EventCenterClient({ baseUrl: "https://events.example.com/", apiKey: "admin-key", fetch: fetchImpl });

    expect(await client.createConsumerConnection("cons-1")).toEqual(created);
    expect(await client.listConsumerConnections("cons-1")).toEqual({ items: [summary] });
    expect(await client.revokeConsumerConnection("cons-1", "conn/1")).toBeUndefined();

    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      "POST https://events.example.com/api/v1/consumers/cons-1/connections",
      "GET https://events.example.com/api/v1/consumers/cons-1/connections",
      "DELETE https://events.example.com/api/v1/consumers/cons-1/connections/conn%2F1",
    ]);
    for (const call of calls) expect(call.headers.authorization).toBe("Bearer admin-key");
    expect(calls[0]!.body).toBeUndefined();
    expect(calls[1]!.body).toBeUndefined();
    expect(calls[2]!.body).toBeUndefined();
  });

  test("rejects empty consumer or connection ids before making a request", async () => {
    const { fetchImpl, calls } = recordFetch(() => Response.json({}));
    const client = new EventCenterClient({ baseUrl: "https://events.example.com", apiKey: "admin-key", fetch: fetchImpl });
    await expect(client.createConsumerConnection("")).rejects.toThrow(TypeError);
    await expect(client.listConsumerConnections("")).rejects.toThrow(TypeError);
    await expect(client.revokeConsumerConnection("cons-1", "")).rejects.toThrow(TypeError);
    expect(calls).toHaveLength(0);
  });
});
