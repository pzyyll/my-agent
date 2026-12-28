import { describe, expect, test } from "bun:test";
import { EventCenterClient } from "../src/client.ts";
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
    const consumer = new EventConsumer({ client: fakeClient, signal: controller.signal, waitSeconds: 0, sleep: async () => {}, onEvent: async () => {} });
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
          return Response.json({ id: "sub-9", consumer_id: body.consumer_id, source_id: body.source_id, enabled: true }, { status: 201 });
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
      expect(hook.body.events).toContain("pull_request");
      const patch = seen.find((r) => r.method === "PATCH" && r.path === "/api/v1/sources/src-9")!;
      expect(patch.body.metadata.github_hook_id).toBe(4242);
      const sub = seen.find((r) => r.method === "POST" && r.path === "/api/v1/subscriptions")!;
      expect(sub.body).toMatchObject({ consumer_id: "cons-9", source_id: "src-9" });
      expect(sub.body.filter.types).toContain("github.pull_request.opened");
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
        if (!u.searchParams.get("cursor")) return Response.json({ items: [{ id: "sub-unrelated", consumer_id: "other", source_id: "other" }], next_cursor: "sub-page-2" });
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
      if (method === "POST" && u.pathname === "/repos/acme/repo/hooks") { hookPosts++; ghHook = { id: 77, active: true, config: { url: "https://events.test/hooks/wh_1" } }; return Response.json({ id: 77 }, { status: 201 }); }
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
        if (!u.searchParams.get("cursor")) return Response.json({ items: [{ id: "sub-other", consumer_id: "x", source_id: "y" }], next_cursor: "sub-rel-2" });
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

});
