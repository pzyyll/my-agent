// Semantic Agent tools combining Event Center management APIs with local GitHub registration. A source already created
// by an earlier call (or before a restart) is found through paginated lookups and reused. GitHub registration is checked
// against GitHub's hook list before creating anything, so partial success is repaired by finding the existing hook and
// closing the Event Center metadata. One-time secrets and raw upstream error bodies never leave these tools.
import { EventCenterClient, EventCenterError } from "./client.ts";

export type GitHubHookInfo = { id: string | number; url?: string; events?: string[]; active?: boolean };
export type GitHubRegistrar = {
  register(input: { repository: string; webhookUrl: string; secret: string; events: string[] }): Promise<{ id?: string | number }>;
  list(repository: string): Promise<GitHubHookInfo[]>;
};
export type PendingRepair = { repository: string; sourceId: string; reason: string; webhookUrl: string };
export type GitHubRegistrarOptions = { baseUrl?: string; token: string; fetch?: typeof fetch };

/** A GitHub REST failure reduced to operation and status; response bodies are never copied into errors. */
export class GitHubApiError extends Error {
  readonly operation: string;
  readonly status: number;
  constructor(operation: string, status: number) {
    super(`GitHub ${operation} failed (HTTP ${status})`);
    this.name = "GitHubApiError";
    this.operation = operation;
    this.status = status;
  }
}

const DEFAULT_REGISTER_EVENTS = ["issues", "pull_request", "release", "ping"];

