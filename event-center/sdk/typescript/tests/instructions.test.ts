import { describe, expect, test } from "bun:test";
import { EventCenterClient, EventCenterError, ReceiverClient, createAgentTools } from "../src/index.ts";

const TOKEN = "rcv_abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const BASE = "https://events.example.com";
const SECRET_SENTINEL = "DO_NOT_ECHO_INSTRUCTIONS_SENTINEL";

type RecordedCall = {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
};

function recordFetch(handler?: (call: RecordedCall) => Response | Promise<Response>) {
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
    };
    calls.push(call);
    if (handler) return handler(call);
    return Response.json({ id: "sub-1", title: "Alerts", filters: {} }, { status: call.method === "POST" ? 201 : 200 });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

function managementClient(handler?: (call: RecordedCall) => Response | Promise<Response>) {
  const recorded = recordFetch(handler);
  const client = new EventCenterClient({
    baseUrl: "https://ec.test",
    apiKey: "tok",
    fetch: recorded.fetchImpl,
  });
  return { client, ...recorded };
}

function receiverClient(handler?: (call: RecordedCall) => Response | Promise<Response>) {
  const recorded = recordFetch(handler);
  const client = new ReceiverClient({
    baseUrl: BASE,
    token: TOKEN,
    fetch: recorded.fetchImpl,
  });
  return { client, ...recorded };
}

describe("SDK management subscription instructions input", () => {
  test("createSubscription sends valid multiline instructions unchanged, including 16000 astral code points", async () => {
    const { client, calls } = managementClient();
    const instructions = "Follow these rules:\n- keep **Markdown** literal\n- quote `code`";
    await client.createSubscription({ consumer_id: "c1", source_id: "s1", title: "Deploy notes", instructions });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.url).toBe("https://ec.test/api/v1/subscriptions");
    expect(calls[0]!.body).toEqual({ consumer_id: "c1", source_id: "s1", title: "Deploy notes", instructions });

    const emoji = "😀".repeat(16000);
    expect(Array.from(emoji)).toHaveLength(16000);
    calls.length = 0;
    await client.createSubscription({ consumer_id: "c1", source_id: "s1", title: "Deploy notes", instructions: emoji });
    expect(calls).toHaveLength(1);
    expect((calls[0]!.body as { instructions: string }).instructions).toBe(emoji);
  });

  test("createSubscription rejects null, NUL and oversized instructions before any request", async () => {
    const invalid = [
      null,
      17,
      { text: "nested" },
      "abc\u0000def",
      SECRET_SENTINEL + "\u0000",
      "😀".repeat(16001),
      SECRET_SENTINEL + "😀".repeat(16000),
    ];
    for (const instructions of invalid) {
      const { client, calls } = managementClient();
      const error = await client
        .createSubscription({ consumer_id: "c1", source_id: "s1", title: "Deploy notes", instructions } as never)
        .catch((err) => err);
      expect(error).toBeInstanceOf(TypeError);
      expect(calls).toHaveLength(0);
      expect(String((error as Error).message)).not.toContain(SECRET_SENTINEL);
      expect(String((error as Error).message)).not.toContain("😀");
    }
  });

  test("patchSubscription requires a paired non-negative integer expected_revision", async () => {
    const { client, calls } = managementClient();
    const error = await client.patchSubscription("sub-1", { instructions: "new text" }).catch((err) => err);
    expect(error).toBeInstanceOf(TypeError);
    expect(calls).toHaveLength(0);

    const orphanRevision = await client
      .patchSubscription("sub-1", { expected_revision: 2 } as never)
      .catch((err) => err);
    expect(orphanRevision).toBeInstanceOf(TypeError);
    expect(calls).toHaveLength(0);

    for (const expected_revision of [-1, 1.5, "1", null, undefined, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      const result = await client
        .patchSubscription("sub-1", { instructions: "x", expected_revision } as never)
        .catch((err) => err);
      expect(result).toBeInstanceOf(TypeError);
      expect(calls).toHaveLength(0);
    }

    for (const expected_revision of [0, 1, Number.MAX_SAFE_INTEGER]) {
      calls.length = 0;
      const payload = { instructions: "line 1\nline 2", expected_revision };
      await client.patchSubscription("sub-1", payload);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.method).toBe("PATCH");
      expect(calls[0]!.url).toBe("https://ec.test/api/v1/subscriptions/sub-1");
      expect(calls[0]!.body).toEqual(payload);
    }
  });

  test("patchSubscription accepts empty string clear, rejects NUL/oversized/null without echoing content", async () => {
    const { client, calls } = managementClient();
    await client.patchSubscription("sub-1", { instructions: "", expected_revision: 3 });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body).toEqual({ instructions: "", expected_revision: 3 });

    const invalid = [
      null,
      "bad\u0000text",
      SECRET_SENTINEL + "\u0000",
      "😀".repeat(16001),
      SECRET_SENTINEL + "😀".repeat(16000),
      42,
    ];
    for (const instructions of invalid) {
      calls.length = 0;
      const err = await client
        .patchSubscription("sub-1", { instructions, expected_revision: 0 } as never)
        .catch((caught) => caught);
      expect(err).toBeInstanceOf(TypeError);
      expect(calls).toHaveLength(0);
      expect(String((err as Error).message)).not.toContain(SECRET_SENTINEL);
      expect(String((err as Error).message)).not.toContain("😀");
    }
  });

  test("filter or enabled patches stay free of instruction fields and pass through", async () => {
    const { client, calls } = managementClient();
    await client.patchSubscription("sub-1", { enabled: false });
    await client.patchSubscription("sub-1", { filter: { types: ["github.issue.opened"] } });
    await client.patchSubscription("sub-1", {
      filter: { types: ["github.issue.opened"] },
      instructions: "keep **inside**",
      expected_revision: 4,
    });
    expect(calls.map((call) => call.body)).toEqual([
      { enabled: false },
      { filter: { types: ["github.issue.opened"] } },
      { filter: { types: ["github.issue.opened"] }, instructions: "keep **inside**", expected_revision: 4 },
    ]);
  });

  test("409 instructions_conflict surfaces as EventCenterError without retry", async () => {
    const { client, calls } = managementClient(
      () =>
        Response.json(
          {
            type: "about:blank#instructions_conflict",
            title: "Instructions conflict",
            status: 409,
            detail: "instructions_revision is stale",
          },
          { status: 409, headers: { "Content-Type": "application/problem+json" } },
        ),
    );
    const error = await client
      .patchSubscription("sub-1", { instructions: "draft", expected_revision: 1 })
      .catch((err) => err);
    expect(error).toBeInstanceOf(EventCenterError);
    expect((error as EventCenterError).status).toBe(409);
    expect((error as EventCenterError).problem.type).toBe("about:blank#instructions_conflict");
    expect(calls).toHaveLength(1);
  });
});

