import { describe, expect, test } from "bun:test";
import { EventCenterClient, EventCenterError } from "../src/client.ts";
import { createAgentTools } from "../src/agent-tools.ts";

type RecordedCall = { method: string; url: string; body: unknown };

function recordingClient(handler?: (call: RecordedCall) => Response | Promise<Response>) {
  const calls: RecordedCall[] = [];
  const client = new EventCenterClient({
    baseUrl: "https://ec.test",
    apiKey: "tok",
    fetch: (async (input: any, init: any = {}) => {
      const rawBody = init.body;
      const call: RecordedCall = {
        method: (init.method ?? "GET").toUpperCase(),
        url: String(input),
        body: typeof rawBody === "string" && rawBody.length > 0 ? JSON.parse(rawBody) : undefined,
      };
      calls.push(call);
      if (handler) return handler(call);
      if (call.url.endsWith("/healthz")) {
        return Response.json({ status: "ok", version: "test", subscription_rules: true, subscription_rule_format: "single_type_v1" });
      }
      return Response.json({ id: "sub-1", ...(call.body as object) }, { status: call.method === "POST" ? 201 : 200 });
    }) as any,
  });
  return { client, calls };
}

function fakeToolsClient(overrides: Record<string, (...args: any[]) => Promise<any>> = {}) {
  const calls: Array<{ method: string; args: any[] }> = [];
  const implementation: Record<string, (...args: any[]) => Promise<any>> = {
    listSubscriptions: async () => ({ items: [] }),
    listSources: async () => ({ items: [] }),
    createSource: async (body: any) => ({ source: { id: "src-new", name: body.name, ...body } }),
    createSubscription: async (body: any) => ({ id: "sub-new", ...body }),
    patchSubscription: async () => { throw new Error("must not patch"); },
    patchSource: async () => { throw new Error("must not patch source"); },
    getSource: async () => ({ source: { id: "src-new" }, webhook: { url: "https://events.test/hooks/x" } }),
    rotateWebhookSecret: async () => ({ secret: "s", url: "https://events.test/hooks/x" }),
    ...overrides,
  };
  const client: any = {};
  for (const method of ["listSubscriptions", "listSources", "createSource", "createSubscription", "patchSubscription", "patchSource", "getSource", "rotateWebhookSecret"]) {
    client[method] = async (...args: any[]) => {
      calls.push({ method, args });
      return implementation[method]!(...args);
    };
  }
  return { client, calls };
}

describe("SDK subscription title validation", () => {
  test("createSubscription requires title, trims it before saving and accepts 120 astral code points", async () => {
    const { client, calls } = recordingClient();
    await client.createSubscription({ consumer_id: "c1", source_id: "s1", title: "  Release alerts  ", filter: { types: ["github.release.published"] } });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body).toEqual({
      consumer_id: "c1",
      source_id: "s1",
      title: "Release alerts",
      filter: { types: ["github.release.published"] },
    });

    const emoji = "😀".repeat(120);
    calls.length = 0;
    await client.createSubscription({ consumer_id: "c1", source_id: "s1", title: `  ${emoji}  ` });
    expect(calls).toHaveLength(1);
    expect((calls[0]!.body as { title: string }).title).toBe(emoji);
  });

  test("createSubscription rejects missing, blank, control-character and overlong titles before any request", async () => {
    const invalid: unknown[] = [
      undefined,
      null,
      42,
      "",
      "   ",
      "\t\n",
      "line one\nline two",
      "tab\tinside",
      "nul\u0000inside",
      "del\u007finside",
      "x".repeat(121),
      "😀".repeat(121),
    ];
    for (const title of invalid) {
      const { client, calls } = recordingClient();
      const error = await client
        .createSubscription({ consumer_id: "c1", source_id: "s1", ...(title === undefined ? {} : { title }) } as never)
        .catch((caught) => caught);
      expect(error).toBeInstanceOf(TypeError);
      expect(String((error as Error).message)).toContain("title");
      expect(calls).toHaveLength(0);
    }
  });

  test("patchSubscription makes title optional, trims title-only patches and rejects invalid provided titles before healthz or request", async () => {
    const { client, calls } = recordingClient();
    await client.patchSubscription("sub-1", { title: "  Renamed  " });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("PATCH");
    expect(calls[0]!.body).toEqual({ title: "Renamed" });

    calls.length = 0;
    await client.patchSubscription("sub-1", { enabled: false });
    expect(calls[0]!.body).toEqual({ enabled: false });

    calls.length = 0;
    await client.patchSubscription("sub-1", {
      title: " Combined ",
      filter: { types: ["github.issue.opened"] },
      instructions: "handle carefully",
      expected_revision: 2,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body).toEqual({
      title: "Combined",
      filter: { types: ["github.issue.opened"] },
      instructions: "handle carefully",
      expected_revision: 2,
    });

    const invalid: unknown[] = [undefined, null, 7, "", "   ", "one\ntwo", "bad\u0000text", "bad\u007fdel", "x".repeat(121), "😀".repeat(121)];
    for (const title of invalid) {
      calls.length = 0;
      const error = await client
        .patchSubscription("sub-1", { title, filter: { rules: [{ type: "github.issue.opened" }] } } as never)
        .catch((caught) => caught);
      expect(error).toBeInstanceOf(TypeError);
      expect(String((error as Error).message)).toContain("title");
      expect(calls).toHaveLength(0);
    }
  });

  test("invalid create title is rejected before rules health negotiation", async () => {
    const { client, calls } = recordingClient();
    await expect(
      client.createSubscription({ consumer_id: "c1", source_id: "s1", filter: { rules: [{ type: "github.issue.opened" }] } }),
    ).rejects.toBeInstanceOf(TypeError);
    expect(calls).toHaveLength(0);
  });
});