/** Real GitHub REST registrar and hook lister. Error messages carry only the operation and HTTP status. */
export function createGitHubRegistrar(options: GitHubRegistrarOptions): GitHubRegistrar {
  const base = (options.baseUrl ?? "https://api.github.com").replace(/\/+$/, "");
  const fetchImpl = options.fetch ?? fetch;
  const headers = {
    Authorization: `Bearer ${options.token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  return {
    async register({ repository, webhookUrl, secret, events }) {
      const res = await fetchImpl(`${base}/repos/${repository}/hooks`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "web", active: true, events, config: { url: webhookUrl, content_type: "json", secret, insecure_ssl: "0" } }),
      });
      if (!res.ok) throw new GitHubApiError("register", res.status);
      const created = (await res.json().catch(() => undefined)) as { id?: string | number } | undefined;
      if (created?.id === undefined || created.id === null || created.id === "") throw new Error("hook_id_missing");
      return { id: created.id };
    },
    async list(repository) {
      const hooks: GitHubHookInfo[] = [];
      let next: string | undefined = `${base}/repos/${repository}/hooks?per_page=100`;
      const seen = new Set<string>();
      while (next !== undefined && !seen.has(next)) {
        seen.add(next);
        const res = await fetchImpl(next, { method: "GET", headers });
        if (!res.ok) throw new GitHubApiError("list_hooks", res.status);
        const page = (await res.json().catch(() => undefined)) as unknown;
        if (!Array.isArray(page)) throw new Error("hook_list_invalid");
        for (const raw of page) {
          const hook = raw as { id?: string | number; config?: { url?: string }; url?: string; events?: string[]; active?: boolean };
          if (hook.id === undefined || hook.id === null) continue;
          hooks.push({ id: hook.id, ...(hook.config?.url ?? hook.url ? { url: hook.config?.url ?? hook.url } : {}), ...(Array.isArray(hook.events) ? { events: hook.events } : {}), ...(typeof hook.active === "boolean" ? { active: hook.active } : {}) });
        }
        next = nextLink(res.headers.get("link"), base);
      }
      return hooks;
    },
  };
}

function nextLink(link: string | null, base: string): string | undefined {
  if (!link) return undefined;
  for (const part of link.split(",")) {
    const match = /<([^>]+)>\s*;\s*rel="next"/.exec(part.trim());
    if (match?.[1]) return match[1].startsWith("http") ? match[1] : base + match[1];
  }
  return undefined;
}

function repairReason(error: unknown): string {
  if (error instanceof GitHubApiError) return `github_${error.operation}_http_${error.status}`;
  if (error instanceof EventCenterError) return `event_center_http_${error.status}`;
  if (error instanceof Error && ["registrar_not_configured", "webhook_url_missing", "hook_id_missing", "hook_list_invalid"].includes(error.message)) return error.message;
  return "registration_failed";
}

const REPO_SUBSCRIPTION_TYPES = [
  "github.issue.opened",
  "github.pull_request.opened",
  "github.pull_request.ready_for_review",
  "github.pull_request.review_requested",
];
const RELEASE_SUBSCRIPTION_TYPES = ["github.release.published"];

type Page<T> = { items?: T[]; next_cursor?: string | null };

async function collectPages<T>(fetchPage: (cursor?: string) => Promise<Page<T>>): Promise<T[]> {
  const out: T[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let i = 0; i < 1000; i++) {
    const page = await fetchPage(cursor);
    out.push(...(page.items ?? []));
    const next = page.next_cursor ?? undefined;
    if (!next) return out;
    if (seen.has(next)) throw new Error("pagination_loop");
    seen.add(next);
    cursor = next;
  }
  throw new Error("pagination_limit");
}

function queryString(params: Record<string, string | undefined>): string {
  const sp = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== "") sp.set(key, value);
  const s = sp.toString();
  return s ? "?" + s : "";
}

async function findGitHubSource(client: EventCenterClient, kind: "webhook" | "watcher", repository: string): Promise<any | undefined> {
  const items = await collectPages<any>((cursor) => client.listSources(queryString({ kind, limit: "50", cursor })));
  return items.find((item) => {
    const s = item?.source ?? item;
    return s?.provider === "github" && s?.kind === kind && (s?.external_id === repository || (kind === "watcher" && s?.config?.repository === repository));
  });
}

async function findSubscription(client: EventCenterClient, consumerId: string, sourceId: string): Promise<any | undefined> {
  const items = await collectPages<any>((cursor) => client.listSubscriptions(queryString({ consumer_id: consumerId, source_id: sourceId, limit: "50", cursor })));
  return items.find((s) => s?.consumer_id === consumerId && s?.source_id === sourceId);
}

async function ensureSubscription(client: EventCenterClient, consumerId: string, sourceId: string, filter: Record<string, unknown>): Promise<any> {
  const existing = await findSubscription(client, consumerId, sourceId);
  if (existing) return existing;
  try {
    return await client.createSubscription({ consumer_id: consumerId, source_id: sourceId, filter });
  } catch (error) {
    if (error instanceof EventCenterError && error.status === 409) {
      const again = await findSubscription(client, consumerId, sourceId);
      if (again) return again;
    }
    throw error;
  }
}

async function ensureGitHubHook(client: EventCenterClient, registrar: GitHubRegistrar, repository: string, source: any, webhookUrl: string, freshSecret: string | undefined): Promise<{ id: string | number; recovered?: boolean }> {
  const hooks = await registrar.list(repository);
  const storedId = source.metadata?.github_hook_id;
  const stored = storedId !== undefined ? hooks.find((h) => String(h.id) === String(storedId)) : undefined;
  const matching = stored ?? hooks.find((h) => h.url === webhookUrl);
  let hookId: string | number;
  let recovered = false;
  if (matching) {
    hookId = matching.id;
    recovered = stored === undefined;
  } else {
    let secret = freshSecret;
    if (!secret) {
      const rotated = await client.rotateWebhookSecret(source.id);
      secret = rotated?.secret;
      if (!secret) throw new Error("registration_failed");
      if (rotated?.url) webhookUrl = rotated.url;
    }
    const created = await registrar.register({ repository, webhookUrl, secret, events: DEFAULT_REGISTER_EVENTS });
    if (created?.id === undefined || created.id === null || created.id === "") throw new Error("hook_id_missing");
    hookId = created.id;
  }
  const already = source.metadata?.github_hook_id !== undefined && String(source.metadata.github_hook_id) === String(hookId);
  if (!already) {
    const patched = await client.patchSource(source.id, { metadata: { ...(source.metadata ?? {}), github_hook_id: hookId } });
    source.metadata = patched?.source?.metadata ?? { ...(source.metadata ?? {}), github_hook_id: hookId };
  }
  return { id: hookId, ...(recovered ? { recovered: true } : {}) };
}

/** Strips one-time secrets from a source-creation response before any tool result is returned to the model. */
export function redactCreatedSource<T extends Record<string, unknown>>(created: T): Record<string, unknown> {
  const { webhook_secret: _secret, ...safe } = created as Record<string, unknown>;
  return safe;
}

export type AgentToolsOptions = { client: EventCenterClient; registerGitHubWebhook?: GitHubRegistrar; pending?: PendingRepair[]; consumerId?: string };

export function createAgentTools(options: AgentToolsOptions) {
  const { client } = options;
  const pending = options.pending ?? [];
  const clearPending = (sourceId: string) => {
    for (let i = pending.length - 1; i >= 0; i--) if (pending[i]!.sourceId === sourceId) pending.splice(i, 1);
  };
  return {
    async events_list_sources(query = "") { return (await client.listSources(query)).items ?? []; },
    async events_watch_github_repository(input: { repository: string; name?: string; register?: boolean; consumer_id?: string; registerEvents?: string[] }) {
      const body = { name: input.name ?? `GitHub ${input.repository}`, kind: "webhook", provider: "github", external_id: input.repository };
      let created: any;
      let existing: any;
      try {
        created = await client.createSource(body, `gh-webhook:${input.repository}`);
      } catch (error) {
        if (error instanceof EventCenterError && error.status === 409) {
          existing = await findGitHubSource(client, "webhook", input.repository);
          if (!existing) throw error;
        } else {
          throw error;
        }
      }
      const source = created ? created.source : existing.source;
      let webhookUrl: string | undefined = created?.webhook?.url ?? existing?.webhook?.url;
      const freshSecret: string | undefined = created?.webhook_secret;
      let registration: { id: string | number; recovered?: boolean } | undefined;
      let pendingRepair: PendingRepair | undefined;
      if (input.register) {
        try {
          const registrar = options.registerGitHubWebhook;
          if (!registrar) throw new Error("registrar_not_configured");
          if (!webhookUrl) {
            const detail = await client.getSource(source.id);
            webhookUrl = detail?.webhook?.url;
            if (detail?.source?.metadata && !source.metadata) source.metadata = detail.source.metadata;
          }
          if (!webhookUrl) throw new Error("webhook_url_missing");
          registration = await ensureGitHubHook(client, registrar, input.repository, source, webhookUrl, freshSecret);
          clearPending(source.id);
        } catch (error) {
          pendingRepair = { repository: input.repository, sourceId: source.id, reason: repairReason(error), webhookUrl: webhookUrl ?? "" };
          clearPending(source.id);
          pending.push(pendingRepair);
        }
      }
      const consumerId = input.consumer_id ?? options.consumerId;
      let subscription: any;
      if (consumerId) subscription = await ensureSubscription(client, consumerId, source.id, { types: REPO_SUBSCRIPTION_TYPES });
      return {
        source,
        created: Boolean(created),
        ...(registration ? { registration } : {}),
        ...(subscription ? { subscription } : {}),
        ...(pendingRepair ? { pending_repair: pendingRepair } : {}),
      };
    },
    async events_watch_github_releases(input: { repository: string; name?: string; interval_seconds?: number; include_prereleases?: boolean; consumer_id?: string }) {
      const body = { name: input.name ?? `Release ${input.repository}`, kind: "watcher", provider: "github", config: { repository: input.repository, interval_seconds: input.interval_seconds ?? 900, include_prereleases: input.include_prereleases ?? false } };
      let created: any;
      let existing: any;
      try {
        created = await client.createSource(body);
      } catch (error) {
        if (error instanceof EventCenterError && error.status === 409) {
          existing = await findGitHubSource(client, "watcher", input.repository);
          if (!existing) throw error;
        } else {
          throw error;
        }
      }
      const source = created ? created.source : existing.source;
      const consumerId = input.consumer_id ?? options.consumerId;
      let subscription: any;
      if (consumerId) subscription = await ensureSubscription(client, consumerId, source.id, { types: RELEASE_SUBSCRIPTION_TYPES });
      if (created) return redactCreatedSource({ ...created, created: true, ...(subscription ? { subscription } : {}) });
      return { source, ...(existing.watcher ? { watcher: existing.watcher } : {}), created: false, ...(subscription ? { subscription } : {}) };
    },
    async events_create_webhook(input: { name: string; verification_type?: "hmac_sha256" | "bearer" }) {
      const created = await client.createSource({ name: input.name, kind: "webhook", provider: "generic", config: { verification_type: input.verification_type ?? "hmac_sha256" } });
      return redactCreatedSource(created);
    },
    async events_list_subscriptions(query = "") { return (await client.listSubscriptions(query)).items ?? []; },
    async events_subscribe(input: Record<string, unknown>) {
      if (typeof input.consumer_id === "string" && typeof input.source_id === "string") {
        const filter = (input.filter && typeof input.filter === "object" ? input.filter : {}) as Record<string, unknown>;
        return ensureSubscription(client, input.consumer_id, input.source_id, filter);
      }
      return client.createSubscription(input);
    },
    async events_unsubscribe(subscriptionId: string) { await client.deleteSubscription(subscriptionId); return { unsubscribed: subscriptionId }; },
    async events_pause(sourceId: string) { return (await client.patchSource(sourceId, { status: "paused" })).source; },
    async events_resume(sourceId: string) { return (await client.patchSource(sourceId, { status: "active" })).source; },
    async events_history(query = "") { return (await client.listEvents(query)).items ?? []; },
    pendingRepairs() { return pending.slice(); },
  };
}
