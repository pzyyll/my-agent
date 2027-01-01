import { describe, expect, test } from "bun:test";
import { EventCenterClient, EventCenterError, SubscriptionRulesUnsupportedError } from "../src/client.ts";
import { AuthorizationError, createAgentTools } from "../src/agent-tools.ts";

type RecordedCall = { method: string; url: string; headers: Record<string, string>; body: unknown };

function recordingClient(
  responder: (request: { method: string; url: URL; body: unknown }) => Response | Promise<Response>,
  options: { apiKey?: string; consumerId?: string } = {},
) {
  const calls: RecordedCall[] = [];
  const client = new EventCenterClient({
    baseUrl: "https://ec.test/",
    ...(options.apiKey === undefined ? { apiKey: "tok" } : options.apiKey ? { apiKey: options.apiKey } : {}),
    ...(options.consumerId ? { consumerId: options.consumerId } : {}),
    fetch: (async (url: any, init: any) => {
      const rawBody = init?.body;
      const body = typeof rawBody === "string" && rawBody.length > 0 ? JSON.parse(rawBody) : rawBody;
      const parsedUrl = new URL(String(url));
      const method = init?.method ?? "GET";
      calls.push({ method, url: String(url), headers: init?.headers ?? {}, body });
      return responder({ method, url: parsedUrl, body });
    }) as any,
  });
  return { client, calls };
}

function fakeSubscriptionClient(overrides: Record<string, (...args: any[]) => Promise<any>> = {}) {
  const calls: Array<{ method: string; args: any[] }> = [];
  const implementation: Record<string, (...args: any[]) => Promise<any>> = {
    listSubscriptions: async () => ({ items: [] }),
    createSubscription: async (body: any) => ({ id: "sub-new", ...body }),
    patchSubscription: async () => { throw new Error("must not patch"); },
    ...overrides,
  };
  const client: any = {};
  for (const method of ["listSubscriptions", "createSubscription", "patchSubscription"]) {
    client[method] = async (...args: any[]) => {
      calls.push({ method, args });
      return implementation[method]!(...args);
    };
  }
  return { client, calls };
}

