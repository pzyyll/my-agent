// Session subscription lifecycle, lookup and preview handlers. Ownership is checked through the session-tools
// dependency before any read result is returned or any write is sent; no credentials or raw event bodies are exposed.
import { checkValue, invalid } from "@earendil-works/pi-roam/v1";
import { sameSubscriptionConditions, sameSubscriptionRules } from "@event-center/sdk";
import type { PreviewSubscriptionRequest } from "@event-center/sdk";
import type { SessionTools } from "./session-tools.server.ts";
import { SubscriptionFilter, type Subscription } from "./tool-schemas.ts";

type FilterObject = Record<string, unknown>;
type ManageAction = "create" | "update" | "pause" | "resume";

const MANAGE_KEYS: Record<ManageAction, readonly string[]> = {
  create: ["action", "source_id", "title", "filter"],
  update: ["action", "subscription_id", "title", "filter"],
  pause: ["action", "subscription_id"],
  resume: ["action", "subscription_id"],
};
const UPDATE_FILTER_KEYS = new Set(["rules", "conditions", "exclude_actors"]);
const PREVIEW_KEYS = ["source_id", "subscription_id", "filter", "event_id"];
const MAX_TITLE_CODE_POINTS = 120;
const TITLE_CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

function isRecord(value: unknown): value is FilterObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function rejectUnknownKeys(value: FilterObject, allowed: readonly string[], what: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw invalid("args", `${what} does not accept ${key}`);
  }
}

function requireId(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) throw invalid("args", `${field} must be a non-empty string`);
  return value;
}

function validateTitle(value: unknown): string {
  if (typeof value !== "string") throw invalid("args", "title must be a string");
  const trimmed = value.trim();
  if (trimmed.length === 0) throw invalid("args", "title must not be empty");
  if (TITLE_CONTROL_CHARACTERS.test(trimmed)) throw invalid("args", "title must not contain control characters");
  let codePoints = 0;
  for (const _codePoint of trimmed) codePoints += 1;
  if (codePoints > MAX_TITLE_CODE_POINTS) throw invalid("args", "title must be at most 120 Unicode code points");
  return trimmed;
}

function validateFilter(value: unknown, what: string): FilterObject {
  if (!isRecord(value)) throw invalid("args", `${what} must be an object`);
  const issue = checkValue(SubscriptionFilter, value);
  if (issue !== undefined) throw invalid("args", `${what} is invalid: ${issue}`);
  return value;
}

function validateUpdateFilter(value: unknown): FilterObject {
  if (!isRecord(value)) throw invalid("args", "update filter must be an object");
  const keys = Object.keys(value);
  if (keys.length === 0) throw invalid("args", "update filter must contain rules, conditions or exclude_actors");
  for (const key of keys) {
    if (!UPDATE_FILTER_KEYS.has(key)) {
      throw invalid("args", key === "types" ? "update filter cannot patch types; use rules or conditions" : `update filter does not accept ${key}`);
    }
  }
  if (keys.includes("rules") && keys.includes("conditions")) throw invalid("args", "update filter cannot mix rules and conditions");
  validateFilter(value, "update filter");
  if (keys.includes("rules")) {
    const rules = value.rules;
    if (!Array.isArray(rules) || rules.length === 0) throw invalid("args", "update filter rules must contain 1-64 event rules");
  }
  return value;
}

function hasRulesFilter(filter: FilterObject): boolean {
  return Object.prototype.hasOwnProperty.call(filter, "rules") && filter.rules !== undefined;
}

function sameStringCollection(left: unknown, right: unknown): boolean {
  const canonical = (value: unknown): string | undefined => {
    if (value === undefined || value === null) return "[]";
    if (!Array.isArray(value)) return undefined;
    const set = new Set<string>();
    for (const item of value) {
      if (typeof item !== "string") return undefined;
      set.add(item);
    }
    return JSON.stringify([...set].sort());
  };
  const a = canonical(left);
  const b = canonical(right);
  return a !== undefined && a === b;
}

// Semantic equality for deciding whether an update needs a PATCH at all. Order and duplicates inside arrays do
// not change matching, and omitted conditions/exclude_actors equal explicit empty arrays.
function sameSubscriptionFilter(left: FilterObject, right: FilterObject): boolean {
  const leftRules = hasRulesFilter(left);
  const rightRules = hasRulesFilter(right);
  if (leftRules !== rightRules) return false;
  if (leftRules) {
    if ("types" in left || "types" in right || "conditions" in left || "conditions" in right) return false;
    if (!sameSubscriptionRules(left.rules, right.rules)) return false;
  } else {
    if (!sameStringCollection(left.types, right.types)) return false;
    if (!sameSubscriptionConditions(left.conditions, right.conditions)) return false;
  }
  return sameStringCollection(left.exclude_actors, right.exclude_actors);
}

function mergeUpdateFilter(existing: FilterObject, patch: FilterObject): FilterObject {
  const merged: FilterObject = { ...existing };
  const has = (key: string) => Object.prototype.hasOwnProperty.call(patch, key);
  if (has("rules")) {
    delete merged.types;
    delete merged.conditions;
    merged.rules = patch.rules;
  } else if (has("conditions")) {
    if (hasRulesFilter(existing)) {
      throw invalid("args", "subscription uses event rules; update its rules or exclude_actors instead of conditions");
    }
    if (Array.isArray(patch.conditions) && patch.conditions.length === 0) delete merged.conditions;
    else merged.conditions = patch.conditions;
  }
  if (has("exclude_actors")) {
    if (Array.isArray(patch.exclude_actors) && patch.exclude_actors.length === 0) delete merged.exclude_actors;
    else merged.exclude_actors = patch.exclude_actors;
  }
  return merged;
}

