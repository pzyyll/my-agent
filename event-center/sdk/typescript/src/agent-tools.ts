// Semantic Agent tools combining Event Center management APIs with local GitHub registration. A source already created
// by an earlier call (or before a restart) is found through paginated lookups and reused. GitHub registration is checked
// against GitHub's hook list before creating anything, so partial success is repaired by finding the existing hook and
// closing the Event Center metadata. One-time secrets and raw upstream error bodies never leave these tools.
import { EventCenterClient, EventCenterError, MissingConsumerIdError } from "./client.ts";
import { assertValidInstructions, hasOwn } from "./instructions.ts";
import { MAX_SUBSCRIPTION_TITLE_CODE_POINTS, normalizeSubscriptionTitle, subscriptionTitleCodePointLength } from "./title.ts";

export type GitHubHookInfo = { id: string | number; url?: string; events?: string[]; active?: boolean };
export type GitHubRegistrar = {
  register(input: { repository: string; webhookUrl: string; secret: string; events: string[] }): Promise<{ id?: string | number }>;
  list(repository: string): Promise<GitHubHookInfo[]>;
};
export type PendingRepair = { repository: string; sourceId: string; reason: string; webhookUrl: string; subscriptionId?: string };
export type AgentToolOperation =
  | "list_sources"
  | "watch_github_repository"
  | "register_hook"
  | "rotate_secret"
  | "watch_github_releases"
  | "create_webhook"
  | "list_subscriptions"
  | "subscribe"
  | "unsubscribe"
  | "pause"
  | "resume"
  | "history";
export type AuthorizationRequest = { operation: AgentToolOperation; repository: string };
export type Authorize = (request: AuthorizationRequest) => void | Promise<void>;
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

const DEFAULT_REGISTER_EVENTS = ["issues", "pull_request", "release", "workflow_run", "ping"];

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

/** Authorization refusal: never downgraded to pending_repair and never followed by any write. */
export class AuthorizationError extends Error {
  readonly operation: string;
  readonly repository: string;
  constructor(operation: string, repository: string, message?: string) {
    super(message ?? `event-center: operation ${operation} on ${repository} is not approved for this session`);
    this.name = "AuthorizationError";
    this.operation = operation;
    this.repository = repository;
  }
}

/** A verified-state mismatch that must surface as pending_repair instead of being overwritten. */
class ToolStateError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.name = "ToolStateError";
    this.code = code;
  }
}

const SAFE_REASONS = new Set(["registrar_not_configured", "webhook_url_missing", "hook_id_missing", "hook_list_invalid", "register_events_invalid", "github_gh_not_found", "github_gh_unavailable", "github_command_timeout", "github_gh_failed"]);

function repairReason(error: unknown): string {
  if (error instanceof ToolStateError) return error.code;
  if (error instanceof GitHubApiError) return `github_${error.operation}_http_${error.status}`;
  if (error instanceof EventCenterError) return `event_center_http_${error.status}`;
  if (error instanceof Error && SAFE_REASONS.has(error.message)) return error.message;
  return "registration_failed";
}

// New repository watches receive opened issues and every pull request action, including actions added later.
// Existing subscriptions are never rewritten, and the default GitHub hook categories stay unchanged.
const REPO_SUBSCRIPTION_TYPES = ["github.issue.opened", "github.pull_request.*", "github.workflow_run.completed"];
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

function canonicalConditionValue(value: unknown): string | undefined {
  if (typeof value === "string") return "s:" + JSON.stringify(value);
  if (typeof value === "boolean") return "b:" + (value ? "1" : "0");
  if (typeof value === "number") return Number.isSafeInteger(value) ? "n:" + String(value) : undefined;
  return undefined;
}

