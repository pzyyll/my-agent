import { describe, expect, test } from "bun:test";
import { EventCenterClient, EventCenterError } from "../src/client.ts";
import { EventConsumer, type ClaimedDelivery } from "../src/consumer.ts";
import { createPiRoamAdapter } from "../src/pi-roam-adapter.ts";
import { createAgentTools, createGitHubRegistrar } from "../src/agent-tools.ts";

function makeEvent(id: string): ClaimedDelivery {
  return { delivery_id: "d-" + id, lease_token: "lease-" + id, lease_expires_at: "2030-01-01T00:00:00Z", event: { id, type: "github.issue.opened", source_id: "s1", external_id: "ext-" + id, subject: "issue/1", payload: { repository: "acme/repo", number: 1 }, occurred_at: "2026-01-01T00:00:00Z", received_at: "2026-01-01T00:00:01Z", cloudevent: {} } };
}

describe("Event Center rework", () => {
  test("ACK transport errors retry ACK and never NACK an accepted event", async () => {
    const controller = new AbortController();
    let claims = 0, ackCalls = 0, nackCalls = 0;
    const fakeClient: any = {
      async claim() {
        claims++;
        if (claims === 1) return { items: [makeEvent("evt-ack-retry")] };
        controller.abort();
        return { items: [] };
      },
      async ack() { ackCalls++; if (ackCalls === 1) throw new TypeError("fetch failed: network"); return {}; },
      async nack() { nackCalls++; },
    };
    const consumer = new EventConsumer({ client: fakeClient, transport: "long-poll", signal: controller.signal, waitSeconds: 0, sleep: async () => {}, onEvent: async () => {} });
    await consumer.run();
    expect(nackCalls).toBe(0);
    expect(ackCalls).toBe(2);
  });

  test("empty Pi Roam session is refused instead of silently confirming the event", async () => {
    const delivery = makeEvent("evt-empty");
    const control = { sent: 0, async sendInput() { this.sent++; } };
    const empty = createPiRoamAdapter({ session: "   ", control });
    await expect(empty(delivery.event, delivery, new AbortController().signal)).rejects.toThrow();
    expect(control.sent).toBe(0);
    const routed = createPiRoamAdapter({ session: "sess-1", control, route: () => "" });
    await expect(routed(delivery.event, delivery, new AbortController().signal)).rejects.toThrow();
    expect(control.sent).toBe(0);
  });

  test("events_create_webhook never returns the one-time webhook secret to the model", async () => {
    const created = { source: { id: "src-secret" }, webhook: { url: "https://events.test/hooks/wh_x", verification_type: "hmac_sha256" }, webhook_secret: "whsec_SUPER_SECRET_VALUE" };
    const fakeClient: any = { async createSource() { return created; } };
    const tools = createAgentTools({ client: fakeClient });
    const result: any = await tools.events_create_webhook({ name: "deploy hook" });
    expect(result.source.id).toBe("src-secret");
    expect(result.webhook.url).toContain("/hooks/");
    expect(JSON.stringify(result)).not.toContain("whsec_SUPER_SECRET_VALUE");
    expect("webhook_secret" in result).toBe(false);
    expect(JSON.stringify(tools.pendingRepairs())).not.toContain("whsec_SUPER_SECRET_VALUE");
  });

  test("GitHub management tool performs real hook registration, metadata closure and subscription", async () => {
    const seen: Array<{ method: string; path: string; auth: string | null; body: any }> = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const body = req.method === "GET" ? undefined : await req.json().catch(() => undefined);
        seen.push({ method: req.method, path: url.pathname, auth: req.headers.get("authorization"), body });
        if (req.method === "POST" && url.pathname === "/api/v1/sources") {
          return Response.json({ source: { id: "src-9", name: body.name, kind: "webhook", provider: "github", external_id: "acme/repo", status: "active" }, webhook: { source_id: "src-9", url: "https://events.test/hooks/wh_9", verification_type: "hmac_sha256" }, webhook_secret: "whsec_REAL_SECRET" }, { status: 201 });
        }
        if (req.method === "PATCH" && url.pathname === "/api/v1/sources/src-9") {
          return Response.json({ source: { id: "src-9", name: "GitHub acme/repo", kind: "webhook", provider: "github", external_id: "acme/repo", status: "active", metadata: body.metadata } });
        }
        if (req.method === "GET" && url.pathname === "/repos/acme/repo/hooks") return Response.json([], { status: 200 });
        if (req.method === "POST" && url.pathname === "/repos/acme/repo/hooks") return Response.json({ id: 4242 }, { status: 201 });
        if (req.method === "GET" && url.pathname === "/api/v1/subscriptions") return Response.json({ items: [] }, { status: 200 });
        if (req.method === "POST" && url.pathname === "/api/v1/subscriptions") {
          return Response.json({ id: "sub-9", consumer_id: body.consumer_id, source_id: body.source_id, title: body.title, enabled: true }, { status: 201 });
        }
        return new Response("not found", { status: 404 });
      },
    });
    try {
      const baseUrl = `http://127.0.0.1:${server.port}`;
      const client = new EventCenterClient({ baseUrl, apiKey: "admin-token" });
      const tools = createAgentTools({ client, consumerId: "cons-9", registerGitHubWebhook: createGitHubRegistrar({ baseUrl, token: "gh-token" }) });
      const result: any = await tools.events_watch_github_repository({ repository: "acme/repo", register: true });
      expect(result.source.id).toBe("src-9");
      expect(result.subscription.id).toBe("sub-9");
      expect(result.registration.id).toBe(4242);
      expect(JSON.stringify(result)).not.toContain("whsec_REAL_SECRET");
      const hook = seen.find((r) => r.method === "POST" && r.path === "/repos/acme/repo/hooks")!;
      expect(hook.method).toBe("POST");
      expect(hook.auth).toBe("Bearer gh-token");
      expect(hook.body.config).toMatchObject({ url: "https://events.test/hooks/wh_9", content_type: "json", secret: "whsec_REAL_SECRET" });
      expect(hook.body.events).toEqual(["issues", "pull_request", "release", "workflow_run", "ping"]);
      const patch = seen.find((r) => r.method === "PATCH" && r.path === "/api/v1/sources/src-9")!;
      expect(patch.body.metadata.github_hook_id).toBe(4242);
      const sub = seen.find((r) => r.method === "POST" && r.path === "/api/v1/subscriptions")!;
      expect(sub.body).toMatchObject({ consumer_id: "cons-9", source_id: "src-9", title: "GitHub acme/repo" });
      expect(sub.body.filter.types).toEqual(["github.issue.opened", "github.pull_request.*", "github.workflow_run.completed"]);
      expect(tools.pendingRepairs()).toHaveLength(0);
    } finally {
      server.stop(true);
    }
  });
  test("409 reuses paginated source, repairs a partially registered hook after restart, and keeps subscription idempotent", async () => {
    const source = { source: { id: "src-1", name: "GitHub acme/repo", kind: "webhook", provider: "github", external_id: "acme/repo", status: "active", metadata: {} as Record<string, unknown> }, webhook: { source_id: "src-1", url: "https://events.test/hooks/wh_1", verification_type: "hmac_sha256" } };
    const subscriptions: any[] = [];
    const calls: string[] = [];
    let hookPosts = 0, patchFails = true, sourceCreated = false;
    let ghHook: any = null;
    const fakeFetch = (async (url: string, init: any = {}) => {
      const u = new URL(url); const method = init.method ?? "GET"; calls.push(method + " " + u.pathname + u.search);
      const body = init.body ? JSON.parse(init.body) : undefined;
      if (method === "POST" && u.pathname === "/api/v1/sources") { if (sourceCreated) return new Response(JSON.stringify({ title: "Conflict" }), { status: 409 }); sourceCreated = true; return Response.json({ ...source, webhook_secret: "whsec_ONCE" }, { status: 201 }); }
      if (method === "GET" && u.pathname === "/api/v1/sources") {
        if (!u.searchParams.get("cursor")) return Response.json({ items: [{ source: { id: "src-other", kind: "webhook", provider: "generic", external_id: "other" } }], next_cursor: "s-page-2" });
        return Response.json({ items: [{ source: { ...source.source }, webhook: source.webhook }] });
      }
      if (method === "PATCH" && u.pathname === "/api/v1/sources/src-1") {
        if (patchFails) return new Response(JSON.stringify({ title: "Internal", detail: "RAW_EVENT_CENTER_SECRET_STACK" }), { status: 500, headers: { "Content-Type": "application/problem+json" } });
        source.source.metadata = body.metadata;
        return Response.json({ source: source.source });
      }
      if (method === "GET" && u.pathname === "/api/v1/subscriptions") {
        const consumer = u.searchParams.get("consumer_id"); const sourceId = u.searchParams.get("source_id");
        const matches = subscriptions.filter((s) => (!consumer || s.consumer_id === consumer) && (!sourceId || s.source_id === sourceId));
        if (!u.searchParams.get("cursor")) return Response.json({ items: [{ id: "sub-unrelated", consumer_id: "other", source_id: "other", title: "Unrelated" }], next_cursor: "sub-page-2" });
        return Response.json({ items: matches });
      }
      if (method === "POST" && u.pathname === "/api/v1/subscriptions") {
        if (subscriptions.some((s) => s.consumer_id === body.consumer_id && s.source_id === body.source_id)) return new Response(JSON.stringify({ title: "Conflict" }), { status: 409 });
        const row = { id: "sub-1", ...body }; subscriptions.push(row); return Response.json(row, { status: 201 });
      }
      return new Response("not found", { status: 404 });
    }) as any;
    const ghFetch = (async (url: string, init: any = {}) => {
      const u = new URL(url); const method = init.method ?? "GET"; calls.push(method + " " + u.pathname);
      if (method === "POST" && u.pathname === "/repos/acme/repo/hooks") { hookPosts++; ghHook = { id: 77, active: true, events: ["issues", "pull_request", "release", "workflow_run", "ping"], config: { url: "https://events.test/hooks/wh_1" } }; return Response.json({ id: 77 }, { status: 201 }); }
      if (method === "GET" && u.pathname === "/repos/acme/repo/hooks") return Response.json(ghHook ? [ghHook] : []);
      return new Response("not found", { status: 404 });
    }) as any;
    const client1 = new EventCenterClient({ baseUrl: "http://ec.test", apiKey: "admin", fetch: fakeFetch });
    const tools1 = createAgentTools({ client: client1, consumerId: "cons-1", registerGitHubWebhook: createGitHubRegistrar({ baseUrl: "http://gh.test", token: "gh-token", fetch: ghFetch }) });
    const first: any = await tools1.events_watch_github_repository({ repository: "acme/repo", register: true });
    expect(first.created).toBe(true);
    expect(first.pending_repair).toBeDefined();
    expect(first.pending_repair.reason).not.toContain("RAW_EVENT_CENTER_SECRET_STACK");
    expect(JSON.stringify(first)).not.toContain("RAW_EVENT_CENTER_SECRET_STACK");
    expect(JSON.stringify(first)).not.toContain("whsec_ONCE");
    // Registration partial failure must not skip creating the subscription.
    expect(first.subscription.id).toBe("sub-1");
    expect(subscriptions).toHaveLength(1);
    expect(hookPosts).toBe(1);

    // A fresh tools instance (restart) reuses the source via paginated lookup, verifies the existing hook instead of
    // registering another one, repairs metadata, and reuses the existing subscription found on a later page.
    patchFails = false;
    const tools2 = createAgentTools({ client: new EventCenterClient({ baseUrl: "http://ec.test", apiKey: "admin", fetch: fakeFetch }), consumerId: "cons-1", registerGitHubWebhook: createGitHubRegistrar({ baseUrl: "http://gh.test", token: "gh-token", fetch: ghFetch }) });
    const second: any = await tools2.events_watch_github_repository({ repository: "acme/repo", register: true });
    expect(second.created).toBe(false);
    expect(second.source.id).toBe("src-1");
    expect(second.pending_repair).toBeUndefined();
    expect(second.registration.id).toBe(77);
    expect(second.registration.recovered).toBe(true);
    expect(second.subscription.id).toBe("sub-1");
    expect(hookPosts).toBe(1);
    expect(subscriptions).toHaveLength(1);
    expect(subscriptions[0].filter.types).toEqual(["github.issue.opened", "github.pull_request.*", "github.workflow_run.completed"]);
    expect(calls.some((c) => c.startsWith("PATCH /api/v1/subscriptions"))).toBe(false);
    expect(tools2.pendingRepairs()).toHaveLength(0);
    expect(calls.some((c) => c.includes("cursor=s-page-2"))).toBe(true);
    expect(calls.some((c) => c.includes("cursor=sub-page-2"))).toBe(true);
    expect(calls.filter((c) => c.startsWith("POST /api/v1/subscriptions"))).toHaveLength(1);
    expect(calls.filter((c) => c.startsWith("POST /repos/acme/repo/hooks"))).toHaveLength(1);
  });

  test("GitHub registration failure is pending-safe, sanitizes upstream body, and still ensures subscription without duplicate", async () => {
    const client: any = {
      async createSource() { return { source: { id: "src-fail", metadata: {} }, webhook: { url: "https://events.test/hooks/wh_fail" }, webhook_secret: "whsec_FAIL" }; },
      async listSources() { return { items: [] }; },
      async listSubscriptions() { return { items: [] }; },
      async createSubscription(body: any) { return { id: "sub-fail", ...body }; },
    };
    const registrar = createGitHubRegistrar({ baseUrl: "http://gh.test", token: "t", fetch: (async () => new Response("RAW_GITHUB_BODY_SECRET", { status: 502 })) as any });
    const tools = createAgentTools({ client, consumerId: "cons-f", registerGitHubWebhook: registrar });
    const result: any = await tools.events_watch_github_repository({ repository: "acme/fail", register: true });
    expect(result.pending_repair.reason).toContain("502");
    expect(JSON.stringify(result)).not.toContain("RAW_GITHUB_BODY_SECRET");
    expect(JSON.stringify(tools.pendingRepairs())).not.toContain("RAW_GITHUB_BODY_SECRET");
    expect(result.subscription.id).toBe("sub-fail");
    try {
      await registrar.register({ repository: "acme/fail", webhookUrl: "https://events.test/hooks/wh_fail", secret: "s", events: ["issues"] });
      throw new Error("expected registrar failure");
    } catch (error: any) {
      expect(String(error.message)).not.toContain("RAW_GITHUB_BODY_SECRET");
    }
  });

  test("Release watcher ensures an idempotent subscription when a consumer is provided and reuses paginated sources", async () => {
    const sources: any[] = [];
    const subscriptions: any[] = [];
    let subPosts = 0;
    const fakeFetch = (async (url: string, init: any = {}) => {
      const u = new URL(url); const method = init.method ?? "GET"; const body = init.body ? JSON.parse(init.body) : undefined;
      if (method === "POST" && u.pathname === "/api/v1/sources") {
        if (sources.length) return new Response(JSON.stringify({ title: "Conflict" }), { status: 409 });
        const created = { source: { id: "src-rel", name: body.name, kind: "watcher", provider: "github", external_id: "acme/repo", status: "active", metadata: {} }, watcher: { source_id: "src-rel", repository: "acme/repo", interval_seconds: 900, include_prereleases: false } };
        sources.push(created); return Response.json(created, { status: 201 });
      }
      if (method === "GET" && u.pathname === "/api/v1/sources") {
        if (!u.searchParams.get("cursor")) return Response.json({ items: [{ source: { id: "src-x", kind: "webhook", provider: "generic" } }], next_cursor: "rel-page-2" });
        return Response.json({ items: sources });
      }
      if (method === "GET" && u.pathname === "/api/v1/subscriptions") {
        if (!u.searchParams.get("cursor")) return Response.json({ items: [{ id: "sub-other", consumer_id: "x", source_id: "y", title: "Other" }], next_cursor: "sub-rel-2" });
        return Response.json({ items: subscriptions });
      }
      if (method === "POST" && u.pathname === "/api/v1/subscriptions") {
        subPosts++; const row = { id: "sub-rel-1", ...body }; subscriptions.push(row); return Response.json(row, { status: 201 });
      }
      return new Response("not found", { status: 404 });
    }) as any;
    const client = new EventCenterClient({ baseUrl: "http://ec.test", apiKey: "admin", fetch: fakeFetch });
    const tools = createAgentTools({ client, consumerId: "cons-rel" });
    const first: any = await tools.events_watch_github_releases({ repository: "acme/repo" });
    expect(first.subscription.id).toBe("sub-rel-1");
    expect(subscriptions[0].filter.types).toEqual(["github.release.published"]);
    const second: any = await tools.events_watch_github_releases({ repository: "acme/repo" });
    expect(second.source.id).toBe("src-rel");
    expect(second.subscription.id).toBe("sub-rel-1");
    expect(subPosts).toBe(1);
    expect(subscriptions).toHaveLength(1);
  });

  test("reused hooks must match URL, active state and requested events; registerEvents is honored and mismatches are pending_repair", async () => {
    const defaultEvents = ["issues", "pull_request", "release", "workflow_run", "ping"];
    const source = { id: "src-1", provider: "github", kind: "webhook", external_id: "acme/repo", status: "active", metadata: { github_hook_id: 5 } };
    const webhook = { source_id: "src-1", url: "https://events.test/hooks/wh_1" };
    const runCase = async (hook: any, registerEvents?: string[]) => {
      let registerCalls = 0, patchCalls = 0;
      const client: any = {
        async createSource() { throw Object.assign(new (await import("../src/client.ts")).EventCenterError(409, { title: "Conflict" })); },
        async listSources() { return { items: [{ source: { ...source }, webhook }] }; },
        async listSubscriptions() { return { items: [] }; },
        async createSubscription(body: any) { return { id: "sub-1", ...body }; },
        async getSource() { return { source, webhook }; },
        async patchSource(id: string, body: any) { patchCalls++; return { source: { ...source, metadata: body.metadata } }; },
        async rotateWebhookSecret() { throw new Error("must not rotate"); },
      };
      const registrar: any = {
        async list() { return hook ? [hook] : []; },
        async register(input: any) { registerCalls++; return { id: 99, input }; },
      };
      const tools = createAgentTools({ client, registerGitHubWebhook: registrar, consumerId: "cons-1" });
      const result: any = await tools.events_watch_github_repository({ repository: "acme/repo", register: true, ...(registerEvents ? { registerEvents } : {}) });
      return { result, registerCalls, patchCalls };
    };
    const inactive = await runCase({ id: 5, url: webhook.url, active: false, events: defaultEvents });
    expect(inactive.result.pending_repair.reason).toContain("github_hook_inactive");
    expect(inactive.registerCalls).toBe(0);
    expect(inactive.patchCalls).toBe(0);

    const wrongUrl = await runCase({ id: 5, url: "https://evil.test/hooks/other", active: true, events: defaultEvents });
    expect(wrongUrl.result.pending_repair.reason).toContain("github_hook_url_mismatch");
    expect(wrongUrl.registerCalls).toBe(0);
    expect(wrongUrl.patchCalls).toBe(0);

    const missingEvent = await runCase({ id: 5, url: webhook.url, active: true, events: ["issues"] }, ["issues", "pull_request"]);
    expect(missingEvent.result.pending_repair.reason).toContain("github_hook_events_mismatch");
    expect(missingEvent.registerCalls).toBe(0);
    expect(missingEvent.patchCalls).toBe(0);

    // A matching active hook with all requested events is reused and metadata is kept.
    const matching = await runCase({ id: 5, url: webhook.url, active: true, events: ["issues", "pull_request", "workflow_run"] }, ["issues", "pull_request"]);
    expect(matching.result.pending_repair).toBeUndefined();
    expect(matching.result.registration.id).toBe(5);
    expect(matching.registerCalls).toBe(0);

    // No existing hook: register receives the caller's registerEvents rather than a fixed default list.
    let registeredWith: any;
    let createdSubscriptionFilter: any;
    const clientNew: any = {
      async createSource() { return { source: { id: "src-new", metadata: {} }, webhook: { url: "https://events.test/hooks/wh_new" }, webhook_secret: "whsec_NEW" }; },
      async listSubscriptions() { return { items: [] }; },
      async createSubscription(body: any) { createdSubscriptionFilter = body.filter; return { id: "sub-new", ...body }; },
      async patchSource(id: string, body: any) { return { source: { id, metadata: body.metadata } }; },
    };
    const registrarNew: any = { async list() { return []; }, async register(input: any) { registeredWith = input; return { id: 101 }; } };
    const toolsNew = createAgentTools({ client: clientNew, registerGitHubWebhook: registrarNew, consumerId: "cons-1" });
    const created: any = await toolsNew.events_watch_github_repository({ repository: "acme/new", register: true, registerEvents: ["issues", "workflow_run"] });
    expect(created.pending_repair).toBeUndefined();
    expect(registeredWith.events).toEqual(["issues", "workflow_run"]);
    expect(createdSubscriptionFilter).toEqual({ types: ["github.issue.opened", "github.pull_request.*", "github.workflow_run.completed"] });
  });

  test("authorization is enforced before any source, GitHub write, secret rotation or subscription call", async () => {
    let createCalls = 0, listCalls = 0, registerCalls = 0, rotateCalls = 0, subListCalls = 0, reuseSource = false;
    const client: any = {
      async createSource() { createCalls++; if (reuseSource) throw new (await import("../src/client.ts")).EventCenterError(409, { title: "Conflict" }); return { source: { id: "src-x", metadata: {} }, webhook: { url: "https://events.test/hooks/wh_x" }, webhook_secret: "s" }; },
      async listSources() { listCalls++; return { items: [{ source: { id: "src-x", provider: "github", kind: "webhook", external_id: "acme/repo", status: "active", metadata: {} }, webhook: { url: "https://events.test/hooks/wh_x" } }] }; },
      async listSubscriptions() { subListCalls++; return { items: [] }; },
      async createSubscription() { subListCalls++; return { id: "sub-x", title: "Alerts" }; },
      async rotateWebhookSecret() { rotateCalls++; return { secret: "rotated", url: "https://events.test/hooks/wh_x" }; },
      async patchSource() { throw new Error("must not patch"); },
    };
    const registrar: any = { async list() { listCalls++; return []; }, async register() { registerCalls++; return { id: 1 }; } };
    const deniedTools = createAgentTools({ client, registerGitHubWebhook: registrar, consumerId: "cons", authorize: async (req) => { throw new Error("no approval for " + req.operation); } });
    await expect(deniedTools.events_watch_github_repository({ repository: "acme/repo", register: true })).rejects.toThrow(/approv|authorized/i);
    expect([createCalls, listCalls, registerCalls, rotateCalls, subListCalls]).toEqual([0, 0, 0, 0, 0]);

    // Allowing watch + register but NOT rotate_secret must stop before rotating a secret on a reused source.
    const allowedOps: string[] = ["watch_github_repository", "register_hook"];
    reuseSource = true;
    const partialTools = createAgentTools({ client, registerGitHubWebhook: registrar, consumerId: "cons", authorize: async (req) => { if (!allowedOps.includes(req.operation)) throw new Error("operation not approved: " + req.operation); } });
    await expect(partialTools.events_watch_github_repository({ repository: "acme/repo", register: true })).rejects.toThrow(/not approved|not authorized/);
    expect(rotateCalls).toBe(0);
    expect(registerCalls).toBe(0);
    expect(subListCalls).toBe(0);
  });

  test("existing disabled or filter-mismatched subscriptions are reported as pending_repair and never overwritten", async () => {
    const source = { id: "src-sub", provider: "github", kind: "webhook", external_id: "acme/repo", status: "active", metadata: {} };
    const webhook = { source_id: "src-sub", url: "https://events.test/hooks/wh_sub" };
    let createSubCalls = 0, patchSubCalls = 0, patchSourceCalls = 0;
    let subscription: any = { id: "sub-existing", consumer_id: "cons-1", source_id: "src-sub", title: "Existing alerts", enabled: false, filter: { types: ["github.issue.opened", "github.pull_request.opened", "github.pull_request.ready_for_review", "github.pull_request.review_requested"] } };
    const client: any = {
      async createSource(body: any) { if (body.kind === "watcher") return { source: { ...source, id: "src-sub", kind: "watcher" } }; return { source, webhook }; },
      async listSubscriptions() { return { items: [subscription] }; },
      async createSubscription(body: any) { createSubCalls++; return { id: "sub-new", ...body }; },
      async patchSubscription() { patchSubCalls++; throw new Error("must not overwrite user subscription"); },
      async patchSource() { patchSourceCalls++; throw new Error("must not patch"); },
    };
    const tools = createAgentTools({ client, consumerId: "cons-1" });
    const disabled: any = await tools.events_watch_github_repository({ repository: "acme/repo" });
    expect(disabled.pending_repair.reason).toContain("subscription_disabled");
    expect(disabled.subscription.id).toBe("sub-existing");
    expect(disabled.subscription.enabled).toBe(false);
    expect(createSubCalls).toBe(0);
    expect(patchSubCalls).toBe(0);
    const releaseDisabled: any = await tools.events_watch_github_releases({ repository: "acme/repo" });
    expect(releaseDisabled.pending_repair.reason).toContain("subscription_disabled");
    expect(releaseDisabled.subscription.enabled).toBe(false);
    expect(createSubCalls).toBe(0);
    expect(patchSubCalls).toBe(0);

    subscription = { id: "sub-existing", consumer_id: "cons-1", source_id: "src-sub", title: "Existing alerts", enabled: true, filter: { types: ["github.issue.opened"] } };
    const mismatch: any = await tools.events_watch_github_repository({ repository: "acme/repo" });
    expect(mismatch.pending_repair.reason).toContain("subscription_filter_mismatch");
    expect(mismatch.subscription.filter.types).toEqual(["github.issue.opened"]);
    expect(createSubCalls).toBe(0);
    expect(patchSubCalls).toBe(0);
    const releaseMismatch: any = await tools.events_watch_github_releases({ repository: "acme/repo" });
    expect(releaseMismatch.pending_repair.reason).toContain("subscription_filter_mismatch");
    expect(createSubCalls).toBe(0);
    expect(patchSubCalls).toBe(0);
    expect(patchSourceCalls).toBe(0);

    // Subscriptions created by the old enumerated PR action default keep their narrower scope until the owner opts in.
    const legacyTypes = ["github.issue.opened", "github.pull_request.opened", "github.pull_request.edited", "github.pull_request.synchronize", "github.pull_request.ready_for_review", "github.pull_request.review_requested"];
    subscription = { id: "sub-existing", consumer_id: "cons-1", source_id: "src-sub", title: "Existing alerts", enabled: true, filter: { types: legacyTypes } };
    const legacy: any = await tools.events_watch_github_repository({ repository: "acme/repo" });
    expect(legacy.pending_repair.reason).toContain("subscription_filter_mismatch");
    expect(legacy.subscription.filter.types).toEqual(legacyTypes);
    expect(createSubCalls).toBe(0);
    expect(patchSubCalls).toBe(0);
    expect(patchSourceCalls).toBe(0);
  });

  test("new repository default reuses a matching wildcard subscription without PATCH", async () => {
    let createSubCalls = 0, patchSubCalls = 0, patchSourceCalls = 0;
    const source = { id: "src-reuse", provider: "github", kind: "webhook", external_id: "acme/repo", status: "active", metadata: {} };
    const webhook = { source_id: "src-reuse", url: "https://events.test/hooks/wh_reuse" };
    const existing = { id: "sub-reuse", consumer_id: "cons-1", source_id: "src-reuse", title: "Existing watch", enabled: true, filter: { types: ["github.issue.opened", "github.pull_request.*", "github.workflow_run.completed"] } };
    const client: any = {
      async createSource() { return { source, webhook }; },
      async listSubscriptions() { return { items: [existing] }; },
      async createSubscription(body: any) { createSubCalls++; return { id: "sub-new", ...body }; },
      async patchSubscription() { patchSubCalls++; throw new Error("must not patch subscription"); },
      async patchSource() { patchSourceCalls++; throw new Error("must not patch source"); },
    };
    const tools = createAgentTools({ client, consumerId: "cons-1" });
    const reused: any = await tools.events_watch_github_repository({ repository: "acme/repo" });
    expect(reused.subscription).toBe(existing);
    expect(reused.subscription.id).toBe("sub-reuse");
    expect(reused.pending_repair).toBeUndefined();
    expect(reused.subscription.filter.types).toEqual(["github.issue.opened", "github.pull_request.*", "github.workflow_run.completed"]);
    expect(createSubCalls).toBe(0);
    expect(patchSubCalls).toBe(0);
    expect(patchSourceCalls).toBe(0);
  });

  test("explicit subscription filters are preserved and never replaced by repository defaults", async () => {
    const created: any[] = [];
    let patchCalls = 0;
    const client: any = {
      async listSubscriptions() { return { items: [] }; },
      async createSubscription(body: any) { created.push(body); return { id: "sub-" + created.length, ...body }; },
      async patchSubscription() { patchCalls++; throw new Error("must not patch subscription"); },
      async patchSource() { patchCalls++; throw new Error("must not patch source"); },
    };
    const tools = createAgentTools({ client, consumerId: "cons-1" });
    await tools.events_subscribe({ consumer_id: "cons-1", source_id: "src-explicit-1", title: "Explicit watch", filter: { types: ["github.pull_request.opened"], exclude_actors: ["dependabot[bot]"] } });
    await tools.events_subscribe({ consumer_id: "cons-1", source_id: "src-explicit-2", title: "Explicit watch", filter: {} });
    await tools.events_subscribe({ consumer_id: "cons-1", source_id: "src-explicit-3", title: "Explicit watch", filter: { types: [] } });
    await tools.events_subscribe({ consumer_id: "cons-1", source_id: "src-explicit-4", title: "Explicit watch" });
    expect(created.map((body) => body.filter)).toEqual([
      { types: ["github.pull_request.opened"], exclude_actors: ["dependabot[bot]"] },
      {},
      { types: [] },
      {},
    ]);
    expect(patchCalls).toBe(0);
  });

  test("events_subscribe never silently reuses a subscription with different conditions and never rewrites it", async () => {
    const failure = [{ field: "conclusion", operator: "in", values: ["failure"] }];
    const types = ["github.workflow_run.completed", "github.pull_request.*"];
    const cases: Array<{ existing: any; requested: any; reuse: boolean }> = [
      { existing: { types }, requested: { types, conditions: failure }, reuse: false },
      { existing: { types, conditions: failure }, requested: { types }, reuse: false },
      { existing: { types, conditions: failure }, requested: { types, conditions: [] }, reuse: false },
      { existing: { types, conditions: failure }, requested: { types, conditions: [{ field: "conclusion", operator: "in", values: ["success"] }] }, reuse: false },
      { existing: { types, conditions: failure }, requested: { types, conditions: [{ field: "conclusion", operator: "in", values: ["failure", "cancelled"] }] }, reuse: false },
      { existing: { types, conditions: [{ field: "conclusion", operator: "in", values: ["1"] }] }, requested: { types, conditions: [{ field: "conclusion", operator: "in", values: [1] }] }, reuse: false },
      { existing: { types, conditions: [{ field: "conclusion", operator: "in", values: [true] }] }, requested: { types, conditions: [{ field: "conclusion", operator: "in", values: ["true"] }] }, reuse: false },
      { existing: { types, conditions: failure }, requested: { types, conditions: failure }, reuse: true },
      { existing: { types, conditions: [{ field: "conclusion", operator: "in", values: ["failure", "cancelled"] }] }, requested: { types, conditions: [{ field: "conclusion", operator: "in", values: ["cancelled", "failure"] }] }, reuse: true },
      { existing: { types: [...types, "github.issue.opened"], exclude_actors: ["dependabot[bot]"], conditions: failure }, requested: { types, conditions: failure }, reuse: true },
      { existing: { types, conditions: [] }, requested: { types }, reuse: true },
    ];
    for (const { existing, requested, reuse } of cases) {
      const subscription = { id: "sub-existing", consumer_id: "cons-1", source_id: "src-1", title: "Stored alerts", enabled: true, filter: existing };
      let createCalls = 0, patchCalls = 0;
      const client: any = {
        async listSubscriptions() { return { items: [subscription] }; },
        async createSubscription() { createCalls++; throw new Error("must not create"); },
        async patchSubscription() { patchCalls++; throw new Error("must not patch"); },
      };
      const tools = createAgentTools({ client, consumerId: "cons-1" });
      const result: any = await tools.events_subscribe({ consumer_id: "cons-1", source_id: "src-1", title: "Watch alerts", filter: requested });
      expect(createCalls).toBe(0);
      expect(patchCalls).toBe(0);
      if (reuse) {
        expect(result).toBe(subscription);
      } else {
        expect(result.subscription).toBe(subscription);
        expect(result.pending_repair.reason).toContain("subscription_filter_mismatch");
        expect(subscription.filter).toBe(existing);
      }
    }

    // New subscriptions keep conditions and their typed values exactly as given.
    const created: any[] = [];
    const creatingClient: any = {
      async listSubscriptions() { return { items: [] }; },
      async createSubscription(body: any) { created.push(body); return { id: "sub-new", ...body }; },
      async patchSubscription() { throw new Error("must not patch"); },
    };
    const filter = {
      types: ["github.workflow_run.completed"],
      exclude_actors: ["dependabot[bot]"],
      conditions: [failure[0], { field: "attempt", operator: "in", values: [1, "1", true, "true"] }],
    };
    const createdResult: any = await createAgentTools({ client: creatingClient, consumerId: "cons-1" })
      .events_subscribe({ consumer_id: "cons-1", source_id: "src-new", title: "New alerts", filter });
    expect(created).toHaveLength(1);
    expect(created[0].filter).toEqual(filter);
    expect(createdResult.id).toBe("sub-new");
  });

  test("watch_github_repository accepts an explicit single-type rules filter without changing GitHub registration defaults or rewriting subscriptions", async () => {
    const rules = [
      { type: "github.issue.opened" },
      { type: "github.pull_request.*" },
      { type: "github.workflow_run.completed", conditions: [{ field: "conclusion", operator: "in", values: ["failure", "startup_failure", "timed_out"] }] },
    ];
    const explicitFilter = { rules, exclude_actors: ["blocked"] };
    const source = { id: "src-rules", provider: "github", kind: "webhook", external_id: "acme/rules", status: "active", metadata: {} };
    const webhook = { source_id: "src-rules", url: "https://events.test/hooks/wh_rules" };
    let hookEvents: string[] | undefined;
    let patchCalls = 0;
    const created: any[] = [];
    let subscription: any = undefined;
    const makeClient = (): any => ({
      async createSource() { return { source, webhook, webhook_secret: "whsec_rules" }; },
      async listSources() { return { items: [{ source, webhook }] }; },
      async listSubscriptions() { return { items: subscription ? [subscription] : [] }; },
      async createSubscription(body: any) { created.push(body.filter); subscription = { id: "sub-rules", consumer_id: body.consumer_id, source_id: body.source_id, title: body.title, enabled: true, filter: body.filter }; return subscription; },
      async patchSource(_id: string, body: any) { return { source: { ...source, metadata: body.metadata } }; },
      async patchSubscription() { patchCalls++; throw new Error("must not rewrite subscription"); },
      async getSource() { return { source, webhook }; },
    });
    const registrar: any = { async list() { return []; }, async register(input: any) { hookEvents = input.events; return { id: 88 }; } };
    const first: any = await createAgentTools({ client: makeClient(), registerGitHubWebhook: registrar, consumerId: "cons-1" })
      .events_watch_github_repository({ repository: "acme/rules", register: true, filter: explicitFilter });
    expect(first.created).toBe(true);
    expect(first.subscription.id).toBe("sub-rules");
    expect(created).toEqual([explicitFilter]);
    expect(hookEvents).toEqual(["issues", "pull_request", "release", "workflow_run", "ping"]);

    const reused: any = await createAgentTools({ client: makeClient(), consumerId: "cons-1" })
      .events_watch_github_repository({ repository: "acme/rules", filter: explicitFilter });
    expect(reused.subscription.id).toBe("sub-rules");
    expect(reused.pending_repair).toBeUndefined();
    expect(created).toHaveLength(1);

    const existingDefault = { id: "sub-default", consumer_id: "cons-1", source_id: "src-rules", title: "Default alerts", enabled: true, filter: { types: ["github.issue.opened", "github.pull_request.*", "github.workflow_run.completed"] } };
    subscription = existingDefault;
    const conflictClient = makeClient();
    conflictClient.createSource = async () => { throw new EventCenterError(409, { title: "Conflict" }); };
    const conflict: any = await createAgentTools({ client: conflictClient, consumerId: "cons-1" })
      .events_watch_github_repository({ repository: "acme/rules", register: false, filter: explicitFilter });
    expect(conflict.pending_repair.reason).toContain("subscription_filter_mismatch");
    expect(conflict.subscription).toBe(existingDefault);
    expect(existingDefault.filter.types).toEqual(["github.issue.opened", "github.pull_request.*", "github.workflow_run.completed"]);
    expect(patchCalls).toBe(0);
    expect(created).toHaveLength(1);

    subscription = undefined;
    const empty: any = await createAgentTools({ client: makeClient(), consumerId: "cons-1" })
      .events_watch_github_repository({ repository: "acme/rules", register: false, filter: {} });
    expect(empty.pending_repair).toBeUndefined();
    expect(created.at(-1)).toEqual({});
  });

  test("events_subscribe preserves single-type rules, reuses equivalent rules including duplicate types and typed conditions, and reports differences without rewriting", async () => {
    const rules = [
      { type: "github.issue.opened" },
      { type: "github.pull_request.*" },
      { type: "github.workflow_run.completed", conditions: [{ field: "conclusion", operator: "in", values: ["failure", "timed_out"] }] },
      { type: "github.workflow_run.completed", conditions: [{ field: "conclusion", operator: "in", values: ["startup_failure"] }, { field: "attempt", operator: "in", values: [1, "1", true, "true"] }] },
    ];
    const filter = { rules, exclude_actors: ["blocked"] };
    const created: any[] = [];
    const creatingClient: any = {
      async listSubscriptions() { return { items: [] }; },
      async createSubscription(body: any) { created.push(body); return { id: "sub-rules", ...body }; },
      async patchSubscription() { throw new Error("must not patch"); },
    };
    const result: any = await createAgentTools({ client: creatingClient, consumerId: "cons-1" })
      .events_subscribe({ consumer_id: "cons-1", source_id: "src-1", title: "Rules alerts", filter });
    expect(created).toHaveLength(1);
    expect(created[0].filter).toEqual(filter);
    expect(result.id).toBe("sub-rules");

    const reordered = { rules: [
      { type: "github.workflow_run.completed", conditions: [{ field: "attempt", operator: "in", values: ["true", true, "1", 1] }, { field: "conclusion", operator: "in", values: ["startup_failure"] }] },
      { type: "github.workflow_run.completed", conditions: [{ field: "conclusion", operator: "in", values: ["timed_out", "failure"] }] },
      { type: "github.pull_request.*", conditions: [] },
      { type: "github.issue.opened" },
    ], exclude_actors: ["blocked"] };
    const duplicateRules = { ...filter, rules: [...rules, { type: "github.issue.opened" }] };
    const narrowedCondition = { ...rules[2], conditions: [{ field: "conclusion", operator: "in", values: ["failure"] }] };
    const narrowedType = { ...rules[3], conditions: [{ field: "attempt", operator: "in", values: [1, "1", true] }] };
    const reuseCases: Array<{ existing: any; requested: any; reuse: boolean }> = [
      { existing: filter, requested: reordered, reuse: true },
      { existing: filter, requested: duplicateRules, reuse: true },
      { existing: { rules, exclude_actors: ["blocked", "dependabot[bot]"] }, requested: filter, reuse: false },
      { existing: filter, requested: { rules }, reuse: false },
      { existing: filter, requested: { rules, exclude_actors: ["blocked", "blocked"] }, reuse: true },
      { existing: { rules, exclude_actors: ["blocked", "alice"] }, requested: { rules, exclude_actors: ["alice", "blocked"] }, reuse: true },
      { existing: { rules, exclude_actors: ["blocked", "alice"] }, requested: filter, reuse: false },
      { existing: filter, requested: { rules, exclude_actors: ["blocked", "other"] }, reuse: false },
      { existing: filter, requested: { rules: [...rules, { type: "github.release.published" }], exclude_actors: ["blocked"] }, reuse: false },
      { existing: filter, requested: { rules: [...rules, { type: "github.workflow_run.completed", conditions: [{ field: "conclusion", operator: "in", values: ["cancelled"] }] }], exclude_actors: ["blocked"] }, reuse: false },
      { existing: filter, requested: { rules: [rules[0], rules[1], rules[3], narrowedCondition], exclude_actors: ["blocked"] }, reuse: false },
      { existing: filter, requested: { rules: [rules[0], rules[1], rules[2], narrowedType], exclude_actors: ["blocked"] }, reuse: false },
      { existing: { rules: [{ type: "github.workflow_run.completed", conditions: [{ field: "conclusion", operator: "in", values: [1] }] }] }, requested: { rules: [{ type: "github.workflow_run.completed", conditions: [{ field: "conclusion", operator: "in", values: ["1"] }] }] }, reuse: false },
      { existing: { rules: [{ type: "github.workflow_run.completed", conditions: [{ field: "conclusion", operator: "in", values: [true] }] }] }, requested: { rules: [{ type: "github.workflow_run.completed", conditions: [{ field: "conclusion", operator: "in", values: ["true"] }] }] }, reuse: false },
      { existing: { types: ["github.issue.opened", "github.pull_request.*", "github.workflow_run.completed"] }, requested: filter, reuse: false },
      { existing: filter, requested: { types: ["github.issue.opened"], exclude_actors: ["blocked"] }, reuse: false },
      { existing: { types: ["github.workflow_run.completed"], conditions: [{ field: "conclusion", operator: "in", values: ["failure"] }] }, requested: { rules: [{ type: "github.workflow_run.completed", conditions: [{ field: "conclusion", operator: "in", values: ["failure"] }] }] }, reuse: false },
      { existing: filter, requested: { rules: [{ type: "github.issue.opened" }, { types: ["github.pull_request.*"] }, rules[2], rules[3]], exclude_actors: ["blocked"] }, reuse: false },
      { existing: { rules: [{ types: ["github.issue.opened"] }] }, requested: { rules: [{ types: ["github.issue.opened"] }] }, reuse: false },
      { existing: { rules: [{ types: ["github.issue.opened"] }] }, requested: { rules: [{ type: "github.issue.opened" }] }, reuse: false },
      { existing: { rules: [{ type: "github.issue.opened" }] }, requested: { rules: [{ type: "github.issue.opened", extra: true }] }, reuse: false },
      { existing: { rules: [{ type: "github.issue.opened" }] }, requested: { rules: [{ conditions: [] }] }, reuse: false },
      { existing: { rules: [{ type: "github.issue.opened" }] }, requested: { rules: [{ type: "" }] }, reuse: false },
      { existing: { rules: [{ type: "github.issue.opened" }] }, requested: { rules: [{ type: "github.issue.opened", conditions: [{ field: "conclusion", operator: "equals", values: ["failure"] }] }] }, reuse: false },
      { existing: { rules: [{ type: "github.issue.opened" }] }, requested: { rules: [{ type: "github.issue.opened", conditions: [] }] }, reuse: true },
    ];
    for (const { existing, requested, reuse } of reuseCases) {
      const subscription = { id: "sub-existing", consumer_id: "cons-1", source_id: "src-1", title: "Stored alerts", enabled: true, filter: existing };
      let createCalls = 0, patchCalls = 0;
      const client: any = {
        async listSubscriptions() { return { items: [subscription] }; },
        async createSubscription() { createCalls++; throw new Error("must not create"); },
        async patchSubscription() { patchCalls++; throw new Error("must not patch"); },
      };
      const result: any = await createAgentTools({ client, consumerId: "cons-1" })
        .events_subscribe({ consumer_id: "cons-1", source_id: "src-1", title: "Rules alerts", filter: requested });
      expect(createCalls).toBe(0);
      expect(patchCalls).toBe(0);
      if (reuse) {
        expect(result).toBe(subscription);
      } else {
        expect(result.subscription).toBe(subscription);
        expect(result.pending_repair.reason).toContain("subscription_filter_mismatch");
        expect(subscription.filter).toBe(existing);
      }
    }
  });

  test("invalid explicit filters are rejected instead of creating an all-events subscription", async () => {
    const calls: string[] = [];
    const client: any = {
      async createSource() { calls.push("createSource"); return { source: { id: "src-1" }, webhook: { url: "https://events.test/hooks/wh_1" } }; },
      async listSources() { calls.push("listSources"); return { items: [] }; },
      async listSubscriptions() { calls.push("listSubscriptions"); return { items: [] }; },
      async createSubscription() { calls.push("createSubscription"); return { id: "sub-1", title: "Alerts" }; },
      async patchSubscription() { calls.push("patchSubscription"); return {}; },
    };
    const tools = createAgentTools({ client, consumerId: "cons-1" });
    for (const bad of [[], ["github.issue.opened"], "github.issue.opened", 1, true, null]) {
      await expect(tools.events_watch_github_repository({ repository: "acme/repo", filter: bad as any })).rejects.toThrow(/filter/i);
      await expect(tools.events_subscribe({ consumer_id: "cons-1", source_id: "src-1", title: "Alerts", filter: bad as any })).rejects.toThrow(/filter/i);
    }
    expect(calls).toEqual([]);
    const created: any[] = [];
    const creatingClient: any = {
      async listSources() { return { items: [] }; },
      async listSubscriptions() { return { items: [] }; },
      async createSubscription(body: any) { created.push(body.filter); return { id: "sub-ok", ...body }; },
      async createSource() { return { source: { id: "src-2" }, webhook: { url: "https://events.test/hooks/wh_2" } }; },
    };
    const okTools = createAgentTools({ client: creatingClient, consumerId: "cons-1" });
    await okTools.events_subscribe({ consumer_id: "cons-1", source_id: "src-2", title: "Alerts" });
    await okTools.events_watch_github_repository({ repository: "acme/ok" });
    expect(created).toEqual([{}, { types: ["github.issue.opened", "github.pull_request.*", "github.workflow_run.completed"] }]);
  });

  test("register:true checks register_hook before createSource, so a watch-only grant performs zero writes", async () => {
    const calls: string[] = [];
    const client: any = {
      async createSource() { calls.push("createSource"); return { source: { id: "src-1" }, webhook: { url: "https://events.test/hooks/wh_1" }, webhook_secret: "s" }; },
      async listSources() { calls.push("listSources"); return { items: [] }; },
      async listSubscriptions() { calls.push("listSubscriptions"); return { items: [] }; },
      async createSubscription() { calls.push("createSubscription"); return { id: "sub-1", title: "Alerts" }; },
      async rotateWebhookSecret() { calls.push("rotateWebhookSecret"); return { secret: "r", url: "https://events.test/hooks/wh_1" }; },
      async patchSource() { calls.push("patchSource"); return {}; },
    };
    const registrar: any = {
      async list() { calls.push("github.list"); return []; },
      async register() { calls.push("github.register"); return { id: 1 }; },
    };
    const tools = createAgentTools({
      client,
      registerGitHubWebhook: registrar,
      consumerId: "cons",
      authorize: async (req) => { if (req.operation !== "watch_github_repository") throw new Error("not approved"); },
    });
    await expect(tools.events_watch_github_repository({ repository: "acme/repo", register: true })).rejects.toThrow(/approv|authorized/);
    expect(calls).toEqual([]);

    // Without register:true the same watch-only grant is sufficient and creates the source.
    const readOnly: any = await tools.events_watch_github_repository({ repository: "acme/repo" });
    expect(readOnly.source.id).toBe("src-1");
    expect(readOnly.pending_repair).toBeUndefined();
    expect(calls).toContain("createSource");
    expect(calls).not.toContain("github.list");
    expect(calls).not.toContain("github.register");
  });

  test("list tools return opt-in pages with next_cursor, keep default arrays, and authorize every page call", async () => {
    const calls: Array<{ method: string; query: string }> = [];
    const client: any = {
      async listSources(query: string) {
        calls.push({ method: "listSources", query });
        return query.includes("cursor=") ? { items: [{ source: { id: "src-2" } }] } : { items: [{ source: { id: "src-1" } }], next_cursor: "next-s" };
      },
      async listSubscriptions(query: string) {
        calls.push({ method: "listSubscriptions", query });
        return query.includes("cursor=") ? { items: [{ id: "sub-2" }] } : { items: [{ id: "sub-1" }], next_cursor: "next-sub" };
      },
      async listEvents(query: string) {
        calls.push({ method: "listEvents", query });
        return query.includes("cursor=") ? { items: [{ id: "evt-2" }] } : { items: [{ id: "evt-1" }], next_cursor: "next-evt" };
      },
    };
    const authorized: string[] = [];
    const tools = createAgentTools({ client, authorize: async (request) => { authorized.push(`${request.operation}:${request.repository}`); } });
    const firstSources = await tools.events_list_sources("limit=1", { page: true });
    const nextSources = await tools.events_list_sources("limit=1&cursor=next-s", { page: true });
    expect(firstSources).toEqual({ items: [{ source: { id: "src-1" } }], next_cursor: "next-s" });
    expect(nextSources).toEqual({ items: [{ source: { id: "src-2" } }] });
    expect("next_cursor" in (nextSources as any)).toBe(false);
    expect(await tools.events_list_sources("limit=1")).toEqual([{ source: { id: "src-1" } }]);
    expect(await tools.events_list_sources("limit=1", { page: false })).toEqual([{ source: { id: "src-1" } }]);

    const firstSubscriptions = await tools.events_list_subscriptions("limit=1", { page: true });
    const nextSubscriptions = await tools.events_list_subscriptions("limit=1&cursor=next-sub", { page: true });
    expect(firstSubscriptions).toEqual({ items: [{ id: "sub-1" }], next_cursor: "next-sub" });
    expect(nextSubscriptions).toEqual({ items: [{ id: "sub-2" }] });
    expect("next_cursor" in (nextSubscriptions as any)).toBe(false);
    expect(await tools.events_list_subscriptions("limit=1")).toEqual([{ id: "sub-1" }]);
    expect(await tools.events_list_subscriptions("limit=1", { page: false })).toEqual([{ id: "sub-1" }]);

    const firstHistory = await tools.events_history("limit=1", { page: true });
    const nextHistory = await tools.events_history("limit=1&cursor=next-evt", { page: true });
    expect(firstHistory).toEqual({ items: [{ id: "evt-1" }], next_cursor: "next-evt" });
    expect(nextHistory).toEqual({ items: [{ id: "evt-2" }] });
    expect("next_cursor" in (nextHistory as any)).toBe(false);
    expect(await tools.events_history("limit=1")).toEqual([{ id: "evt-1" }]);
    expect(await tools.events_history("limit=1", { page: false })).toEqual([{ id: "evt-1" }]);

    expect(calls).toEqual([
      { method: "listSources", query: "limit=1" },
      { method: "listSources", query: "limit=1&cursor=next-s" },
      { method: "listSources", query: "limit=1" },
      { method: "listSources", query: "limit=1" },
      { method: "listSubscriptions", query: "limit=1" },
      { method: "listSubscriptions", query: "limit=1&cursor=next-sub" },
      { method: "listSubscriptions", query: "limit=1" },
      { method: "listSubscriptions", query: "limit=1" },
      { method: "listEvents", query: "limit=1" },
      { method: "listEvents", query: "limit=1&cursor=next-evt" },
      { method: "listEvents", query: "limit=1" },
      { method: "listEvents", query: "limit=1" },
    ]);
    expect(authorized).toEqual([
      "list_sources:*", "list_sources:*", "list_sources:*", "list_sources:*",
      "list_subscriptions:*", "list_subscriptions:*", "list_subscriptions:*", "list_subscriptions:*",
      "history:*", "history:*", "history:*", "history:*",
    ]);

    const deniedCalls: string[] = [];
    const deniedClient: any = {
      async listSources() { deniedCalls.push("listSources"); return { items: [] }; },
      async listSubscriptions() { deniedCalls.push("listSubscriptions"); return { items: [] }; },
      async listEvents() { deniedCalls.push("listEvents"); return { items: [] }; },
    };
    const denied = createAgentTools({ client: deniedClient, authorize: async (request) => { throw new Error("not approved: " + request.operation); } });
    await expect(denied.events_list_sources("limit=1", { page: true })).rejects.toThrow(/list_sources.*not approved/);
    await expect(denied.events_list_subscriptions("limit=1", { page: true })).rejects.toThrow(/list_subscriptions.*not approved/);
    await expect(denied.events_history("limit=1", { page: true })).rejects.toThrow(/history.*not approved/);
    expect(deniedCalls).toEqual([]);
  });

});
