// M2 GitHub hook tools: read-only hook diagnosis and gated additive hook event repair. Repository, webhook URL and
// stored hook id always come from Event Center; handlers receive the broker-resolved SessionTools and never expose
// GitHub or Event Center credentials. Check never mutates; add only PATCHes add_events for missing valid categories.
import { forbidden, invalid, isChordError, type Static } from "@earendil-works/pi-roam/v1";
import { EventCenterError, GitHubApiError, type GitHubHookInfo, type SourceWithWebhook } from "@event-center/sdk";
import { githubRegistrar } from "./github.server.ts";
import type { SessionTools } from "./session-tools.server.ts";
import type { addGithubHookEventsParameters, addGithubHookEventsResult, checkGithubHookParameters, checkGithubHookResult } from "./hook-schemas.ts";

type CheckGithubHookArgs = Static<typeof checkGithubHookParameters>;
type CheckGithubHookResult = Static<typeof checkGithubHookResult>;
type AddGithubHookEventsArgs = Static<typeof addGithubHookEventsParameters>;
type AddGithubHookEventsResult = Static<typeof addGithubHookEventsResult>;
type MatchedBy = "stored_id" | "url";
type StoredHookId = { id?: string | number; canonical?: string; problem?: "missing" | "invalid" };

type WebhookSource = {
  id: string;
  repository: string;
  webhookUrl: string;
  stored: StoredHookId;
};

const SAFE_GITHUB_MESSAGES = new Set([
  "github_gh_not_found",
  "github_gh_unavailable",
  "github_command_timeout",
  "github_gh_failed",
  "github_add_events_failed",
  "github_repository_invalid",
  "hook_list_invalid",
  "hook_id_missing",
]);

const REPOSITORY_OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const REPOSITORY_NAME = /^[A-Za-z0-9._-]{1,100}$/;
const HOOK_ID_PATTERN = /^[1-9][0-9]{0,19}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireId(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) throw invalid("args", `${field} must be a non-empty string`);
  return value;
}

function normalizeRequestedEvents(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 50) {
    throw invalid("args", `${field} must be an array of 1-50 GitHub hook event categories`);
  }
  const events: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item === "*" || !/^[a-z][a-z0-9_]{0,63}$/.test(item)) {
      throw invalid("args", `${field} contains an invalid GitHub hook event category; wildcard * and malformed names are not allowed`);
    }
    if (!events.includes(item)) events.push(item);
  }
  return events;
}

function safeRepository(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const parts = raw.split("/");
  if (parts.length !== 2) return undefined;
  const [owner, repo] = parts;
  if (!owner || !repo || repo === "." || repo === "..") return undefined;
  if (!REPOSITORY_OWNER.test(owner) || !REPOSITORY_NAME.test(repo)) return undefined;
  return `${owner}/${repo}`;
}

function normalizeStoredHookId(raw: unknown): StoredHookId {
  if (raw === undefined || raw === null || raw === "") return { problem: "missing" };
  if (typeof raw === "number") {
    if (Number.isInteger(raw) && raw > 0 && raw <= Number.MAX_SAFE_INTEGER) return { id: raw, canonical: String(raw) };
    return { problem: "invalid" };
  }
  if (typeof raw === "string" && HOOK_ID_PATTERN.test(raw)) return { id: raw, canonical: raw };
  return { problem: "invalid" };
}

async function loadWebhookSource(deps: SessionTools, sourceId: string): Promise<WebhookSource> {
  let entry: SourceWithWebhook;
  try {
    entry = await deps.client.getSource(sourceId);
  } catch (error) {
    if (error instanceof EventCenterError && error.status === 404) throw invalid("args", "source not found");
    if (error instanceof EventCenterError) throw new Error(`event-center: source lookup failed (HTTP ${error.status})`);
    throw new Error("event-center: source lookup failed");
  }
  const source = entry?.source;
  if (!source || source.provider !== "github" || source.kind !== "webhook") throw invalid("args", "source is not a GitHub webhook");
  const repository = safeRepository(source.external_id);
  if (!repository) throw invalid("args", "source is not a GitHub webhook");
  const webhookUrl = typeof entry.webhook?.url === "string" ? entry.webhook.url : "";
  const metadata = isRecord(source.metadata) ? source.metadata : {};
  const storedRaw = metadata.github_hook_id;
  return {
    id: typeof source.id === "string" && source.id.length > 0 ? source.id : sourceId,
    repository,
    webhookUrl,
    stored: normalizeStoredHookId(storedRaw),
  };
}