export async function manageSubscription(rawArgs: unknown, deps: SessionTools) {
  if (!isRecord(rawArgs)) throw invalid("args", "arguments must be an object");
  const action = rawArgs.action;
  if (action !== "create" && action !== "update" && action !== "pause" && action !== "resume") {
    throw invalid("args", "action must be create, update, pause or resume");
  }
  rejectUnknownKeys(rawArgs, MANAGE_KEYS[action], `manage_subscription ${action}`);

  if (action === "create") {
    const sourceId = requireId(rawArgs.source_id, "source_id");
    const title = validateTitle(rawArgs.title);
    const filter = rawArgs.filter === undefined ? undefined : validateFilter(rawArgs.filter, "create filter");
    const ensured = await deps.tools.events_ensure_subscription({
      consumer_id: deps.consumerId,
      source_id: sourceId,
      title,
      ...(filter === undefined ? {} : { filter }),
    });
    return {
      action: "create" as const,
      changed: ensured.changed === true,
      subscription: ensured.subscription,
      ...(ensured.pending_repair === undefined ? {} : { pending_repair: ensured.pending_repair }),
    };
  }

  if (action === "update") {
    const subscriptionId = requireId(rawArgs.subscription_id, "subscription_id");
    const hasTitle = rawArgs.title !== undefined;
    const hasFilter = rawArgs.filter !== undefined;
    if (!hasTitle && !hasFilter) throw invalid("args", "update requires at least one of title or filter");
    const title = hasTitle ? validateTitle(rawArgs.title) : undefined;
    const patch = hasFilter ? validateUpdateFilter(rawArgs.filter) : undefined;
    const current = await deps.ownedSubscription(subscriptionId);
    const changes: Record<string, unknown> = {};
    if (title !== undefined && title !== (typeof current.title === "string" ? current.title : undefined)) changes.title = title;
    if (patch !== undefined) {
      const existingFilter: FilterObject = validateFilter(current.filter, "stored filter");
      const merged = mergeUpdateFilter(existingFilter, patch);
      if (!sameSubscriptionFilter(existingFilter, merged)) changes.filter = merged;
    }
    if (Object.keys(changes).length === 0) {
      return { action: "update" as const, changed: false, subscription: current };
    }
    const updated = await deps.client.patchSubscription(subscriptionId, changes);
    return { action: "update" as const, changed: true, subscription: updated };
  }

  const subscriptionId = requireId(rawArgs.subscription_id, "subscription_id");
  const desiredEnabled = action === "resume";
  const current = await deps.ownedSubscription(subscriptionId);
  if (current.enabled === desiredEnabled) {
    return { action, changed: false, subscription: current };
  }
  const updated = await deps.client.patchSubscription(subscriptionId, { enabled: desiredEnabled });
  return { action, changed: true, subscription: updated };
}

export async function getSubscription(rawArgs: unknown, deps: SessionTools): Promise<Subscription> {
  if (!isRecord(rawArgs)) throw invalid("args", "arguments must be an object");
  rejectUnknownKeys(rawArgs, ["subscription_id"], "get_subscription");
  const subscriptionId = requireId(rawArgs.subscription_id, "subscription_id");
  return await deps.ownedSubscription(subscriptionId);
}

export async function previewSubscription(rawArgs: unknown, deps: SessionTools) {
  if (!isRecord(rawArgs)) throw invalid("args", "arguments must be an object");
  rejectUnknownKeys(rawArgs, PREVIEW_KEYS, "preview_subscription");
  const hasSource = rawArgs.source_id !== undefined;
  const hasSubscription = rawArgs.subscription_id !== undefined;
  if (hasSource === hasSubscription) throw invalid("args", "provide exactly one of source_id or subscription_id");

  let sourceId: string;
  let subscriptionId: string | undefined;
  let filter: FilterObject;
  let eventId: string | undefined;
  if (rawArgs.event_id !== undefined) eventId = requireId(rawArgs.event_id, "event_id");

  if (hasSubscription) {
    subscriptionId = requireId(rawArgs.subscription_id, "subscription_id");
    const owned = await deps.ownedSubscription(subscriptionId);
    sourceId = owned.source_id;
    filter = rawArgs.filter === undefined
      ? validateFilter(owned.filter, "stored filter")
      : validateFilter(rawArgs.filter, "preview filter");
  } else {
    sourceId = requireId(rawArgs.source_id, "source_id");
    if (rawArgs.filter === undefined) throw invalid("args", "filter is required with source_id");
    filter = validateFilter(rawArgs.filter, "preview filter");
  }

  const request: PreviewSubscriptionRequest = {
    source_id: sourceId,
    filter: filter as PreviewSubscriptionRequest["filter"],
    ...(subscriptionId === undefined ? {} : { subscription_id: subscriptionId }),
    ...(eventId === undefined ? {} : { event_id: eventId }),
  };
  return await deps.client.previewSubscription(request);
}