function canonicalConditions(conditions: unknown): string | undefined {
  if (conditions === undefined || conditions === null) return "[]";
  if (!Array.isArray(conditions)) return undefined;
  const keys = new Set<string>();
  for (const condition of conditions) {
    if (!condition || typeof condition !== "object" || Array.isArray(condition)) return undefined;
    const record = condition as Record<string, unknown>;
    const keysOf = Object.keys(record);
    if (keysOf.length !== 3 || !keysOf.includes("field") || !keysOf.includes("operator") || !keysOf.includes("values")) return undefined;
    if (typeof record.field !== "string" || record.operator !== "in" || !Array.isArray(record.values)) return undefined;
    const values = new Set<string>();
    for (const value of record.values) {
      const canonical = canonicalConditionValue(value);
      if (canonical === undefined) return undefined;
      values.add(canonical);
    }
    keys.add(JSON.stringify([record.field, [...values].sort()]));
  }
  return "[" + [...keys].sort().join(",") + "]";
}

/** True when both condition lists impose the same restriction. Missing or empty lists impose none; value order and condition order do not matter, JSON type does. */
export function sameSubscriptionConditions(left: unknown, right: unknown): boolean {
  const canonical = canonicalConditions(left);
  return canonical !== undefined && canonical === canonicalConditions(right);
}

function canonicalRules(rules: unknown): string | undefined {
  if (rules === undefined || rules === null) return "[]";
  if (!Array.isArray(rules)) return undefined;
  const entries = new Set<string>();
  for (const rule of rules) {
    if (!rule || typeof rule !== "object" || Array.isArray(rule)) return undefined;
    const record = rule as Record<string, unknown>;
    if (Object.keys(record).some((key) => key !== "type" && key !== "conditions")) return undefined;
    if (typeof record.type !== "string" || record.type.length === 0) return undefined;
    const conditions = canonicalConditions(record.conditions);
    if (conditions === undefined) return undefined;
    // Identical rules are the same restriction; rules sharing a type with different conditions stay distinct.
    entries.add(JSON.stringify([record.type, conditions]));
  }
  return "[" + [...entries].sort().join(",") + "]";
}

/** True when both event rule lists impose the same restriction. Rule, condition and value order do not matter; duplicate identical rules collapse, JSON type does not. */
export function sameSubscriptionRules(left: unknown, right: unknown): boolean {
  const canonical = canonicalRules(left);
  return canonical !== undefined && canonical === canonicalRules(right);
}

function explicitFilterObject(value: unknown): Record<string, unknown> {
  if (value === undefined) return {};
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new ToolStateError("filter_invalid");
  return value as Record<string, unknown>;
}

function hasRulesFilter(filter: unknown): boolean {
  return !!filter && typeof filter === "object" && !Array.isArray(filter) && Object.prototype.hasOwnProperty.call(filter, "rules") && (filter as Record<string, unknown>).rules !== undefined;
}

function sameExcludedActors(left: unknown, right: unknown): boolean {
  const normalize = (value: unknown): Set<string> | undefined => {
    if (value === undefined || value === null) return new Set();
    if (!Array.isArray(value)) return undefined;
    const set = new Set<string>();
    for (const actor of value) {
      if (typeof actor !== "string") return undefined;
      set.add(actor);
    }
    return set;
  };
  const a = normalize(left), b = normalize(right);
  if (a === undefined || b === undefined || a.size !== b.size) return false;
  for (const actor of a) if (!b.has(actor)) return false;
  return true;
}

function filterSatisfies(existingFilter: any, requestedFilter: Record<string, unknown>): boolean {
  const requestedHasRules = hasRulesFilter(requestedFilter);
  const existingHasRules = hasRulesFilter(existingFilter);
  if (requestedHasRules || existingHasRules) {
    // Event rules are a distinct filter form: never reuse or rewrite a legacy filter, or the reverse.
    if (!requestedHasRules || !existingHasRules) return false;
    if ((requestedFilter as any).types !== undefined || (requestedFilter as any).conditions !== undefined) return false;
    if (existingFilter.types !== undefined || existingFilter.conditions !== undefined) return false;
    if (!sameSubscriptionRules(existingFilter.rules, (requestedFilter as any).rules)) return false;
    return sameExcludedActors(existingFilter.exclude_actors, (requestedFilter as any).exclude_actors);
  }
  if (!sameSubscriptionConditions(existingFilter?.conditions, (requestedFilter as any)?.conditions)) return false;
  const requested = (requestedFilter as any)?.types;
  if (!Array.isArray(requested) || requested.length === 0) return true;
  const existing = existingFilter?.types;
  if (existing === undefined || existing === null) return true; // no type whitelist means every event type
  if (!Array.isArray(existing)) return false;
  return requested.every((type) => existing.includes(type));
}