describe("previewSubscription", () => {
  test("posts the candidate filter to /api/v1/subscriptions/preview with auth and returns native preview results", async () => {
    const preview = {
      sample_size: 2,
      matched_count: 1,
      items: [
        { event_id: "ev-1", type: "github.issue.opened", matched: true, reasons: [] },
        { event_id: "ev-2", type: "github.pull_request.opened", matched: false, reasons: ["type"] },
      ],
    };
    const { client, calls } = recordingClient(() => Response.json(preview));
    const input = {
      source_id: "src-1",
      subscription_id: "sub-1",
      filter: { types: ["github.issue.opened"] },
      event_id: "ev-1",
      upgrade_scope: true,
    };
    const result = await client.previewSubscription(input);
    expect(result).toEqual(preview);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.url).toBe("https://ec.test/api/v1/subscriptions/preview");
    expect(calls[0]!.headers.Authorization).toBe("Bearer tok");
    expect(calls[0]!.headers["Content-Type"]).toBe("application/json");
    expect(calls[0]!.body).toEqual(input);
  });

  test("requires healthz single-type rules support before previewing a rules filter and skips health for legacy filters", async () => {
    let health: any = { status: "ok", version: "test", subscription_rules: true, subscription_rule_format: "single_type_v1" };
    const { client, calls } = recordingClient(({ url }) => {
      if (url.pathname === "/healthz") return Response.json(health);
      return Response.json({ sample_size: 1, matched_count: 1, items: [] });
    });
    const rulesFilter = { rules: [{ type: "github.issue.opened" }], exclude_actors: ["bot"] };
    await client.previewSubscription({ source_id: "src-1", filter: rulesFilter });
    expect(calls.map((call) => call.url)).toEqual(["https://ec.test/healthz", "https://ec.test/api/v1/subscriptions/preview"]);
    expect(calls[1]!.headers.Authorization).toBe("Bearer tok");
    expect(calls[1]!.body).toEqual({ source_id: "src-1", filter: rulesFilter });

    calls.length = 0;
    await client.previewSubscription({ source_id: "src-1", filter: { types: ["github.issue.opened"] } });
    expect(calls.map((call) => call.url)).toEqual(["https://ec.test/api/v1/subscriptions/preview"]);

    for (const oldHealth of [
      { status: "ok", version: "old" },
      { status: "ok", version: "old", subscription_rules: false, subscription_rule_format: "single_type_v1" },
      { status: "ok", version: "old", subscription_rules: true },
      { status: "ok", version: "old", subscription_rules: true, subscription_rule_format: "multi_type_v1" },
      { status: "ok", version: "old", subscription_rules: true, subscription_rule_format: "single_type_v2" },
    ]) {
      health = oldHealth;
      calls.length = 0;
      await expect(client.previewSubscription({ source_id: "src-1", filter: rulesFilter })).rejects.toBeInstanceOf(SubscriptionRulesUnsupportedError);
      expect(calls.map((call) => call.url)).toEqual(["https://ec.test/healthz"]);
    }

    // A rules key with an empty array is still a rules filter; an old server would ignore it and widen results.
    health = { status: "ok", version: "old" };
    calls.length = 0;
    await expect(client.previewSubscription({ source_id: "src-1", filter: { rules: [] } })).rejects.toBeInstanceOf(SubscriptionRulesUnsupportedError);
    expect(calls.map((call) => call.url)).toEqual(["https://ec.test/healthz"]);
  });

  test("keeps Problem Details on preview errors and never copies non-JSON error bodies", async () => {
    let mode: "problem" | "text" = "problem";
    const { client } = recordingClient(() => {
      if (mode === "problem") {
        return Response.json({ type: "about:blank", title: "Not Found", status: 404, detail: "subscription not found" }, { status: 404 });
      }
      return new Response("raw upstream failure token=secret-value", { status: 500, headers: { "Content-Type": "text/plain" } });
    });
    const problemError = await client.previewSubscription({ source_id: "src-1", filter: {} }).catch((error) => error);
    expect(problemError).toBeInstanceOf(EventCenterError);
    expect((problemError as EventCenterError).status).toBe(404);
    expect((problemError as EventCenterError).message).toBe("subscription not found");
    expect((problemError as EventCenterError).problem.detail).toBe("subscription not found");
    mode = "text";
    const rawError = await client.previewSubscription({ source_id: "src-1", filter: {} }).catch((error) => error);
    expect(rawError).toBeInstanceOf(EventCenterError);
    expect((rawError as EventCenterError).status).toBe(500);
    expect((rawError as EventCenterError).problem).toEqual({});
    expect(String((rawError as Error).message)).toBe("HTTP 500");
    expect(String((rawError as Error).message)).not.toContain("secret-value");
  });
});

describe("getEvent", () => {
  test("gets event detail by id without requesting the raw webhook endpoint", async () => {
    const event = {
      id: "ev-1",
      source_id: "src-1",
      external_id: "ext-1",
      type: "github.issue.opened",
      subject: "issue/1",
      payload: { issue: { number: 7, title: "<untrusted>" } },
      occurred_at: "2026-01-01T00:00:00Z",
      received_at: "2026-01-01T00:00:01Z",
      duplicate_count: 0,
      cloudevent: { specversion: "1.0", id: "ev-1", source: "github", type: "github.issue.opened", time: "2026-01-01T00:00:00Z", datacontenttype: "application/json", data: {} },
    };
    const { client, calls } = recordingClient(() => Response.json(event));
    const result = await client.getEvent("ev-1");
    expect(result).toEqual(event);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("GET");
    expect(calls[0]!.url).toBe("https://ec.test/api/v1/events/ev-1");
    expect(calls[0]!.headers.Authorization).toBe("Bearer tok");
    expect(calls[0]!.body).toBeUndefined();
  });

  test("surfaces 404 Problem Details from getEvent and never copies non-JSON error bodies", async () => {
    let mode: "problem" | "text" = "problem";
    const { client } = recordingClient(() => {
      if (mode === "problem") return Response.json({ title: "Not Found", status: 404, detail: "event not found" }, { status: 404 });
      return new Response("stack trace with secret=abc", { status: 500, headers: { "Content-Type": "text/plain" } });
    });
    const problemError = await client.getEvent("ev-missing").catch((error) => error);
    expect(problemError).toBeInstanceOf(EventCenterError);
    expect((problemError as EventCenterError).status).toBe(404);
    expect((problemError as EventCenterError).message).toBe("event not found");
    expect((problemError as EventCenterError).problem.detail).toBe("event not found");
    mode = "text";
    const rawError = await client.getEvent("ev-missing").catch((error) => error);
    expect(rawError).toBeInstanceOf(EventCenterError);
    expect((rawError as EventCenterError).status).toBe(500);
    expect((rawError as EventCenterError).problem).toEqual({});
    expect(String((rawError as Error).message)).toBe("HTTP 500");
    expect(String((rawError as Error).message)).not.toContain("secret=abc");
  });
});