async function ownedSubscriptionForSource(deps: SessionTools, subscriptionId: string, sourceId: string) {
  let subscription: Awaited<ReturnType<SessionTools["ownedSubscription"]>>;
  try {
    subscription = await deps.ownedSubscription(subscriptionId);
  } catch (error) {
    if (isChordError(error) && error.code === "invalid") throw error;
    if (error instanceof EventCenterError) throw new Error(`event-center: subscription lookup failed (HTTP ${error.status})`);
    throw new Error("event-center: subscription lookup failed");
  }
  if (!isRecord(subscription) || subscription.source_id !== sourceId) {
    throw invalid("args", "subscription does not belong to this source");
  }
  return subscription;
}

function githubFailureReason(error: unknown): string {
  if (error instanceof GitHubApiError) return `github_${error.operation}_http_${error.status}`;
  if (error instanceof EventCenterError) return `event_center_http_${error.status}`;
  if (error instanceof Error && SAFE_GITHUB_MESSAGES.has(error.message)) return error.message;
  return "github_request_failed";
}

// Conservative inference from a stored subscription filter onto GitHub hook categories. github.<event> patterns
// (including github.<event>.*) map to that event's hook category (issue -> issues); global wildcards, legacy-scope
// wildcards and non-github patterns stay indeterminate instead of demanding or skipping categories silently.
function inferHookCategories(filter: unknown, scopeMode: unknown): { categories: string[]; indeterminate: string[] } {
  const categories: string[] = [];
  const indeterminate: string[] = [];
  const addCategory = (category: string) => {
    if (!categories.includes(category)) categories.push(category);
  };
  const addIndeterminate = (token: string) => {
    if (!indeterminate.includes(token)) indeterminate.push(token);
  };
  const legacy = scopeMode === "legacy_v1" || scopeMode === "legacy_v2";
  const classify = (raw: unknown) => {
    if (typeof raw !== "string" || raw.length === 0) {
      addIndeterminate(typeof raw === "string" ? raw : String(raw));
      return;
    }
    const token = raw;
    if (token === "*") {
      addIndeterminate("*");
      return;
    }
    if (legacy && token.includes("*")) {
      addIndeterminate(token);
      return;
    }
    const parts = token.split(".");
    if (parts[0] !== "github" || parts.length < 2 || parts.length > 3 || !parts[1]) {
      addIndeterminate(token);
      return;
    }
    const event = parts[1]!;
    if (event === "*" || !/^[a-z][a-z0-9_]*$/.test(event)) {
      addIndeterminate(token);
      return;
    }
    if (parts.length === 3) {
      const action = parts[2]!;
      if (!action || (action !== "*" && !/^[a-z0-9_]+$/.test(action))) {
        addIndeterminate(token);
        return;
      }
    }
    const category = event === "issue" ? "issues" : event;
    addCategory(category);
  };

  if (!isRecord(filter)) {
    addIndeterminate("*");
    return { categories, indeterminate };
  }
  const hasRules = Object.prototype.hasOwnProperty.call(filter, "rules") && filter.rules !== undefined;
  if (hasRules) {
    if (!Array.isArray(filter.rules) || filter.rules.length === 0) {
      addIndeterminate("*");
    } else {
      for (const rule of filter.rules) {
        if (!isRecord(rule) || typeof rule.type !== "string") addIndeterminate("*");
        else classify(rule.type);
      }
    }
    return { categories, indeterminate };
  }
  const types = filter.types;
  if (types === undefined || types === null || !Array.isArray(types) || types.length === 0) {
    addIndeterminate("*");
  } else {
    for (const type of types) classify(type);
  }
  return { categories, indeterminate };
}

type Diagnosis = {
  hookFound: boolean;
  hook?: GitHubHookInfo;
  matchedBy?: MatchedBy;
  storedIdMatches: boolean;
  urlMatches: boolean;
  active: boolean;
  registered: string[];
  missing: string[];
  reasons: string[];
  ok: boolean;
};

