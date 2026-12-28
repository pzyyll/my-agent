// Semantic Agent tools combining Event Center management APIs with local GitHub registration. GitHub registration failures
// keep an explicit pending_repair state instead of silently creating a duplicate webhook entry.
import type { EventCenterClient } from "./client.ts";

export type GitHubRegistrar = (input: { repository: string; webhookUrl: string; secret: string; events: string[] }) => Promise<{ id?: string | number }>;
export type PendingRepair = { repository: string; sourceId: string; reason: string; webhookUrl: string };

export function createAgentTools(options: { client: EventCenterClient; registerGitHubWebhook?: GitHubRegistrar; pending?: PendingRepair[] }) {
  const { client } = options;
  const pending = options.pending ?? [];
  return {
    async events_list_sources(query = "") { return (await client.listSources(query)).items ?? []; },
    async events_watch_github_repository(input: { repository: string; name?: string; register?: boolean }) {
      const body = { name: input.name ?? `GitHub ${input.repository}`, kind: "webhook", provider: "github", external_id: input.repository };
      let created: any;
      try { created = await client.createSource(body, `gh-webhook:${input.repository}`); }
      catch (error: any) {
        if (error?.status === 409) {
          const existing = (await client.listSources("?kind=webhook")).items?.find((s: any) => s.source?.provider === "github" && s.source?.external_id === input.repository);
          if (existing) return { source: existing, created: false };
        }
        throw error;
      }
      if (input.register && options.registerGitHubWebhook) {
        try { await options.registerGitHubWebhook({ repository: input.repository, webhookUrl: created.webhook.url, secret: created.webhook_secret, events: ["issues", "pull_request", "release", "ping"] }); }
        catch (error: any) {
          const item: PendingRepair = { repository: input.repository, sourceId: created.source.id, reason: String(error?.message ?? error), webhookUrl: created.webhook.url };
          pending.push(item);
          return { source: created.source, created: true, pending_repair: item };
        }
      }
      return { source: created.source, created: true };
    },
    async events_watch_github_releases(input: { repository: string; name?: string; interval_seconds?: number; include_prereleases?: boolean }) {
      return client.createSource({ name: input.name ?? `Release ${input.repository}`, kind: "watcher", provider: "github", config: { repository: input.repository, interval_seconds: input.interval_seconds ?? 900, include_prereleases: input.include_prereleases ?? false } });
    },
    async events_create_webhook(input: { name: string; verification_type?: "hmac_sha256" | "bearer" }) {
      return client.createSource({ name: input.name, kind: "webhook", provider: "generic", config: { verification_type: input.verification_type ?? "hmac_sha256" } });
    },
    async events_list_subscriptions(query = "") { return (await client.listSubscriptions(query)).items ?? []; },
    async events_subscribe(input: Record<string, unknown>) { return client.createSubscription(input); },
    async events_unsubscribe(subscriptionId: string) { await client.deleteSubscription(subscriptionId); return { unsubscribed: subscriptionId }; },
    async events_pause(sourceId: string) { return (await client.patchSource(sourceId, { status: "paused" })).source; },
    async events_resume(sourceId: string) { return (await client.patchSource(sourceId, { status: "active" })).source; },
    async events_history(query = "") { return (await client.listEvents(query)).items ?? []; },
    pendingRepairs() { return pending.slice(); },
  };
}