type EnsureSubscriptionResult = { subscription: any; pendingReason?: string; changed: boolean };

function subscriptionPendingRepair(sourceId: string, reason: string, subscription: any): PendingRepair {
  return { repository: "*", sourceId, reason, webhookUrl: "", ...(subscription?.id ? { subscriptionId: subscription.id } : {}) };
}

function optionalInstructions(input: Record<string, unknown>, operation: string): string | undefined {
  if (!hasOwn(input, "instructions")) return undefined;
  assertValidInstructions(input.instructions, operation);
  return input.instructions;
}

function automaticSubscriptionTitle(candidates: Array<string | undefined>, fallback: string): string {
  for (const candidate of [...candidates, fallback]) {
    if (typeof candidate !== "string") continue;
    const singleLine = candidate.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
    if (!singleLine) continue;
    if (subscriptionTitleCodePointLength(singleLine) <= MAX_SUBSCRIPTION_TITLE_CODE_POINTS) return singleLine;
    let truncated = "";
    let count = 0;
    for (const codePoint of singleLine) {
      if (count >= MAX_SUBSCRIPTION_TITLE_CODE_POINTS) break;
      truncated += codePoint;
      count += 1;
    }
    const trimmed = truncated.trim();
    if (trimmed) return trimmed;
  }
  return "Subscription";
}

async function ensureSubscription(
  client: EventCenterClient,
  consumerId: string,
  sourceId: string,
  title: string,
  filter: Record<string, unknown>,
  instructions?: string,
): Promise<EnsureSubscriptionResult> {
  const check = (existing: any): EnsureSubscriptionResult => {
    if (existing?.enabled === false) return { subscription: existing, pendingReason: "subscription_disabled", changed: false };
    if (!filterSatisfies(existing?.filter, filter)) return { subscription: existing, pendingReason: "subscription_filter_mismatch", changed: false };
    if (instructions !== undefined) {
      const stored = typeof existing?.instructions === "string" ? existing.instructions : "";
      if (stored !== instructions) {
        return { subscription: existing, pendingReason: "subscription_instructions_mismatch", changed: false };
      }
    }
    return { subscription: existing, changed: false };
  };
  const existing = await findSubscription(client, consumerId, sourceId);
  if (existing) return check(existing);
  try {
    const body = { consumer_id: consumerId, source_id: sourceId, title, filter, ...(instructions !== undefined ? { instructions } : {}) };
    return { subscription: await client.createSubscription(body), changed: true };
  } catch (error) {
    if (error instanceof EventCenterError && error.status === 409) {
      const again = await findSubscription(client, consumerId, sourceId);
      if (again) return check(again);
    }
    throw error;
  }
}

function normalizeRegisterEvents(input: string[] | undefined): string[] {
  if (input === undefined) return [...DEFAULT_REGISTER_EVENTS];
  if (!Array.isArray(input)) throw new ToolStateError("register_events_invalid");
  const events = [...new Set(input.filter((item) => typeof item === "string").map((item) => item.trim()).filter(Boolean))];
  if (events.length === 0) throw new ToolStateError("register_events_invalid");
  return events;
}