describe("listDeliveries", () => {
  test("lists deliveries with a scoped query object and authorization", async () => {
    const page = {
      items: [
        { id: "del-1", subscription_id: "sub-1", consumer_id: "cons-1", event_id: "ev-1", status: "retry", attempt_count: 2, max_attempts: 6, next_attempt_at: "2026-01-01T00:01:00Z", created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:30Z" },
      ],
      next_cursor: "cursor-2",
    };
    const { client, calls } = recordingClient(() => Response.json(page));
    const result = await client.listDeliveries({ subscription_id: "sub-1", event_id: "ev-1", status: "retry", limit: 25, cursor: "cursor-1" });
    expect(result).toEqual(page);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("GET");
    expect(calls[0]!.headers.Authorization).toBe("Bearer tok");
    expect(calls[0]!.body).toBeUndefined();
    const url = new URL(calls[0]!.url);
    expect(url.pathname).toBe("/api/v1/deliveries");
    expect(Object.fromEntries(url.searchParams)).toEqual({ subscription_id: "sub-1", event_id: "ev-1", status: "retry", limit: "25", cursor: "cursor-1" });

    calls.length = 0;
    await client.listDeliveries({ subscription_id: "sub-2" });
    expect(calls[0]!.url).toBe("https://ec.test/api/v1/deliveries?subscription_id=sub-2");

    calls.length = 0;
    await client.listDeliveries();
    expect(calls[0]!.url).toBe("https://ec.test/api/v1/deliveries");

    calls.length = 0;
    await client.listDeliveries({ subscription_id: "sub-3", consumer_id: "cons-other", token: "leak" } as any);
    expect(calls[0]!.url).toBe("https://ec.test/api/v1/deliveries?subscription_id=sub-3");

    calls.length = 0;
    for (const badQuery of [null, "subscription_id=sub-1", []]) {
      await expect(client.listDeliveries(badQuery as any)).rejects.toThrow(/query object/i);
    }
    expect(calls).toHaveLength(0);
  });

  test("keeps Problem Details on delivery list errors and never copies non-JSON error bodies", async () => {
    let mode: "problem" | "text" = "problem";
    const { client } = recordingClient(() => {
      if (mode === "problem") return Response.json({ title: "Forbidden", status: 403, detail: "subscription not owned by this consumer" }, { status: 403 });
      return new Response("lease_token=secret-lease", { status: 502, headers: { "Content-Type": "text/plain" } });
    });
    const problemError = await client.listDeliveries({ subscription_id: "sub-foreign" }).catch((error) => error);
    expect(problemError).toBeInstanceOf(EventCenterError);
    expect((problemError as EventCenterError).status).toBe(403);
    expect((problemError as EventCenterError).message).toBe("subscription not owned by this consumer");
    mode = "text";
    const rawError = await client.listDeliveries({ subscription_id: "sub-1" }).catch((error) => error);
    expect(rawError).toBeInstanceOf(EventCenterError);
    expect((rawError as EventCenterError).status).toBe(502);
    expect((rawError as EventCenterError).problem).toEqual({});
    expect(String((rawError as Error).message)).toBe("HTTP 502");
    expect(String((rawError as Error).message)).not.toContain("secret-lease");
  });
});

describe("replayEvent", () => {
  const delivery = {
    id: "del-replay",
    subscription_id: "sub-1",
    consumer_id: "cons-1",
    event_id: "ev-1",
    status: "pending",
    attempt_count: 0,
    max_attempts: 6,
    next_attempt_at: "2026-01-01T00:00:00Z",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  };

  test("replays one event to one subscription with idempotency header and body", async () => {
    const { client, calls } = recordingClient(() => Response.json(delivery));
    const result = await client.replayEvent("ev-1", "sub-1", "key-123");
    expect(result).toEqual(delivery);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.url).toBe("https://ec.test/api/v1/events/ev-1/replay");
    expect(calls[0]!.headers.Authorization).toBe("Bearer tok");
    expect(calls[0]!.headers["Content-Type"]).toBe("application/json");
    expect(calls[0]!.headers["Idempotency-Key"]).toBe("key-123");
    expect(calls[0]!.body).toEqual({ subscription_id: "sub-1" });
  });

  test("sends the same idempotency key on an explicit retry and never retries by itself", async () => {
    const { client, calls } = recordingClient(() => Response.json(delivery));
    const first = await client.replayEvent("ev-1", "sub-1", "stable-key");
    const second = await client.replayEvent("ev-1", "sub-1", "stable-key");
    expect(first).toEqual(delivery);
    expect(second).toEqual(delivery);
    expect(calls).toHaveLength(2);
    expect(calls.map((call) => call.headers["Idempotency-Key"])).toEqual(["stable-key", "stable-key"]);
    expect(calls.map((call) => call.body)).toEqual([{ subscription_id: "sub-1" }, { subscription_id: "sub-1" }]);

    calls.length = 0;
    const failing = recordingClient(() => new Response("upstream failure token=secret", { status: 503, headers: { "Content-Type": "text/plain" } }));
    const unavailable = await failing.client.replayEvent("ev-1", "sub-1", "key-503").catch((error) => error);
    expect(unavailable).toBeInstanceOf(EventCenterError);
    expect((unavailable as EventCenterError).status).toBe(503);
    expect(String((unavailable as Error).message)).not.toContain("secret");
    expect(failing.calls).toHaveLength(1);
  });

  test("surfaces 409 conflicts as EventCenterError without automatic resend and rejects an empty idempotency key without a request", async () => {
    const { client, calls } = recordingClient(() =>
      Response.json({ title: "Conflict", status: 409, detail: "idempotency key reused with a different payload" }, { status: 409 }),
    );
    const conflict = await client.replayEvent("ev-1", "sub-1", "key-conflict").catch((error) => error);
    expect(conflict).toBeInstanceOf(EventCenterError);
    expect((conflict as EventCenterError).status).toBe(409);
    expect((conflict as EventCenterError).message).toBe("idempotency key reused with a different payload");
    expect((conflict as EventCenterError).problem.detail).toBe("idempotency key reused with a different payload");
    expect(calls).toHaveLength(1);

    calls.length = 0;
    for (const badKey of ["", undefined as any, "x".repeat(201)]) {
      await expect(client.replayEvent("ev-1", "sub-1", badKey)).rejects.toThrow(/idempotencyKey/i);
    }
    expect(calls).toHaveLength(0);
  });
});