describe("SDK Receiver patch input validation", () => {
  test("accepts exactly {enabled} and exactly {instructions, expected_revision} as distinct shapes", async () => {
    const { client, calls } = receiverClient();
    await client.patchSubscription("sub-1", { enabled: false });
    await client.patchSubscription("sub-1", { instructions: "line 1\nline 2", expected_revision: 1 });
    await client.patchSubscription("sub-1", { instructions: "", expected_revision: 2 });
    await client.patchSubscription("sub-1", { instructions: "😀".repeat(16000), expected_revision: 0 });
    expect(calls.map((call) => call.method)).toEqual(["PATCH", "PATCH", "PATCH", "PATCH"]);
    expect(calls.every((call) => call.url === "https://events.example.com/api/v1/receiver/subscriptions/sub-1")).toBe(true);
    expect(calls.every((call) => call.headers.authorization === `Bearer ${TOKEN}`)).toBe(true);
    expect(calls[0]!.body).toEqual({ enabled: false });
    expect(calls[1]!.body).toEqual({ instructions: "line 1\nline 2", expected_revision: 1 });
    expect(calls[2]!.body).toEqual({ instructions: "", expected_revision: 2 });
    expect(calls[3]!.body).toEqual({ instructions: "😀".repeat(16000), expected_revision: 0 });
  });

  test("returns subscription instruction metadata from the receiver response", async () => {
    const subscription = {
      id: "sub-1",
      consumer_id: "cons-1",
      source_id: "src-1",
      title: "Receiver alerts",
      enabled: true,
      filter: {},
      scope_mode: "current",
      instructions: "updated",
      instructions_revision: 5,
      instructions_updated_at: "2027-01-01T00:00:00Z",
      instructions_updated_by: "receiver",
      created_at: "2027-01-01T00:00:00Z",
      updated_at: "2027-01-01T00:00:00Z",
    };
    const { client } = receiverClient(() => Response.json(subscription));
    expect(await client.patchSubscription("sub-1", { instructions: "updated", expected_revision: 4 })).toEqual(
      subscription,
    );
  });

  test("rejects mixed, incomplete, extra-key, null, invalid type and invalid revision inputs without requests", async () => {
    const invalid: unknown[] = [
      null,
      undefined,
      [],
      "enabled",
      {},
      { enabled: true, instructions: "x", expected_revision: 0 },
      { enabled: true, filter: {} },
      { enabled: true, extra: 1 },
      { instructions: "x" },
      { expected_revision: 0 },
      { instructions: null, expected_revision: 0 },
      { instructions: "x", expected_revision: null },
      { instructions: 123, expected_revision: 0 },
      { instructions: "x", expected_revision: "0" },
      { instructions: "x", expected_revision: -1 },
      { instructions: "x", expected_revision: 0.5 },
      { instructions: "x", expected_revision: Number.NaN },
      { instructions: "x", expected_revision: Number.POSITIVE_INFINITY },
      { instructions: "x", expected_revision: Number.MAX_SAFE_INTEGER + 1 },
      { instructions: "x", expected_revision: 0, filter: {} },
      { instructions: "x", expected_revision: 0, enabled: false },
      { enabled: true, expected_revision: 0 },
      { enabled: null },
    ];
    for (const input of invalid) {
      const { client, calls } = receiverClient();
      const err = await client.patchSubscription("sub-1", input as never).catch((caught) => caught);
      expect(err).toBeInstanceOf(TypeError);
      expect(calls).toHaveLength(0);
    }
  });

  test("rejects NUL and overlong instructions without leaking body content", async () => {
    const invalid = [SECRET_SENTINEL + "\u0000", "😀".repeat(16001), SECRET_SENTINEL + "😀".repeat(16000)];
    for (const instructions of invalid) {
      const { client, calls } = receiverClient();
      const err = await client
        .patchSubscription("sub-1", { instructions, expected_revision: 0 } as never)
        .catch((caught) => caught);
      expect(err).toBeInstanceOf(TypeError);
      expect(calls).toHaveLength(0);
      expect(String((err as Error).message)).not.toContain(SECRET_SENTINEL);
      expect(String((err as Error).message)).not.toContain("😀");
    }
  });

  test("propagates 409 instructions_conflict from receiver patch with no retry", async () => {
    const { client, calls } = receiverClient(() =>
      Response.json(
        {
          type: "about:blank#instructions_conflict",
          title: "Conflict",
          status: 409,
          detail: "stale revision",
        },
        { status: 409 },
      ),
    );
    const err = await client
      .patchSubscription("sub-1", { instructions: "draft", expected_revision: 1 })
      .catch((caught) => caught);
    expect(err).toBeInstanceOf(EventCenterError);
    expect((err as EventCenterError).status).toBe(409);
    expect((err as EventCenterError).problem.type).toBe("about:blank#instructions_conflict");
    expect(calls).toHaveLength(1);
  });
});

