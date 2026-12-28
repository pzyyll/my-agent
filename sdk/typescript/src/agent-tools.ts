// Semantic Agent tools combining Event Center management APIs with local GitHub registration. GitHub registration failures
// keep an explicit pending_repair state instead of silently creating a duplicate webhook entry. One-time secrets never
// leave these tools (webhook_secret is stripped before returning any tool result to the model).
import type { EventCenterClient } from "./client.ts";

export type GitHubRegistrar = (input: { repository: string; webhookUrl: string; secret: string; events: string[] }) => Promise<{ id?: string | number }>;
export type PendingRepair = { repository: string; sourceId: string; reason: string; webhookUrl: string };
export type GitHubRegistrarOptions = { baseUrl?: string; token: string; fetch?: typeof fetch };

/** Real GitHub REST registrar: POST /repos/{owner}/{repo}/hooks with the Event Center webhook URL and HMAC secret. */
export function createGitHubRegistrar(options: GitHubRegistrarOptions): GitHubRegistrar {
  const base = (options.baseUrl ?? "https://api.github.com").replace(/\/+$/, "");
  const fetchImpl = options.fetch ?? fetch;
  return async ({ repository, webhookUrl, secret, events }) => {
    const res = await fetchImpl(`${base}/repos/${repository}/hooks`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${options.token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: "web", active: true, events, config: { url: webhookUrl, content_type: "json", secret, insecure_ssl: "0" } }),
    });
    if (!res.ok) {
      const detail = (await res.text().catch(() => "")).slice(0, 200);
      throw new Error(`GitHub webhook registration failed: HTTP ${res.status}${detail ? ": " + detail : ""}`);
    }
    const created = (await res.json()) as { id?: string | number };
    return { id: created.id };
  };
}

const REPO_SUBSCRIPTION_TYPES = [
  "github.issue.opened",
  "github.pull_request.opened",
  "github.pull_request.ready_for_review",
  "github.pull_request.review_requested",
];

/** Strips one-time secrets from a source-creation response before any tool result is returned to the model. */
export function redactCreatedSource<T extends Record<string, unknown>>(created: T): Record<string, unknown> {
  const { webhook_secret: _secret, ...safe } = created as Record<string, unknown>;
  return safe;
}

export function createAgentTools(options: { client: EventCenterClient; registerGitHubWebhook?: GitHubRegistrar; pending?: PendingRepair[]; consumerId?: string }) {
  const { client } = options;
  const pending = options.pending ?? [];
  return {
    async events_list_sources(query = "") { return (await client.listSources(query)).items ?? []; },
    async events_watch_github_repository(input: { repository: string; name?: string; register?: boolean; consumer_id?: string; registerEvents?: string[] }) {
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
      const sourceId: string = created.source.id;
      let registration: { id?: string | number } | undefined;
      let pendingRepair: PendingRepair | undefined;
      if (input.register) {
        try {
          if (!options.registerGitHubWebhook) throw new Error("GitHub registrar is not configured");
          const events = input.registerEvents ?? ["issues", "pull_request", "release", "ping"];
          registration = await options.registerGitHubWebhook({ repository: input.repository, webhookUrl: created.webhook.url, secret: created.webhook_secret, events });
          const existingMeta = created.source.metadata ?? {};
          await client.patchSource(sourceId, { metadata: { ...existingMeta, github_hook_id: registration.id } });
        } catch (error: any) {
          pendingRepair = { repository: input.repository, sourceId, reason: String(error?.message ?? error), webhookUrl: created.webhook.url };
          pending.push(pendingRepair);
        }
      }
      let subscription: any;
      const consumerId = input.consumer_id ?? options.consumerId;
      if (consumerId) {
        subscription = await client.createSubscription({ consumer_id: consumerId, source_id: sourceId, filter: { types: REPO_SUBSCRIPTION_TYPES } });
      }
      return {
        source: created.source, created: true,
        ...(registration ? { registration } : {}),
        ...(subscription ? { subscription } : {}),
        ...(pendingRepair ? { pending_repair: pendingRepair } : {}),
      };
    },
    async events_watch_github_releases(input: { repository: string; name?: string; interval_seconds?: number; include_prereleases?: boolean }) {
      const created: any = await client.createSource({ name: input.name ?? `Release ${input.repository}`, kind: "watcher", provider: "github", config: { repository: input.repository, interval_seconds: input.interval_seconds ?? 900, include_prereleases: input.include_prereleases ?? false } });
      return redactCreatedSource(created);
    },
    async events_create_webhook(input: { name: string; verification_type?: "hmac_sha256" | "bearer" }) {
      const created = await client.createSource({ name: input.name, kind: "webhook", provider: "generic", config: { verification_type: input.verification_type ?? "hmac_sha256" } });
      return redactCreatedSource(created);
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