function diagnose(webhook: WebhookSource, hooks: GitHubHookInfo[], requested: string[], indeterminate: string[]): Diagnosis {
  const reasons: string[] = [];
  const addReason = (code: string) => {
    if (!reasons.includes(code)) reasons.push(code);
  };
  if (!webhook.webhookUrl) addReason("webhook_url_missing");
  if (webhook.stored.problem === "missing") addReason("github_hook_id_missing");
  else if (webhook.stored.problem === "invalid") addReason("github_hook_id_invalid");

  const idHooks = webhook.stored.canonical ? hooks.filter((candidate) => String(candidate.id) === webhook.stored.canonical) : [];
  const urlHooks = webhook.webhookUrl ? hooks.filter((candidate) => candidate.url === webhook.webhookUrl) : [];
  let hook: GitHubHookInfo | undefined;
  let matchedBy: MatchedBy | undefined;
  if (idHooks.length > 1) {
    addReason("github_hook_ambiguous");
  } else if (idHooks.length === 1) {
    hook = idHooks[0];
    matchedBy = "stored_id";
  } else if (urlHooks.length > 1) {
    addReason("github_hook_ambiguous");
  } else if (urlHooks.length === 1) {
    hook = urlHooks[0];
    matchedBy = "url";
    if (webhook.stored.canonical) addReason("github_hook_id_mismatch");
  } else if (webhook.webhookUrl || webhook.stored.canonical) {
    addReason("github_hook_missing");
  }
  if (hook && urlHooks.length > 1) addReason("github_hook_ambiguous");

  const urlMatches = !!hook && webhook.webhookUrl.length > 0 && hook.url === webhook.webhookUrl;
  if (hook && webhook.webhookUrl.length > 0 && !urlMatches) addReason("github_hook_url_mismatch");
  const active = hook?.active === true;
  if (hook && !active) addReason("github_hook_inactive");
  const eventsKnown = !!hook && Array.isArray(hook.events) && hook.events.every((name) => typeof name === "string");
  const registered = eventsKnown ? [...new Set(hook!.events as string[])] : [];
  // GitHub reports events ["*"] when a hook subscribes to every event; treat that as covering every requested
  // category. A hook whose events list is missing is unknown: never assume it lacks categories and never write blindly.
  const wildcard = registered.includes("*");
  const missing = !hook ? requested.slice() : !eventsKnown ? [] : wildcard ? [] : requested.filter((name) => !registered.includes(name));
  if (hook && !eventsKnown) addReason("github_hook_events_unknown");
  else if (hook && !wildcard && missing.length > 0) addReason("github_hook_events_mismatch");
  if (indeterminate.length > 0) addReason("github_hook_categories_indeterminate");
  const storedIdMatches = !!hook && !!webhook.stored.canonical && String(hook.id) === webhook.stored.canonical;
  return {
    hookFound: !!hook,
    ...(hook ? { hook, matchedBy } : {}),
    storedIdMatches,
    urlMatches,
    active,
    registered,
    missing,
    reasons,
    ok: reasons.length === 0,
  };
}

function pendingRepair(webhook: WebhookSource, reasons: string[], subscriptionId?: string) {
  return {
    repository: webhook.repository,
    sourceId: webhook.id,
    reason: reasons.join(","),
    webhookUrl: webhook.webhookUrl,
    ...(subscriptionId ? { subscriptionId } : {}),
  };
}

function safeAddError(error: unknown): Error {
  if (error instanceof GitHubApiError) return error;
  if (error instanceof Error && SAFE_GITHUB_MESSAGES.has(error.message)) return error;
  return new Error("github_add_events_failed");
}

export async function checkGithubHook(args: CheckGithubHookArgs, deps: SessionTools): Promise<CheckGithubHookResult> {
  if (!isRecord(args)) throw invalid("args", "check_github_hook arguments must be an object");
  const sourceId = requireId(args.source_id, "source_id");
  const rawSubscriptionId = args.subscription_id;
  if (rawSubscriptionId !== undefined && rawSubscriptionId !== null && typeof rawSubscriptionId !== "string") {
    throw invalid("args", "subscription_id must be a string or omitted");
  }
  if (rawSubscriptionId === null) throw invalid("args", "subscription_id must be omitted, not null");
  const subscriptionId = rawSubscriptionId === undefined ? undefined : requireId(rawSubscriptionId, "subscription_id");
  const rawEvents = args.events;
  if (rawEvents === null) throw invalid("args", "events must be omitted, not null");
  const explicitEvents = rawEvents === undefined ? undefined : normalizeRequestedEvents(rawEvents, "events");

  const webhook = await loadWebhookSource(deps, sourceId);
  const subscription = subscriptionId ? await ownedSubscriptionForSource(deps, subscriptionId, webhook.id) : undefined;

  let requested: string[] = explicitEvents ?? [];
  let indeterminate: string[] = [];
  if (explicitEvents === undefined && subscription) {
    const inferred = inferHookCategories(subscription.filter, subscription.scope_mode);
    requested = inferred.categories;
    indeterminate = inferred.indeterminate;
  }

  const registrar = githubRegistrar({ github: deps.github?.github, githubUrl: deps.github?.githubUrl });
  let hooks: GitHubHookInfo[];
  try {
    hooks = await registrar.list(webhook.repository);
  } catch (error) {
    const reasons = [githubFailureReason(error)];
    return {
      source_id: webhook.id,
      ...(subscriptionId ? { subscription_id: subscriptionId } : {}),
      repository: webhook.repository,
      webhook_url: webhook.webhookUrl,
      stored_hook_id: webhook.stored.id ?? null,
      hook_found: false,
      stored_id_matches: false,
      url_matches: false,
      active: false,
      registered: [],
      requested,
      missing: [],
      indeterminate,
      ok: false,
      reasons,
      pending_repair: pendingRepair(webhook, reasons, subscriptionId),
    };
  }

  const diagnosis = diagnose(webhook, hooks, requested, indeterminate);
  return {
    source_id: webhook.id,
    ...(subscriptionId ? { subscription_id: subscriptionId } : {}),
    repository: webhook.repository,
    webhook_url: webhook.webhookUrl,
    stored_hook_id: webhook.stored.id ?? null,
    hook_found: diagnosis.hookFound,
    ...(diagnosis.hook ? { hook_id: diagnosis.hook.id, matched_by: diagnosis.matchedBy } : {}),
    stored_id_matches: diagnosis.storedIdMatches,
    url_matches: diagnosis.urlMatches,
    active: diagnosis.active,
    registered: diagnosis.registered,
    requested,
    missing: diagnosis.missing,
    indeterminate,
    ok: diagnosis.ok,
    reasons: diagnosis.reasons,
    ...(diagnosis.ok ? {} : { pending_repair: pendingRepair(webhook, diagnosis.reasons, subscriptionId) }),
  } as CheckGithubHookResult;
}