describe("events_ensure_subscription", () => {
  const existing = {
    id: "sub-existing",
    consumer_id: "cons-1",
    source_id: "src-1",
    title: "Existing alerts",
    enabled: true,
    filter: { types: ["github.issue.opened"] },
  };

  test("creates a missing subscription once with the exact body, defaulting the filter, and reports changed true", async () => {
    const { client, calls } = fakeSubscriptionClient();
    const tools = createAgentTools({ client, consumerId: "cons-1" });
    const filter = { types: ["github.issue.opened"], exclude_actors: ["dependabot[bot]"] };
    const result: any = await tools.events_ensure_subscription({ consumer_id: "cons-1", source_id: "src-1", title: "Deploy alerts", filter });
    expect(result.changed).toBe(true);
    expect(result.subscription).toEqual({ id: "sub-new", consumer_id: "cons-1", source_id: "src-1", title: "Deploy alerts", filter });
    expect("pending_repair" in result).toBe(false);
    expect(calls.map((call) => call.method)).toEqual(["listSubscriptions", "createSubscription"]);
    expect(calls[0]!.args[0]).toBe("?consumer_id=cons-1&source_id=src-1&limit=50");
    expect(calls[1]!.args[0]).toEqual({ consumer_id: "cons-1", source_id: "src-1", title: "Deploy alerts", filter });

    calls.length = 0;
    const defaulted: any = await tools.events_ensure_subscription({ consumer_id: "cons-1", source_id: "src-2", title: "Deploy alerts" });
    expect(defaulted.changed).toBe(true);
    expect(calls[1]!.args[0]).toEqual({ consumer_id: "cons-1", source_id: "src-2", title: "Deploy alerts", filter: {} });
    expect(calls.some((call) => call.method === "patchSubscription")).toBe(false);
  });

  test("reuses an exact enabled match across pages and reports changed false without writing", async () => {
    let page = 0;
    const { client, calls } = fakeSubscriptionClient({
      async listSubscriptions() {
        page++;
        if (page === 1) return { items: [{ ...existing, id: "sub-other", consumer_id: "cons-2" }], next_cursor: "page-2" };
        return { items: [existing] };
      },
    });
    const tools = createAgentTools({ client, consumerId: "cons-1" });
    const result: any = await tools.events_ensure_subscription({ consumer_id: "cons-1", source_id: "src-1", title: "Existing alerts", filter: { types: ["github.issue.opened"] } });
    expect(result.changed).toBe(false);
    expect(result.subscription).toBe(existing);
    expect("pending_repair" in result).toBe(false);
    expect(calls.map((call) => call.method)).toEqual(["listSubscriptions", "listSubscriptions"]);
    expect(calls[0]!.args[0]).toBe("?consumer_id=cons-1&source_id=src-1&limit=50");
    expect(calls[1]!.args[0]).toBe("?consumer_id=cons-1&source_id=src-1&limit=50&cursor=page-2");
  });

  test("reports disabled and filter-mismatched subscriptions as pending_repair and never overwrites", async () => {
    const disabled = { ...existing, enabled: false };
    const disabledRun = fakeSubscriptionClient({ async listSubscriptions() { return { items: [disabled] }; } });
    const disabledResult: any = await createAgentTools({ client: disabledRun.client, consumerId: "cons-1" })
      .events_ensure_subscription({ consumer_id: "cons-1", source_id: "src-1", title: "Existing alerts", filter: { types: ["github.issue.opened"] } });
    expect(disabledResult.changed).toBe(false);
    expect(disabledResult.subscription).toBe(disabled);
    expect(disabledResult.pending_repair).toEqual({
      repository: "*",
      sourceId: "src-1",
      reason: "subscription_disabled",
      webhookUrl: "",
      subscriptionId: "sub-existing",
    });
    expect(disabledRun.calls.map((call) => call.method)).toEqual(["listSubscriptions"]);

    const mismatched = { ...existing, filter: { types: ["github.issue.opened"], conditions: [{ field: "action", operator: "in", values: ["closed"] }] } };
    const mismatchRun = fakeSubscriptionClient({ async listSubscriptions() { return { items: [mismatched] }; } });
    const mismatchResult: any = await createAgentTools({ client: mismatchRun.client, consumerId: "cons-1" })
      .events_ensure_subscription({ consumer_id: "cons-1", source_id: "src-1", title: "Existing alerts", filter: { types: ["github.issue.opened"] } });
    expect(mismatchResult.changed).toBe(false);
    expect(mismatchResult.subscription).toBe(mismatched);
    expect(mismatchResult.subscription.filter).toEqual(mismatched.filter);
    expect(mismatchResult.pending_repair).toEqual({
      repository: "*",
      sourceId: "src-1",
      reason: "subscription_filter_mismatch",
      webhookUrl: "",
      subscriptionId: "sub-existing",
    });
    expect(mismatchRun.calls.map((call) => call.method)).toEqual(["listSubscriptions"]);
  });

  test("recovers a 409 create conflict by re-listing and rethrows when the subscription is still missing", async () => {
    let lists = 0;
    const recoveredRun = fakeSubscriptionClient({
      async listSubscriptions() {
        lists++;
        return lists === 1 ? { items: [] } : { items: [existing] };
      },
      async createSubscription() {
        throw new EventCenterError(409, { title: "Conflict" });
      },
    });
    const recovered: any = await createAgentTools({ client: recoveredRun.client, consumerId: "cons-1" })
      .events_ensure_subscription({ consumer_id: "cons-1", source_id: "src-1", title: "Existing alerts", filter: { types: ["github.issue.opened"] } });
    expect(recovered.changed).toBe(false);
    expect(recovered.subscription).toBe(existing);
    expect("pending_repair" in recovered).toBe(false);
    expect(recoveredRun.calls.map((call) => call.method)).toEqual(["listSubscriptions", "createSubscription", "listSubscriptions"]);

    let stillMissingLists = 0;
    const missingRun = fakeSubscriptionClient({
      async listSubscriptions() {
        stillMissingLists++;
        return { items: [] };
      },
      async createSubscription() {
        throw new EventCenterError(409, { title: "Conflict" });
      },
    });
    const missingError = await createAgentTools({ client: missingRun.client, consumerId: "cons-1" })
      .events_ensure_subscription({ consumer_id: "cons-1", source_id: "src-1", title: "Existing alerts", filter: {} }).catch((error) => error);
    expect(missingError).toBeInstanceOf(EventCenterError);
    expect((missingError as EventCenterError).status).toBe(409);
    expect(stillMissingLists).toBe(2);
    expect(missingRun.calls.map((call) => call.method)).toEqual(["listSubscriptions", "createSubscription", "listSubscriptions"]);
  });

  test("authorizes before any subscription read or write", async () => {
    const deniedRun = fakeSubscriptionClient();
    const operations: string[] = [];
    const deniedTools = createAgentTools({
      client: deniedRun.client,
      consumerId: "cons-1",
      authorize: async (request: any) => {
        operations.push(request.operation);
        throw new Error("not approved");
      },
    });
    await expect(deniedTools.events_ensure_subscription({ consumer_id: "cons-1", source_id: "src-1", title: "Alerts" })).rejects.toBeInstanceOf(AuthorizationError);
    expect(operations).toEqual(["subscribe"]);
    expect(deniedRun.calls).toEqual([]);

    const allowedRun = fakeSubscriptionClient();
    const allowedOperations: Array<{ operation: string; repository: string }> = [];
    const allowedTools = createAgentTools({
      client: allowedRun.client,
      consumerId: "cons-1",
      authorize: async (request: any) => { allowedOperations.push(request); },
    });
    await allowedTools.events_ensure_subscription({ consumer_id: "cons-1", source_id: "src-1", title: "Alerts" });
    expect(allowedOperations).toEqual([{ operation: "subscribe", repository: "*" }]);
    expect(allowedRun.calls.map((call) => call.method)).toEqual(["listSubscriptions", "createSubscription"]);
  });

  test("rejects invalid filters and missing ids before any request", async () => {
    for (const badFilter of [null, "x", [], 5]) {
      const run = fakeSubscriptionClient();
      const tools = createAgentTools({ client: run.client });
      await expect(tools.events_ensure_subscription({ consumer_id: "cons-1", source_id: "src-1", title: "Alerts", filter: badFilter as any })).rejects.toThrow(/filter/i);
      expect(run.calls).toEqual([]);
    }
    const missingSource = fakeSubscriptionClient();
    await expect(createAgentTools({ client: missingSource.client, consumerId: "cons-1" }).events_ensure_subscription({ consumer_id: "cons-1", source_id: "", title: "Alerts" })).rejects.toThrow(/source_id/i);
    expect(missingSource.calls).toEqual([]);
    const missingConsumer = fakeSubscriptionClient();
    await expect(createAgentTools({ client: missingConsumer.client }).events_ensure_subscription({ source_id: "src-1", title: "Alerts" } as any)).rejects.toThrow(/consumer/i);
    expect(missingConsumer.calls).toEqual([]);
  });

  test("negotiates rules health through the client before creating a rules subscription", async () => {
    let health: any = { status: "ok", version: "test", subscription_rules: true, subscription_rule_format: "single_type_v1" };
    const { client, calls } = recordingClient(({ method, url }) => {
      if (url.pathname === "/healthz") return Response.json(health);
      if (url.pathname === "/api/v1/subscriptions" && method === "GET") return Response.json({ items: [] });
      if (url.pathname === "/api/v1/subscriptions" && method === "POST") return Response.json({ id: "sub-rules", consumer_id: "cons-1", source_id: "src-1", title: "Rules alerts", enabled: true, filter: { rules: [{ type: "github.issue.opened" }] } }, { status: 201 });
      return new Response("not found", { status: 404 });
    });
    const tools = createAgentTools({ client, consumerId: "cons-1" });
    const rules = [{ type: "github.issue.opened" }];
    const result: any = await tools.events_ensure_subscription({ consumer_id: "cons-1", source_id: "src-1", title: "Rules alerts", filter: { rules } });
    expect(result.changed).toBe(true);
    expect(result.subscription.id).toBe("sub-rules");
    expect(calls.map((call) => `${call.method} ${new URL(call.url).pathname}`)).toEqual([
      "GET /api/v1/subscriptions",
      "GET /healthz",
      "POST /api/v1/subscriptions",
    ]);
    expect(calls[2]!.body).toEqual({ consumer_id: "cons-1", source_id: "src-1", title: "Rules alerts", filter: { rules } });

    health = { status: "ok", version: "old" };
    calls.length = 0;
    await expect(tools.events_ensure_subscription({ consumer_id: "cons-1", source_id: "src-1", title: "Rules alerts", filter: { rules } })).rejects.toBeInstanceOf(SubscriptionRulesUnsupportedError);
    expect(calls.map((call) => `${call.method} ${new URL(call.url).pathname}`)).toEqual(["GET /api/v1/subscriptions", "GET /healthz"]);
  });
});