describe("SDK management tools subscription instructions", () => {
  function toolFetch(existingItems: Array<Record<string, unknown>>, createdId = "sub-created") {
    return recordFetch((call) => {
      if (call.method === "GET" && call.url.startsWith("https://ec.test/api/v1/subscriptions")) {
        return Response.json({ items: existingItems });
      }
      if (call.method === "POST" && call.url === "https://ec.test/api/v1/subscriptions") {
        return Response.json({ id: createdId, ...(call.body as object) }, { status: 201 });
      }
      return Response.json({ title: "unexpected" }, { status: 404 });
    });
  }

  test("events_ensure_subscription creates with instructions and validates explicit input before fetching", async () => {
    const created = toolFetch([]);
    const client = new EventCenterClient({ baseUrl: "https://ec.test", apiKey: "tok", fetch: created.fetchImpl });
    const tools = createAgentTools({ client, consumerId: "c1" });
    const result: any = await tools.events_ensure_subscription({
      consumer_id: "c1",
      source_id: "s1",
      title: "Deploy notes",
      instructions: "line 1\nline 2",
    });
    expect(result.changed).toBe(true);
    expect(result.subscription.instructions).toBe("line 1\nline 2");
    expect(created.calls.map((call) => call.method)).toEqual(["GET", "POST"]);
    expect(created.calls[1]!.body).toEqual({
      consumer_id: "c1",
      source_id: "s1",
      title: "Deploy notes",
      filter: {},
      instructions: "line 1\nline 2",
    });

    for (const instructions of [null, "bad\u0000", "😀".repeat(16001), 42]) {
      const invalid = toolFetch([]);
      const invalidClient = new EventCenterClient({ baseUrl: "https://ec.test", apiKey: "tok", fetch: invalid.fetchImpl });
      const invalidTools = createAgentTools({ client: invalidClient, consumerId: "c1" });
      const err = await invalidTools
        .events_ensure_subscription({ consumer_id: "c1", source_id: "s1", title: "Deploy notes", instructions } as never)
        .catch((caught) => caught);
      expect(err).toBeInstanceOf(TypeError);
      expect(invalid.calls).toHaveLength(0);
    }
  });

  test("events_ensure_subscription reuses matching instructions, reports mismatch as pending_repair, and does not compare omitted instructions", async () => {
    const existing = {
      id: "sub-1",
      consumer_id: "c1",
      source_id: "s1",
      title: "Stored notes",
      enabled: true,
      filter: {},
      instructions: "stored instructions",
      instructions_revision: 2,
    };
    const same = toolFetch([existing]);
    const sameTools = createAgentTools({
      client: new EventCenterClient({ baseUrl: "https://ec.test", apiKey: "tok", fetch: same.fetchImpl }),
      consumerId: "c1",
    });
    const sameResult: any = await sameTools.events_ensure_subscription({
      consumer_id: "c1",
      source_id: "s1",
      title: "Stored notes",
      instructions: "stored instructions",
    });
    expect(sameResult.changed).toBe(false);
    expect("pending_repair" in sameResult).toBe(false);
    expect(same.calls.map((call) => call.method)).toEqual(["GET"]);

    const mismatch = toolFetch([existing]);
    const mismatchTools = createAgentTools({
      client: new EventCenterClient({ baseUrl: "https://ec.test", apiKey: "tok", fetch: mismatch.fetchImpl }),
      consumerId: "c1",
    });
    const mismatchResult: any = await mismatchTools.events_ensure_subscription({
      consumer_id: "c1",
      source_id: "s1",
      title: "Stored notes",
      instructions: "different instructions",
    });
    expect(mismatchResult.changed).toBe(false);
    expect(mismatchResult.subscription).toEqual(existing);
    expect(mismatchResult.pending_repair).toEqual({
      repository: "*",
      sourceId: "s1",
      reason: "subscription_instructions_mismatch",
      webhookUrl: "",
      subscriptionId: "sub-1",
    });
    expect(mismatch.calls.map((call) => call.method)).toEqual(["GET"]);

    const omitted = toolFetch([existing]);
    const omittedTools = createAgentTools({
      client: new EventCenterClient({ baseUrl: "https://ec.test", apiKey: "tok", fetch: omitted.fetchImpl }),
      consumerId: "c1",
    });
    const omittedResult: any = await omittedTools.events_ensure_subscription({ consumer_id: "c1", source_id: "s1", title: "Stored notes" });
    expect(omittedResult.changed).toBe(false);
    expect("pending_repair" in omittedResult).toBe(false);

    const legacy = { id: "sub-old", consumer_id: "c1", source_id: "s1", title: "Stored notes", enabled: true, filter: {} };
    const empty = toolFetch([legacy]);
    const emptyTools = createAgentTools({
      client: new EventCenterClient({ baseUrl: "https://ec.test", apiKey: "tok", fetch: empty.fetchImpl }),
      consumerId: "c1",
    });
    const emptyResult: any = await emptyTools.events_ensure_subscription({
      consumer_id: "c1",
      source_id: "s1",
      title: "Stored notes",
      instructions: "",
    });
    expect(emptyResult.changed).toBe(false);
    expect("pending_repair" in emptyResult).toBe(false);
  });

  test("events_subscribe forwards explicit instructions on create and preserves the legacy pass-through path", async () => {
    const created = toolFetch([]);
    const tools = createAgentTools({
      client: new EventCenterClient({ baseUrl: "https://ec.test", apiKey: "tok", fetch: created.fetchImpl }),
      consumerId: "c1",
    });
    const result: any = await tools.events_subscribe({
      consumer_id: "c1",
      source_id: "s1",
      title: "Issue watch",
      filter: { types: ["github.issue.opened"] },
      instructions: "created via subscribe",
    });
    expect(result.instructions).toBe("created via subscribe");
    expect(created.calls[1]!.body).toEqual({
      consumer_id: "c1",
      source_id: "s1",
      title: "Issue watch",
      filter: { types: ["github.issue.opened"] },
      instructions: "created via subscribe",
    });

    const existing = {
      id: "sub-1",
      consumer_id: "c1",
      source_id: "s1",
      title: "Issue watch",
      enabled: true,
      filter: { types: ["github.issue.opened"] },
      instructions: "stored",
    };
    const mismatch = toolFetch([existing]);
    const mismatchTools = createAgentTools({
      client: new EventCenterClient({ baseUrl: "https://ec.test", apiKey: "tok", fetch: mismatch.fetchImpl }),
      consumerId: "c1",
    });
    const mismatchResult: any = await mismatchTools.events_subscribe({
      consumer_id: "c1",
      source_id: "s1",
      title: "Issue watch",
      filter: { types: ["github.issue.opened"] },
      instructions: "other",
    });
    expect(mismatchResult.pending_repair.reason).toBe("subscription_instructions_mismatch");
    expect(mismatch.calls.map((call) => call.method)).toEqual(["GET"]);
  });
});