async function ensureGitHubHook(
  client: EventCenterClient,
  registrar: GitHubRegistrar,
  repository: string,
  source: any,
  webhookUrl: string,
  freshSecret: string | undefined,
  requestedEvents: string[],
  authorize: Authorize,
): Promise<{ id: string | number; recovered?: boolean }> {
  await authorize({ operation: "register_hook", repository });
  const hooks = await registrar.list(repository);
  const storedId = source.metadata?.github_hook_id;
  const stored = storedId !== undefined ? hooks.find((h) => String(h.id) === String(storedId)) : undefined;
  const matching = stored ?? hooks.find((h) => h.url === webhookUrl);
  let hookId: string | number;
  let recovered = false;
  if (matching) {
    if (matching.url !== webhookUrl) throw new ToolStateError("github_hook_url_mismatch");
    if (matching.active !== true) throw new ToolStateError("github_hook_inactive");
    const currentEvents = Array.isArray(matching.events) ? matching.events : [];
    if (!requestedEvents.every((event) => currentEvents.includes(event))) throw new ToolStateError("github_hook_events_mismatch");
    hookId = matching.id;
    recovered = stored === undefined;
  } else {
    let secret = freshSecret;
    if (!secret) {
      // Rotation is a distinct, explicitly approved operation: permission to register a hook never implies it.
      await authorize({ operation: "rotate_secret", repository });
      const rotated = await client.rotateWebhookSecret(source.id);
      secret = rotated?.secret;
      if (!secret) throw new Error("registration_failed");
      if (rotated?.url) webhookUrl = rotated.url;
    }
    const created = await registrar.register({ repository, webhookUrl, secret, events: requestedEvents });
    if (created?.id === undefined || created.id === null || created.id === "") throw new Error("hook_id_missing");
    hookId = created.id;
  }
  const already = source.metadata?.github_hook_id !== undefined && String(source.metadata.github_hook_id) === String(hookId);
  if (!already) {
    // Persist the verified hook id only after the hook matched (or was freshly registered with the requested events).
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

export type AgentToolsOptions = { client: EventCenterClient; registerGitHubWebhook?: GitHubRegistrar; pending?: PendingRepair[]; consumerId?: string; authorize?: Authorize };
export type AgentToolPage<T> = { items: T[]; next_cursor?: string };
export type AgentToolListOptions = { page?: boolean };

export function createAgentTools(options: AgentToolsOptions) {
  const { client } = options;
  const pending = options.pending ?? [];
  const clearPending = (sourceId: string) => {
    for (let i = pending.length - 1; i >= 0; i--) if (pending[i]!.sourceId === sourceId) pending.splice(i, 1);
  };
  const authorize: Authorize = async (request) => {
    if (!options.authorize) return;
    try {
      await options.authorize(request);
    } catch (error) {
      if (error instanceof AuthorizationError) throw error;
      throw new AuthorizationError(request.operation, request.repository);
    }
  };
  const recordPending = (repair: PendingRepair) => {
    clearPending(repair.sourceId);
    pending.push(repair);
    return repair;
  };
  function listTool<T>(operation: "list_sources" | "list_subscriptions" | "history", load: (query: string) => Promise<{ items?: T[]; next_cursor?: string | null }>) {
    function list(query?: string, options?: { page?: false }): Promise<T[]>;
    function list(query: string, options: { page: true }): Promise<AgentToolPage<T>>;
    function list(query: string, options: AgentToolListOptions): Promise<T[] | AgentToolPage<T>>;
    async function list(query = "", options: AgentToolListOptions = {}) {
      await authorize({ operation, repository: "*" });
      const response = await load(query);
      const items = response.items ?? [];
      const { next_cursor } = response;
      if (options.page !== true) return items;
      return { items, ...(next_cursor ? { next_cursor } : {}) };
    }
    return list;
  }
  return {
    events_list_sources: listTool("list_sources", (query) => client.listSources(query)),
    async events_watch_github_repository(input: { repository: string; name?: string; register?: boolean; consumer_id?: string; registerEvents?: string[]; filter?: Record<string, unknown> }) {
      await authorize({ operation: "watch_github_repository", repository: input.repository });
      // Authorization for a GitHub write is checked before any source creation/lookup: a watch-only grant cannot
      // create a source or touch GitHub merely because the model passed register:true.
      if (input.register) await authorize({ operation: "register_hook", repository: input.repository });
      const explicitFilter = input.filter === undefined ? undefined : explicitFilterObject(input.filter);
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
      if (!created && source.status === "paused") {
        const pendingRepair = recordPending({ repository: input.repository, sourceId: source.id, reason: "source_paused", webhookUrl: webhookUrl ?? "" });
        return { source, created: false, pending_repair: pendingRepair };
      }
      const freshSecret: string | undefined = created?.webhook_secret;
      const reasons: string[] = [];
      let registration: { id: string | number; recovered?: boolean } | undefined;
      if (input.register) {
        try {
          const registrar = options.registerGitHubWebhook;
          if (!registrar) throw new Error("registrar_not_configured");
          const requestedEvents = normalizeRegisterEvents(input.registerEvents);
          if (!webhookUrl) {
            const detail = await client.getSource(source.id);
            webhookUrl = detail?.webhook?.url;
            if (detail?.source?.metadata && !source.metadata) source.metadata = detail.source.metadata;
          }
          if (!webhookUrl) throw new Error("webhook_url_missing");
          registration = await ensureGitHubHook(client, registrar, input.repository, source, webhookUrl, freshSecret, requestedEvents, authorize);
        } catch (error) {
          if (error instanceof AuthorizationError) throw error;
          reasons.push(repairReason(error));
        }
      }
      const consumerId = input.consumer_id ?? options.consumerId;
      let subscription: any;
      if (consumerId) {
        const requestedFilter = explicitFilter ?? { types: REPO_SUBSCRIPTION_TYPES };
        const subscriptionTitle = automaticSubscriptionTitle([source?.name, input.name], `GitHub ${input.repository}`);
        const ensured = await ensureSubscription(client, consumerId, source.id, subscriptionTitle, requestedFilter);
        subscription = ensured.subscription;
        if (ensured.pendingReason) reasons.push(ensured.pendingReason);
      }
      const pendingRepair = reasons.length > 0
        ? recordPending({ repository: input.repository, sourceId: source.id, reason: [...new Set(reasons)].join(","), webhookUrl: webhookUrl ?? "", ...(subscription?.id ? { subscriptionId: subscription.id } : {}) })
        : undefined;
      if (!pendingRepair && input.register && registration) clearPending(source.id);
      return {
        source,
        created: Boolean(created),
        ...(registration ? { registration } : {}),
        ...(subscription ? { subscription } : {}),
        ...(pendingRepair ? { pending_repair: pendingRepair } : {}),
      };
    },
    async events_watch_github_releases(input: { repository: string; name?: string; interval_seconds?: number; include_prereleases?: boolean; consumer_id?: string }) {
      await authorize({ operation: "watch_github_releases", repository: input.repository });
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
      if (!created && source.status === "paused") {
        const pendingRepair = recordPending({ repository: input.repository, sourceId: source.id, reason: "source_paused", webhookUrl: "" });
        return { source, ...(existing.watcher ? { watcher: existing.watcher } : {}), created: false, pending_repair: pendingRepair };
      }
      const consumerId = input.consumer_id ?? options.consumerId;
      let subscription: any;
      let pendingReason: string | undefined;
      if (consumerId) {
        const subscriptionTitle = automaticSubscriptionTitle([source?.name, input.name], `Release ${input.repository}`);
        const ensured = await ensureSubscription(client, consumerId, source.id, subscriptionTitle, { types: RELEASE_SUBSCRIPTION_TYPES });
        subscription = ensured.subscription;
        pendingReason = ensured.pendingReason;
      }
      let pendingRepair: PendingRepair | undefined;
      if (pendingReason) pendingRepair = recordPending({ repository: input.repository, sourceId: source.id, reason: pendingReason, webhookUrl: "", ...(subscription?.id ? { subscriptionId: subscription.id } : {}) });
      else clearPending(source.id);
      if (created) return redactCreatedSource({ ...created, created: true, ...(subscription ? { subscription } : {}), ...(pendingRepair ? { pending_repair: pendingRepair } : {}) });
      return { source, ...(existing.watcher ? { watcher: existing.watcher } : {}), created: false, ...(subscription ? { subscription } : {}), ...(pendingRepair ? { pending_repair: pendingRepair } : {}) };
    },
    async events_create_webhook(input: { name: string; verification_type?: "hmac_sha256" | "bearer" }) {
      await authorize({ operation: "create_webhook", repository: "*" });
      const created = await client.createSource({ name: input.name, kind: "webhook", provider: "generic", config: { verification_type: input.verification_type ?? "hmac_sha256" } });
      return redactCreatedSource(created);
    },
    events_list_subscriptions: listTool("list_subscriptions", (query) => client.listSubscriptions(query)),
    async events_subscribe(input: Record<string, unknown>) {
      await authorize({ operation: "subscribe", repository: "*" });
      const title = normalizeSubscriptionTitle(input?.title, "events_subscribe");
      const explicitFilter = input.filter === undefined ? undefined : explicitFilterObject(input.filter);
      if (typeof input.consumer_id === "string" && typeof input.source_id === "string") {
        const filter = explicitFilter ?? {};
        const instructions = optionalInstructions(input, "events_subscribe");
        const ensured = await ensureSubscription(client, input.consumer_id, input.source_id, title, filter, instructions);
        if (ensured.pendingReason) return { subscription: ensured.subscription, pending_repair: subscriptionPendingRepair(input.source_id, ensured.pendingReason, ensured.subscription) };
        return ensured.subscription;
      }
      return client.createSubscription({ ...input, title });
    },
    async events_ensure_subscription(input: { consumer_id: string; source_id: string; title: string; filter?: Record<string, unknown>; instructions?: string }) {
      await authorize({ operation: "subscribe", repository: "*" });
      const consumerId = typeof input?.consumer_id === "string" && input.consumer_id.trim() !== "" ? input.consumer_id : options.consumerId;
      if (!consumerId) throw new MissingConsumerIdError("events_ensure_subscription");
      if (typeof input?.source_id !== "string" || input.source_id.trim() === "") throw new ToolStateError("source_id_invalid");
      const title = normalizeSubscriptionTitle((input ?? {}).title, "events_ensure_subscription");
      const instructions = optionalInstructions((input ?? {}) as Record<string, unknown>, "events_ensure_subscription");
      const explicitFilter = input.filter === undefined ? undefined : explicitFilterObject(input.filter);
      const ensured = await ensureSubscription(client, consumerId, input.source_id, title, explicitFilter ?? {}, instructions);
      const pendingRepair = ensured.pendingReason ? subscriptionPendingRepair(input.source_id, ensured.pendingReason, ensured.subscription) : undefined;
      return {
        changed: ensured.changed,
        subscription: ensured.subscription,
        ...(pendingRepair ? { pending_repair: pendingRepair } : {}),
      };
    },
    async events_unsubscribe(subscriptionId: string) {
      await authorize({ operation: "unsubscribe", repository: "*" });
      await client.deleteSubscription(subscriptionId);
      return { unsubscribed: subscriptionId };
    },
    async events_pause(sourceId: string) {
      await authorize({ operation: "pause", repository: "*" });
      return (await client.patchSource(sourceId, { status: "paused" })).source;
    },
    async events_resume(sourceId: string) {
      await authorize({ operation: "resume", repository: "*" });
      return (await client.patchSource(sourceId, { status: "active" })).source;
    },
    events_history: listTool("history", (query) => client.listEvents(query)),
    pendingRepairs() { return pending.slice(); },
  };
}
