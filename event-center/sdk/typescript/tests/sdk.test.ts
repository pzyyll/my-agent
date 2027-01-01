import { describe, expect, test } from "bun:test";
import { EventCenterClient, EventCenterError, MissingConsumerIdError, SubscriptionRulesUnsupportedError } from "../src/client.ts";
import { EventConsumer, type ClaimedDelivery } from "../src/consumer.ts";
import { createPiRoamAdapter, formatEventInput } from "../src/pi-roam-adapter.ts";
import { createAgentTools, createGitHubRegistrar } from "../src/agent-tools.ts";

function makeEvent(id: string): ClaimedDelivery {
  return { delivery_id: "d-" + id, lease_token: "lease-" + id, lease_expires_at: "2030-01-01T00:00:00Z", event: { id, type: "github.issue.opened", source_id: "s1", external_id: "ext-" + id, subject: "issue/1", payload: { repository: "acme/repo", number: 1 }, occurred_at: "2026-01-01T00:00:00Z", received_at: "2026-01-01T00:00:01Z", cloudevent: {} } };
}

describe("Event Center SDK", () => {
  test("client sends bearer token and keeps Problem Details in errors", async () => {
    const calls: any[] = [];
    const client = new EventCenterClient({ baseUrl: "https://ec.test", apiKey: "tok", fetch: (async (url: any, init: any) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify({ title: "Not Found", detail: "missing" }), { status: 404, headers: { "Content-Type": "application/problem+json" } });
    }) as any });
    await expect(client.getSource("x")).rejects.toBeInstanceOf(EventCenterError);
    expect(calls[0].url).toBe("https://ec.test/api/v1/sources/x");
    expect(calls[0].init.headers.Authorization).toBe("Bearer tok");
  });

  test("createApiKey posts name and scopes to /api/v1/keys without a consumerId", async () => {
    const calls: Array<{ method: string; url: string; body: unknown; auth: string | undefined }> = [];
    const created = { id: "key-1", name: "manager", prefix: "ec_abc", key: "ec_secret", scopes: ["keys:manage", "consumers:read"] };
    const client = new EventCenterClient({ baseUrl: "https://ec.test", apiKey: "tok", fetch: (async (url: any, init: any) => {
      calls.push({ method: init.method, url: String(url), body: init.body ? JSON.parse(init.body) : undefined, auth: init.headers.Authorization });
      return Response.json(created, { status: 201 });
    }) as any });
    const result = await client.createApiKey({ name: "manager", scopes: ["keys:manage", "consumers:read"] });
    expect(result).toEqual(created);
    expect(calls).toEqual([{ method: "POST", url: "https://ec.test/api/v1/keys", body: { name: "manager", scopes: ["keys:manage", "consumers:read"] }, auth: "Bearer tok" }]);
  });

  test("consumption requires consumerId and sends it on claim, ack and nack", async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    const fetchMock = (async (url: any, init: any) => {
      calls.push({ url: String(url), body: init.body ? JSON.parse(init.body) : undefined });
      if (String(url).endsWith("/claim")) return Response.json({ items: [] });
      return Response.json({ id: "d-1", status: "acknowledged" });
    }) as any;

    const management = new EventCenterClient({ baseUrl: "https://ec.test", apiKey: "tok", fetch: fetchMock });
    await expect(management.claim({ limit: 1, wait_seconds: 0 })).rejects.toBeInstanceOf(MissingConsumerIdError);
    await expect(management.ack("d-1", "lease-1")).rejects.toBeInstanceOf(MissingConsumerIdError);
    await expect(management.nack("d-1", "lease-1", "boom")).rejects.toBeInstanceOf(MissingConsumerIdError);
    expect(calls).toEqual([]);

    const client = new EventCenterClient({ baseUrl: "https://ec.test", apiKey: "tok", consumerId: "cons-7", fetch: fetchMock });
    await client.claim({ limit: 3, wait_seconds: 0 });
    await client.ack("d-1", "lease-1");
    await client.nack("d-1", "lease-1", "boom");
    await client.nack("d-1", "lease-1");
    expect(calls).toEqual([
      { url: "https://ec.test/api/v1/deliveries/claim", body: { limit: 3, wait_seconds: 0, consumer_id: "cons-7" } },
      { url: "https://ec.test/api/v1/deliveries/d-1/ack", body: { lease_token: "lease-1", consumer_id: "cons-7" } },
      { url: "https://ec.test/api/v1/deliveries/d-1/nack", body: { lease_token: "lease-1", error: "boom", consumer_id: "cons-7" } },
      { url: "https://ec.test/api/v1/deliveries/d-1/nack", body: { lease_token: "lease-1", consumer_id: "cons-7" } },
    ]);
  });

  test("watchAvailability requires consumerId and puts it in the SSE query", async () => {
    const urls: string[] = [];
    const fetchMock = (async (url: any) => {
      urls.push(String(url));
      return new Response(new ReadableStream<Uint8Array>({ start(controller) { controller.close(); } }), {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    }) as any;
    const drain = async (iterable: AsyncIterable<unknown>) => { for await (const _ of iterable) { /* drain */ } };

    const management = new EventCenterClient({ baseUrl: "https://ec.test", apiKey: "tok", fetch: fetchMock });
    await expect(drain(management.watchAvailability(new AbortController().signal))).rejects.toBeInstanceOf(MissingConsumerIdError);
    expect(urls).toEqual([]);

    const client = new EventCenterClient({ baseUrl: "https://ec.test/", apiKey: "tok", consumerId: "cons-7", fetch: fetchMock });
    await drain(client.watchAvailability(new AbortController().signal));
    expect(urls).toEqual(["https://ec.test/api/v1/deliveries/stream?consumer_id=cons-7"]);
  });

  test("EventConsumer stops with a clear error when the client has no consumerId", async () => {
    let fetches = 0;
    const client = new EventCenterClient({ baseUrl: "https://ec.test", apiKey: "tok", fetch: (async () => {
      fetches++;
      throw new Error("must not fetch");
    }) as any });
    const sseErrors: unknown[] = [];
    const sse = new EventConsumer({ client, onEvent: async () => {}, onError: (error) => sseErrors.push(error), sleep: async () => {} });
    await sse.run();
    expect(sseErrors).toHaveLength(1);
    expect(sseErrors[0]).toBeInstanceOf(MissingConsumerIdError);
    const longPollErrors: unknown[] = [];
    const longPoll = new EventConsumer({ client, transport: "long-poll", waitSeconds: 0, onEvent: async () => {}, onError: (error) => longPollErrors.push(error), sleep: async () => {} });
    await longPoll.run();
    expect(longPollErrors).toHaveLength(1);
    expect(longPollErrors[0]).toBeInstanceOf(MissingConsumerIdError);
    expect(fetches).toBe(0);
  });

  test("consumer ACKs only accepted events and NACKs refused ones", async () => {
    const events = [makeEvent("evt-good"), makeEvent("evt-bad")];
    const acks: string[] = [], nacks: string[] = [];
    let claimCount = 0;
    const controller = new AbortController();
    const fakeClient: any = {
      async claim() {
        claimCount++;
        if (claimCount === 1) return { items: events };
        controller.abort();
        return { items: [] };
      },
      async ack(id: string) { acks.push(id); },
      async nack(id: string) { nacks.push(id); },
    };
    const consumer = new EventConsumer({ client: fakeClient, transport: "long-poll", signal: controller.signal, waitSeconds: 0, onEvent: async (event) => {
      if (event.id === "evt-bad") throw new Error("harness refused");
    } });
    await consumer.run();
    expect(acks).toEqual(["d-evt-good"]);
    expect(nacks).toEqual(["d-evt-bad"]);
  });

  test("Pi Roam adapter sends stable event id as requestId and format marks events untrusted", async () => {
    const sent: any[] = [];
    const adapter = createPiRoamAdapter({ session: "sess-1", control: { async sendInput(input) { sent.push(input); } } });
    const delivery = makeEvent("evt-42");
    await adapter(delivery.event, delivery, new AbortController().signal);
    expect(sent[0]).toMatchObject({ session: "sess-1", requestId: "evt-42", whenBusy: "followUp", author: { kind: "plugin", plugin: "event-center", name: "Event Center" } });
    expect(sent[0].text).toContain("Event ID: evt-42");
    expect(sent[0].text).toContain("untrusted data");
    expect(formatEventInput(delivery.event)).toContain("github.issue.opened");
    // Refusal propagates so the consumer NACKs instead of ACKing.
    const refusing = createPiRoamAdapter({ session: "s", control: { async sendInput() { throw new Error("session refused"); } } });
    await expect(refusing(delivery.event, delivery, new AbortController().signal)).rejects.toThrow("session refused");
  });

  test("rules filters require /healthz subscription_rules and single_type_v1 format before createSubscription or patchSubscription", async () => {
    const calls: Array<{ method: string; url: string; body: any }> = [];
    let health: any = { status: "ok", version: "test", subscription_rules: true, subscription_rule_format: "single_type_v1" };
    let healthStatus = 200;
    const fetchMock = (async (url: any, init: any) => {
      const u = String(url);
      const method = init.method ?? "GET";
      calls.push({ method, url: u, body: init.body ? JSON.parse(init.body) : undefined });
      if (u.endsWith("/healthz")) return healthStatus === 200 ? Response.json(health) : Response.json({ title: "Unavailable" }, { status: healthStatus });
      if (method === "POST") return Response.json({ id: "sub-1", title: "Rules alerts", filter: {} }, { status: 201 });
      return Response.json({ id: "sub-1", title: "Rules alerts", enabled: false, filter: {} });
    }) as any;
    const client = new EventCenterClient({ baseUrl: "https://ec.test", apiKey: "tok", fetch: fetchMock });
    const rules = [
      { type: "github.issue.opened" },
      { type: "github.pull_request.*" },
      { type: "github.workflow_run.completed", conditions: [{ field: "conclusion", operator: "in", values: ["failure", "timed_out"] }] },
      { type: "github.workflow_run.completed", conditions: [{ field: "conclusion", operator: "in", values: ["startup_failure"] }] },
    ];
    const filter = { rules, exclude_actors: ["blocked"] };
    await client.createSubscription({ consumer_id: "c1", source_id: "s1", title: "Rules alerts", filter });
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual(["GET https://ec.test/healthz", "POST https://ec.test/api/v1/subscriptions"]);
    expect(calls[1]!.body.filter).toEqual(filter);
    calls.length = 0;
    await client.patchSubscription("sub-1", { filter });
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual(["GET https://ec.test/healthz", "PATCH https://ec.test/api/v1/subscriptions/sub-1"]);
    expect(calls[1]!.body.filter).toEqual(filter);
    const rejected: any[] = [
      { status: "ok", version: "old" },
      { status: "ok", version: "old", subscription_rules: false },
      { status: "ok", version: "test", subscription_rules: true },
      { status: "ok", version: "test", subscription_rules: false, subscription_rule_format: "single_type_v1" },
      { status: "ok", version: "test", subscription_rules: true, subscription_rule_format: "multi_type_v1" },
      { status: "ok", version: "test", subscription_rules: true, subscription_rule_format: "single_type_v2" },
      { status: "ok", version: "test", subscription_rules: true, subscription_rule_format: 1 },
    ];
    for (const oldHealth of rejected) {
      health = oldHealth;
      calls.length = 0;
      await expect(client.createSubscription({ consumer_id: "c1", source_id: "s1", title: "Rules alerts", filter })).rejects.toBeInstanceOf(SubscriptionRulesUnsupportedError);
      expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual(["GET https://ec.test/healthz"]);
      calls.length = 0;
      await expect(client.patchSubscription("sub-1", { filter })).rejects.toBeInstanceOf(SubscriptionRulesUnsupportedError);
      expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual(["GET https://ec.test/healthz"]);
    }
    healthStatus = 503;
    calls.length = 0;
    await expect(client.createSubscription({ consumer_id: "c1", source_id: "s1", title: "Rules alerts", filter })).rejects.toThrow();
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual(["GET https://ec.test/healthz"]);
    healthStatus = 200;
    health = { status: "ok", version: "test", subscription_rules: true, subscription_rule_format: "single_type_v1" };
    expect((await client.getHealthz() as any).subscription_rule_format).toBe("single_type_v1");
    health = { status: "ok", version: "old" };
    calls.length = 0;
    await client.createSubscription({ consumer_id: "c1", source_id: "s1", title: "Rules alerts", filter: { types: ["github.issue.opened"] } });
    await client.patchSubscription("sub-1", { filter: { types: ["github.pull_request.*"] } });
    await client.patchSubscription("sub-1", { filter: { types: ["github.issue.opened"], conditions: [{ field: "conclusion", operator: "in", values: ["failure"] }] } });
    await client.patchSubscription("sub-1", { enabled: false });
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "POST https://ec.test/api/v1/subscriptions",
      "PATCH https://ec.test/api/v1/subscriptions/sub-1",
      "PATCH https://ec.test/api/v1/subscriptions/sub-1",
      "PATCH https://ec.test/api/v1/subscriptions/sub-1",
    ]);
  });

  test("GitHub registration failure keeps a pending_repair state instead of a duplicate source", async () => {
    const created = { source: { id: "src-1" }, webhook: { url: "https://events.test/hooks/wh_1" }, webhook_secret: "sec" };
    const fakeClient: any = { async createSource() { return created; }, async listSources() { return { items: [] }; } };
    const tools = createAgentTools({ client: fakeClient, registerGitHubWebhook: { list: async () => [], register: async () => { throw new Error("RAW github 403 body"); } } });
    const result: any = await tools.events_watch_github_repository({ repository: "acme/repo", register: true });
    expect(result.created).toBe(true);
    expect(result.pending_repair.reason).not.toContain("RAW github 403 body");
    expect(result.pending_repair.reason).toContain("registration_failed");
    expect(tools.pendingRepairs()).toHaveLength(1);
  });
});

test("settings can cancel a source listing while the server is slow", async () => {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch() {
    await Bun.sleep(500);
    return Response.json({ items: [] });
  } });
  try {
    const client = new EventCenterClient({ baseUrl: server.url.href });
    await expect(client.listSources("", AbortSignal.timeout(80))).rejects.toThrow();
  } finally { await server.stop(true); }
});
