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
        if (req.method === "POST" && url.pathname === "/repos/acme/repo/hooks") return Response.json({ id: 4242 }, { status: 201 });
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
      const hook = seen.find((r) => r.path === "/repos/acme/repo/hooks")!;
      expect(hook.method).toBe("POST");
      expect(hook.auth).toBe("Bearer gh-token");
      expect(hook.body.config).toMatchObject({ url: "https://events.test/hooks/wh_9", content_type: "json", secret: "whsec_REAL_SECRET" });
      expect(hook.body.events).toContain("pull_request");
      const patch = seen.find((r) => r.method === "PATCH" && r.path === "/api/v1/sources/src-9")!;
      expect(patch.body.metadata.github_hook_id).toBe(4242);
      const sub = seen.find((r) => r.path === "/api/v1/subscriptions")!;
      expect(sub.body).toMatchObject({ consumer_id: "cons-9", source_id: "src-9" });
      expect(sub.body.filter.types).toContain("github.pull_request.opened");
      expect(tools.pendingRepairs()).toHaveLength(0);
    } finally {
      server.stop(true);
    }
  });
});