describe("SDK agent tool title behavior", () => {
  test("events_ensure_subscription requires and validates title, trims it on create and reuses existing subscriptions regardless of title", async () => {
    const invalidValues: unknown[] = [undefined, null, 42, "", "   ", "bad\nline", "x".repeat(121)];
    for (const title of invalidValues) {
      const run = fakeToolsClient();
      const tools = createAgentTools({ client: run.client, consumerId: "c1" });
      const error = await tools
        .events_ensure_subscription({ consumer_id: "c1", source_id: "s1", ...(title === undefined ? {} : { title }) } as never)
        .catch((caught) => caught);
      expect(error).toBeInstanceOf(TypeError);
      expect(String((error as Error).message)).toContain("title");
      expect(run.calls).toHaveLength(0);
    }

    const created = fakeToolsClient();
    const createTools = createAgentTools({ client: created.client, consumerId: "c1" });
    const result: any = await createTools.events_ensure_subscription({
      consumer_id: "c1",
      source_id: "s1",
      title: "  Deploy alerts  ",
      filter: { types: ["github.issue.opened"] },
    });
    expect(result.changed).toBe(true);
    expect(result.subscription.title).toBe("Deploy alerts");
    expect(created.calls.map((call) => call.method)).toEqual(["listSubscriptions", "createSubscription"]);
    expect(created.calls[1]!.args[0]).toEqual({
      consumer_id: "c1",
      source_id: "s1",
      title: "Deploy alerts",
      filter: { types: ["github.issue.opened"] },
    });

    const existing = {
      id: "sub-existing",
      consumer_id: "c1",
      source_id: "s1",
      title: "Stored title",
      enabled: true,
      filter: { types: ["github.issue.opened"] },
    };
    const reused = fakeToolsClient({ listSubscriptions: async () => ({ items: [existing] }) });
    const reuseResult: any = await createAgentTools({ client: reused.client, consumerId: "c1" }).events_ensure_subscription({
      consumer_id: "c1",
      source_id: "s1",
      title: "Different title",
      filter: { types: ["github.issue.opened"] },
    });
    expect(reuseResult.changed).toBe(false);
    expect(reuseResult.subscription).toBe(existing);
    expect("pending_repair" in reuseResult).toBe(false);
    expect(reused.calls.map((call) => call.method)).toEqual(["listSubscriptions"]);
  });

  test("events_subscribe requires and validates title on both create and legacy pass-through paths and never rejects reuse for a different title", async () => {
    for (const title of [undefined, "", "  ", "bad\u0000title", "x".repeat(121)]) {
      const run = fakeToolsClient();
      const tools = createAgentTools({ client: run.client, consumerId: "c1" });
      const input = { consumer_id: "c1", source_id: "s1", ...(title === undefined ? {} : { title }) };
      const error = await tools.events_subscribe(input as never).catch((caught) => caught);
      expect(error).toBeInstanceOf(TypeError);
      expect(String((error as Error).message)).toContain("title");
      expect(run.calls).toHaveLength(0);
    }

    const created = fakeToolsClient();
    const createdResult: any = await createAgentTools({ client: created.client, consumerId: "c1" }).events_subscribe({
      consumer_id: "c1",
      source_id: "s1",
      title: "  Feed watch  ",
    });
    expect(createdResult.title).toBe("Feed watch");
    expect(created.calls.map((call) => call.method)).toEqual(["listSubscriptions", "createSubscription"]);
    expect(created.calls[1]!.args[0]).toEqual({
      consumer_id: "c1",
      source_id: "s1",
      title: "Feed watch",
      filter: {},
    });

    const legacy = fakeToolsClient();
    const legacyResult: any = await createAgentTools({ client: legacy.client }).events_subscribe({
      consumer_id: 5,
      source_id: "s1",
      title: "  Legacy pass  ",
    });
    expect(legacyResult.title).toBe("Legacy pass");
    expect(legacy.calls).toEqual([
      { method: "createSubscription", args: [{ consumer_id: 5, source_id: "s1", title: "Legacy pass" }] },
    ]);

    const existing = {
      id: "sub-existing",
      consumer_id: "c1",
      source_id: "s1",
      title: "Old title",
      enabled: true,
      filter: {},
    };
    const reused = fakeToolsClient({ listSubscriptions: async () => ({ items: [existing] }) });
    const reusedResult: any = await createAgentTools({ client: reused.client, consumerId: "c1" }).events_subscribe({
      consumer_id: "c1",
      source_id: "s1",
      title: "New title",
    });
    expect(reusedResult).toBe(existing);
    expect(reused.calls.map((call) => call.method)).toEqual(["listSubscriptions"]);
  });

  test("watch_github_repository and watch_github_releases create subscriptions with source-name or default titles", async () => {
    const createdRepo = fakeToolsClient({
      createSource: async (body: any) => ({ source: { id: "src-1", name: body.name, kind: "webhook", provider: "github", external_id: "acme/repo", status: "active" }, webhook: { url: "https://events.test/hooks/1" } }),
    });
    const repoTools = createAgentTools({ client: createdRepo.client, consumerId: "c1" });
    await repoTools.events_watch_github_repository({ repository: "acme/repo" });
    const repoCreate = createdRepo.calls.find((call) => call.method === "createSubscription")!;
    expect((repoCreate.args[0] as any).title).toBe("GitHub acme/repo");

    const annRepo = fakeToolsClient({
      createSource: async (body: any) => ({ source: { id: "src-2", name: body.name, kind: "webhook", provider: "github", external_id: "acme/repo", status: "active" }, webhook: { url: "https://events.test/hooks/2" } }),
    });
    await createAgentTools({ client: annRepo.client, consumerId: "c1" }).events_watch_github_repository({
      repository: "acme/repo",
      name: "Custom Repo Watch",
    });
    expect((annRepo.calls.find((call) => call.method === "createSubscription")!.args[0] as any).title).toBe("Custom Repo Watch");

    const existingRepo = fakeToolsClient({
      createSource: async () => { throw new EventCenterError(409, { title: "Conflict" }); },
      listSources: async () => ({ items: [{ source: { id: "src-old", name: "Existing Source Name", kind: "webhook", provider: "github", external_id: "acme/repo", status: "active" } }] }),
    });
    await createAgentTools({ client: existingRepo.client, consumerId: "c1" }).events_watch_github_repository({ repository: "acme/repo" });
    expect((existingRepo.calls.find((call) => call.method === "createSubscription")!.args[0] as any).title).toBe(
      "Existing Source Name",
    );

    const createdRelease = fakeToolsClient({
      createSource: async (body: any) => ({ source: { id: "src-rel", name: body.name, kind: "watcher", provider: "github", external_id: "acme/repo", status: "active" } }),
    });
    await createAgentTools({ client: createdRelease.client, consumerId: "c1" }).events_watch_github_releases({ repository: "acme/repo" });
    const releaseCreate = createdRelease.calls.find((call) => call.method === "createSubscription")!;
    expect((releaseCreate.args[0] as any).title).toBe("Release acme/repo");

    // Overlong source names still produce a valid trimmed 1-120 code point title.
    const longName = `  ${"🚀".repeat(130)}  `;
    const longRepo = fakeToolsClient({
      createSource: async (body: any) => ({ source: { id: "src-long", name: body.name, kind: "webhook", provider: "github", external_id: "acme/long", status: "active" } }),
    });
    await createAgentTools({ client: longRepo.client, consumerId: "c1" }).events_watch_github_repository({
      repository: "acme/long",
      name: longName,
    });
    const longTitle = (longRepo.calls.find((call) => call.method === "createSubscription")!.args[0] as any).title as string;
    expect(Array.from(longTitle)).toHaveLength(120);
    expect(longTitle).toBe("🚀".repeat(120));
  });

  test("watch tools reuse existing subscriptions with a different title without patching or rejecting", async () => {
    const existing = {
      id: "sub-existing",
      consumer_id: "c1",
      source_id: "src-1",
      title: "Owner edited title",
      enabled: true,
      filter: { types: ["github.issue.opened", "github.pull_request.*", "github.workflow_run.completed"] },
    };
    const run = fakeToolsClient({
      createSource: async (body: any) => ({ source: { id: "src-1", name: body.name, kind: "webhook", provider: "github", external_id: "acme/repo", status: "active" }, webhook: { url: "https://events.test/hooks/1" } }),
      listSubscriptions: async () => ({ items: [existing] }),
    });
    const result: any = await createAgentTools({ client: run.client, consumerId: "c1" }).events_watch_github_repository({
      repository: "acme/repo",
      name: "Watcher title",
    });
    expect(result.subscription).toBe(existing);
    expect(result.pending_repair).toBeUndefined();
    expect(run.calls.some((call) => call.method === "patchSubscription")).toBe(false);
    expect(run.calls.some((call) => call.method === "createSubscription")).toBe(false);
  });
});