describe("events_subscribe compatibility", () => {
  const existing = {
    id: "sub-existing",
    consumer_id: "cons-1",
    source_id: "src-1",
    title: "Existing alerts",
    enabled: true,
    filter: { types: ["github.issue.opened"] },
  };

  test("keeps the old return shapes, filtering, authorization and no-overwrite behavior", async () => {
    const createdRun = fakeSubscriptionClient();
    const operations: string[] = [];
    const creatingTools = createAgentTools({
      client: createdRun.client,
      consumerId: "cons-1",
      authorize: async (request: any) => { operations.push(request.operation); },
    });
    const created: any = await creatingTools.events_subscribe({ consumer_id: "cons-1", source_id: "src-1", title: "Issue alerts", filter: { types: ["github.issue.opened"] } });
    expect(created).toEqual({ id: "sub-new", consumer_id: "cons-1", source_id: "src-1", title: "Issue alerts", filter: { types: ["github.issue.opened"] } });
    expect("changed" in created).toBe(false);
    expect(operations).toEqual(["subscribe"]);

    const reusedRun = fakeSubscriptionClient({ async listSubscriptions() { return { items: [existing] }; } });
    const reused: any = await createAgentTools({ client: reusedRun.client, consumerId: "cons-1" })
      .events_subscribe({ consumer_id: "cons-1", source_id: "src-1", title: "Existing alerts", filter: { types: ["github.issue.opened"] } });
    expect(reused).toBe(existing);
    expect(reusedRun.calls.map((call) => call.method)).toEqual(["listSubscriptions"]);

    const disabled = { ...existing, enabled: false };
    const disabledRun = fakeSubscriptionClient({ async listSubscriptions() { return { items: [disabled] }; } });
    const pending: any = await createAgentTools({ client: disabledRun.client, consumerId: "cons-1" })
      .events_subscribe({ consumer_id: "cons-1", source_id: "src-1", title: "Existing alerts", filter: { types: ["github.issue.opened"] } });
    expect(pending).toEqual({
      subscription: disabled,
      pending_repair: { repository: "*", sourceId: "src-1", reason: "subscription_disabled", webhookUrl: "", subscriptionId: "sub-existing" },
    });
    expect("changed" in pending).toBe(false);

    const deniedRun = fakeSubscriptionClient();
    const deniedTools = createAgentTools({ client: deniedRun.client, authorize: async () => { throw new Error("no"); } });
    await expect(deniedTools.events_subscribe({ consumer_id: "cons-1", source_id: "src-1", title: "Issue alerts" })).rejects.toBeInstanceOf(AuthorizationError);
    expect(deniedRun.calls).toEqual([]);
  });

  test("keeps the legacy pass-through createSubscription path when consumer_id or source_id is not a string", async () => {
    const run = fakeSubscriptionClient();
    const tools = createAgentTools({ client: run.client });
    const result: any = await tools.events_subscribe({ consumer_id: 5, source_id: "src-1", title: "Legacy alerts" });
    expect(result.id).toBe("sub-new");
    expect(run.calls).toEqual([{ method: "createSubscription", args: [{ consumer_id: 5, source_id: "src-1", title: "Legacy alerts" }] }]);
  });
});