export async function addGithubHookEvents(args: AddGithubHookEventsArgs, deps: SessionTools): Promise<AddGithubHookEventsResult> {
  // Defense in depth: the server broker checks the same deployment opt-in before provisioning this handler's context.
  if (process.env.EVENT_CENTER_ALLOW_HOOK_EVENT_ADDITIONS !== "1") {
    throw forbidden("event-center: adding GitHub hook events is disabled on this server");
  }
  if (!isRecord(args)) throw invalid("args", "add_github_hook_events arguments must be an object");
  if (args.confirm !== true) {
    throw invalid("args", "add_github_hook_events requires confirm: true given only after explicit user authorization");
  }
  const sourceId = requireId(args.source_id, "source_id");
  const requested = normalizeRequestedEvents(args.events, "events");

  const webhook = await loadWebhookSource(deps, sourceId);
  if (!webhook.webhookUrl) throw new Error("webhook_url_missing");
  if (webhook.stored.problem === "missing") throw new Error("github_hook_id_missing");
  if (webhook.stored.problem === "invalid") throw new Error("github_hook_id_invalid");

  const registrar = githubRegistrar({ github: deps.github?.github, githubUrl: deps.github?.githubUrl });
  let hooks: GitHubHookInfo[];
  try {
    hooks = await registrar.list(webhook.repository);
  } catch (error) {
    throw new Error(githubFailureReason(error));
  }
  const diagnosis = diagnose(webhook, hooks, requested, []);
  const blocking = diagnosis.reasons.filter((reason) => reason !== "github_hook_events_mismatch");
  if (blocking.length > 0) throw new Error(blocking.join(","));
  if (!diagnosis.hook || diagnosis.matchedBy !== "stored_id") throw new Error("github_hook_id_mismatch");
  if (diagnosis.missing.length === 0) {
    return {
      source_id: webhook.id,
      repository: webhook.repository,
      webhook_url: webhook.webhookUrl,
      hook_id: diagnosis.hook.id,
      changed: false,
      requested,
      added: [],
      registered: diagnosis.registered,
    } as AddGithubHookEventsResult;
  }

  const added = diagnosis.missing.slice();
  const hookId = diagnosis.hook.id;
  try {
    await registrar.addEvents({ repository: webhook.repository, hookId, events: added });
  } catch (error) {
    throw safeAddError(error);
  }

  let after: GitHubHookInfo[];
  try {
    after = await registrar.list(webhook.repository);
  } catch (error) {
    throw new Error(githubFailureReason(error));
  }
  const verified = diagnose(webhook, after, requested, []);
  if (
    !verified.ok ||
    !verified.hook ||
    verified.matchedBy !== "stored_id" ||
    String(verified.hook.id) !== String(hookId) ||
    verified.missing.length > 0 ||
    !verified.active ||
    !verified.urlMatches ||
    !verified.storedIdMatches
  ) {
    throw new Error("github_hook_verification_failed");
  }
  return {
    source_id: webhook.id,
    repository: webhook.repository,
    webhook_url: webhook.webhookUrl,
    hook_id: verified.hook.id,
    changed: true,
    requested,
    added,
    registered: verified.registered,
  } as AddGithubHookEventsResult;
}
