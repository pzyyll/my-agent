// Authorized aggregation and actions for the session Routines remote. The caller is admitted through the session's
// agent thing; reads use a non-provisioning consumer lookup, and writes check editor ticks and ownership per call.
import {
  type Admission,
  type Admit,
  type Ctx,
  type FacetHost,
  type PiRoamPrincipal,
  type SessionId,
  allow,
  constant,
  deny,
  forbidden,
  invalid,
  until,
} from "@earendil-works/pi-roam/v1";
import { callerKey, SessionAccess } from "@earendil-works/pi-roam/v1/server";
import {
  EventCenterClient,
  EventCenterError,
  type Consumer,
  type Delivery,
  type DeliveryList,
  type Event as EventRecord,
  type GitHubHookInfo,
  type SourceWithWebhook,
  type Subscription,
} from "@event-center/sdk";
import { githubRegistrar } from "./github.server.ts";
import { EventCenterRoutines, type Routine, type RoutineCondition, type RoutineDirectory, type RoutineCheck, type RoutineDelivery, type RoutineDetail, type RoutineRule, type RoutineSnapshot } from "./routines.ts";
import type { SettingsService } from "./settings.server.ts";

const ALLOW: Admission<Record<string, never>> = allow({});
const DENY: Admission<never> = deny("event-center: no access to this session");
const PAGE_LIMIT = 50;
const DETAIL_DELIVERY_LIMIT = 20;
const MAX_CONCURRENCY = 4;
/** Error codes the Pi adapter and provider contracts use; any other stored text is never shown. */
const SAFE_ERROR_CODES = new Set(["inbox_write_failed", "retry_later", "session_refused"]);
const REPOSITORY_OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const REPOSITORY_NAME = /^[A-Za-z0-9._-]{1,100}$/;
/** Bounds of the stored filter contract; malformed or oversized upstream filter data is dropped, never shown. */
const MAX_RULES = 64;
const MAX_TYPE_LENGTH = 256;
const MAX_CONDITIONS = 16;
const MAX_CONDITION_VALUES = 32;
const MAX_CONDITION_STRING_LENGTH = 256;
const CONDITION_FIELD = /^[A-Za-z0-9_]{1,64}$/;

type Identity = { baseUrl: string; apiKey: string; consumerId: string };
type Summary = { lastReceivedAt?: string; lastDeliveredAt?: string; failed: boolean };

/** Readers (Viewer and above: the session's agent thing gives Read) may open the remote; writes recheck Editor. */
const admitReader: Admit<typeof EventCenterRoutines, PiRoamPrincipal> = ({ session }, principal, self) => {
  switch (principal.kind) {
    case "server":
      return constant(ALLOW);
    case "worker":
      return constant(DENY);
    case "person": {
      const { answer } = self.get(SessionAccess, { session: session as SessionId, callerKey: callerKey(principal) });
      return self.derive([answer], ([given]) => (given !== null && given.ticks.includes("read") ? ALLOW : DENY));
    }
  }
};

async function hasSessionTick(ctx: Ctx<PiRoamPrincipal>, session: string, principal: PiRoamPrincipal, tick: "read" | "configure"): Promise<boolean> {
  if (principal.kind === "server") return true;
  if (principal.kind !== "person") return false;
  const access = await ctx.get(SessionAccess, { session: session as SessionId, callerKey: callerKey(principal) });
  try {
    const answer = await until(access.answer, (now) => now !== undefined, ctx);
    return answer?.ticks.includes(tick) === true;
  } finally {
    access.release();
  }
}

async function editor(ctx: Ctx<PiRoamPrincipal>, session: string, principal: PiRoamPrincipal): Promise<boolean> {
  return hasSessionTick(ctx, session, principal, "configure");
}

async function requireEditor(ctx: Ctx<PiRoamPrincipal>, session: string, principal: PiRoamPrincipal): Promise<void> {
  if (!(await editor(ctx, session, principal))) throw forbidden("event-center: changing routines needs editor access to this session");
}

function qs(params: Record<string, string | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== "") search.set(key, value);
  const text = search.toString();
  return text ? `?${text}` : "";
}

function safeApiError(error: unknown): Error {
  return error instanceof EventCenterError
    ? new Error(`Event Center request failed (HTTP ${error.status})`)
    : new Error("Event Center request failed");
}

async function api<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw safeApiError(error);
  }
}

async function pages<T>(fetchPage: (cursor: string | undefined) => Promise<{ items?: T[]; next_cursor?: string | null }>): Promise<T[]> {
  const out: T[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let index = 0; index < 200; index++) {
    const page = await fetchPage(cursor);
    out.push(...(page.items ?? []));
    const next = page.next_cursor ?? undefined;
    if (!next) return out;
    if (seen.has(next)) throw new Error("pagination loop");
    seen.add(next);
    cursor = next;
  }
  throw new Error("pagination limit");
}

async function mapLimited<T, R>(items: readonly T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = cursor++;
      if (index >= items.length) return;
      results[index] = await run(items[index]!);
    }
  });
  await Promise.all(workers);
  return results;
}

async function fetchSource(client: EventCenterClient, sourceId: string): Promise<SourceWithWebhook | undefined> {
  try {
    return await client.getSource(sourceId);
  } catch (error) {
    if (error instanceof EventCenterError && error.status === 404) return undefined;
    throw safeApiError(error);
  }
}

async function loadSources(client: EventCenterClient, subscriptions: readonly Subscription[]): Promise<Map<string, SourceWithWebhook>> {
  const sourceIds = [...new Set(subscriptions.map((subscription) => subscription.source_id))];
  const entries = await mapLimited(sourceIds, MAX_CONCURRENCY, async (sourceId) => [sourceId, await fetchSource(client, sourceId)] as const);
  const sources = new Map<string, SourceWithWebhook>();
  for (const [sourceId, entry] of entries) if (entry) sources.set(sourceId, entry);
  return sources;
}

async function consumerStatusOf(client: EventCenterClient, consumerId: string, signal: AbortSignal | undefined): Promise<string> {
  try {
    const consumer = await client.get<Consumer>(`/api/v1/consumers/${encodeURIComponent(consumerId)}`, { signal });
    return typeof consumer?.status === "string" ? consumer.status : "unknown";
  } catch {
    return "unknown";
  }
}

async function eventOf(client: EventCenterClient, eventId: string, signal: AbortSignal | undefined): Promise<EventRecord | undefined> {
  try {
    return await client.get<EventRecord>(`/api/v1/events/${encodeURIComponent(eventId)}`, { signal });
  } catch {
    return undefined;
  }
}

function safeRepository(raw: string | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const value = raw.trim();
  const parts = value.split("/");
  if (parts.length !== 2) return undefined;
  const [owner, repo] = parts as [string, string];
  if (!REPOSITORY_OWNER.test(owner) || !REPOSITORY_NAME.test(repo)) return undefined;
  if (repo === "." || repo === "..") return undefined;
  return value;
}

function repositoryOf(entry: SourceWithWebhook | undefined): string {
  if (!entry || entry.source.provider !== "github") return "";
  return safeRepository(entry.source.external_id) ?? safeRepository(entry.watcher?.config.repository) ?? "";
}

function kindOf(entry: SourceWithWebhook | undefined): Routine["kind"] {
  if (entry?.source.kind === "watcher") return "watcher";
  if (entry?.source.provider === "github") return "github";
  return "webhook";
}

function safeErrorCode(value: unknown): string | undefined {
  return typeof value === "string" && SAFE_ERROR_CODES.has(value) ? value : undefined;
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function safeCondition(raw: unknown): RoutineCondition | undefined {
  const record = recordOf(raw);
  if (!record || record.operator !== "in") return undefined;
  const field = record.field;
  if (typeof field !== "string" || !CONDITION_FIELD.test(field) || !Array.isArray(record.values)) return undefined;
  const values: RoutineCondition["values"] = [];
  for (const value of record.values) {
    if (values.length >= MAX_CONDITION_VALUES) break;
    if (typeof value === "string") {
      const length = [...value].length;
      if (length >= 1 && length <= MAX_CONDITION_STRING_LENGTH) values.push(value);
    } else if (typeof value === "boolean" || (typeof value === "number" && Number.isSafeInteger(value))) {
      values.push(value);
    }
  }
  if (values.length === 0) return undefined;
  return { field, operator: "in", values };
}

function safeConditions(raw: unknown): RoutineCondition[] {
  if (!Array.isArray(raw)) return [];
  const conditions: RoutineCondition[] = [];
  for (const item of raw) {
    if (conditions.length >= MAX_CONDITIONS) break;
    const condition = safeCondition(item);
    if (condition) conditions.push(condition);
  }
  return conditions;
}

function safeRules(raw: unknown): RoutineRule[] {
  if (!Array.isArray(raw)) return [];
  const rules: RoutineRule[] = [];
  for (const item of raw) {
    if (rules.length >= MAX_RULES) break;
    const record = recordOf(item);
    const type = record && typeof record.type === "string" && record.type.length >= 1 && [...record.type].length <= MAX_TYPE_LENGTH ? record.type : "";
    // Each entry keeps its slot, so malformed or retired multi-type rules stay visible as invalid instead of widening.
    rules.push({ type, conditions: safeConditions(record?.conditions) });
  }
  return rules;
}

function ownedDeliveries(page: DeliveryList | undefined, subscriptionId: string, consumerId: string): Delivery[] {
  const items = Array.isArray(page?.items) ? page.items : [];
  return items.filter((delivery) => delivery.subscription_id === subscriptionId && delivery.consumer_id === consumerId);
}

async function recentDeliveries(
  client: EventCenterClient,
  subscriptionId: string,
  consumerId: string,
  limit: number,
  signal: AbortSignal | undefined,
): Promise<Delivery[]> {
  const page = await api(() => client.get<DeliveryList>(`/api/v1/deliveries${qs({ subscription_id: subscriptionId, limit: String(limit) })}`, { signal }));
  return ownedDeliveries(page, subscriptionId, consumerId);
}

async function hasDeadLetter(client: EventCenterClient, subscriptionId: string, consumerId: string, signal: AbortSignal | undefined): Promise<boolean> {
  const page = await api(() => client.get<DeliveryList>(`/api/v1/deliveries${qs({ subscription_id: subscriptionId, status: "dead_letter", limit: "5" })}`, { signal }));
  return ownedDeliveries(page, subscriptionId, consumerId).some((delivery) => delivery.status === "dead_letter");
}

async function loadEvents(
  client: EventCenterClient,
  deliveries: readonly Delivery[],
  signal: AbortSignal | undefined,
): Promise<Map<string, EventRecord | undefined>> {
  const eventIds = [...new Set(deliveries.map((delivery) => delivery.event_id).filter((id): id is string => typeof id === "string" && id !== ""))];
  const entries = await mapLimited(eventIds, MAX_CONCURRENCY, async (eventId) => [eventId, await eventOf(client, eventId, signal)] as const);
  return new Map(entries);
}

async function deliverySummary(
  client: EventCenterClient,
  subscriptionId: string,
  consumerId: string,
  signal: AbortSignal | undefined,
  cached?: { recent: Delivery[]; events: Map<string, EventRecord | undefined> },
): Promise<Summary> {
  const items = cached?.recent ?? await recentDeliveries(client, subscriptionId, consumerId, PAGE_LIMIT, signal);
  const failed = await hasDeadLetter(client, subscriptionId, consumerId, signal);
  let lastDeliveredAt: string | undefined;
  for (const delivery of items) {
    const acked = delivery.acked_at;
    if (typeof acked === "string" && acked !== "") {
      const at = Date.parse(acked);
      if (Number.isFinite(at) && (!lastDeliveredAt || at > Date.parse(lastDeliveredAt))) lastDeliveredAt = acked;
    }
  }
  let lastReceivedAt: string | undefined;
  const newest = items[0]; // Event Center orders deliveries by creation time, newest first.
  if (newest && typeof newest.event_id === "string" && newest.event_id !== "") {
    const event = cached?.events.has(newest.event_id) ? cached.events.get(newest.event_id) : await eventOf(client, newest.event_id, signal);
    if (typeof event?.received_at === "string" && event.received_at !== "") lastReceivedAt = event.received_at;
  }
  return {
    ...(lastReceivedAt ? { lastReceivedAt } : {}),
    ...(lastDeliveredAt ? { lastDeliveredAt } : {}),
    failed,
  };
}

function routineOf(
  subscription: Subscription,
  entry: SourceWithWebhook | undefined,
  identity: Identity,
  consumerStatus: string,
  summary: Summary,
): Routine {
  const source = entry?.source;
  const watcher = entry?.watcher;
  const rawInterval = watcher?.interval_seconds ?? watcher?.config.interval_seconds;
  const intervalSeconds = typeof rawInterval === "number" && Number.isInteger(rawInterval) ? rawInterval : undefined;
  const kind = kindOf(entry);
  const filter = subscription.filter as {
    types?: string[];
    exclude_actors?: string[];
    conditions?: unknown;
    rules?: unknown;
  };
  const rules = safeRules(filter.rules);
  // A stored rules filter that is empty or malformed fails closed on the server; show an invalid rule row rather than all events.
  if (Object.prototype.hasOwnProperty.call(filter, "rules") && filter.rules !== undefined && rules.length === 0) {
    rules.push({ type: "", conditions: [] });
  }
  return {
    subscriptionId: subscription.id,
    sourceId: subscription.source_id,
    consumerId: identity.consumerId,
    name: source?.name ?? "",
    repository: repositoryOf(entry),
    kind,
    enabled: subscription.enabled,
    sourceStatus: source?.status ?? "unknown",
    consumerStatus,
    types: [...(filter.types ?? [])],
    conditions: safeConditions(filter.conditions),
    rules,
    excludeActors: [...(filter.exclude_actors ?? [])],
    scopeMode: subscription.scope_mode,
    ...(kind === "watcher" && intervalSeconds !== undefined ? { intervalSeconds } : {}),
    ...(summary.lastReceivedAt ? { lastReceivedAt: summary.lastReceivedAt } : {}),
    ...(summary.lastDeliveredAt ? { lastDeliveredAt: summary.lastDeliveredAt } : {}),
    failed: summary.failed,
  };
}

type Owned = { identity: Identity; client: EventCenterClient; subscription: Subscription };

async function ownedSubscription(
  ctx: Ctx<PiRoamPrincipal>,
  session: string,
  settings: SettingsService,
  subscriptionId: string,
): Promise<Owned> {
  const lookup = await settings.lookupSessionConsumer(ctx, session);
  if (!lookup.configured || !lookup.consumer) throw invalid("args", "event-center: subscription not found");
  const identity = lookup.consumer;
  const client = new EventCenterClient({ baseUrl: identity.baseUrl, apiKey: identity.apiKey });
  let subscription: Subscription | undefined;
  try {
    subscription = await client.get<Subscription>(`/api/v1/subscriptions/${encodeURIComponent(subscriptionId)}`, { signal: ctx.abortSignal });
  } catch (error) {
    if (error instanceof EventCenterError && error.status === 404) subscription = undefined;
    else throw safeApiError(error);
  }
  if (!subscription || subscription.id !== subscriptionId || subscription.consumer_id !== identity.consumerId) {
    throw invalid("args", "event-center: subscription not found");
  }
  return { identity, client, subscription };
}

async function list(
  ctx: Ctx<PiRoamPrincipal>,
  session: string,
  principal: PiRoamPrincipal,
  settings: SettingsService,
): Promise<RoutineSnapshot> {
  const canEdit = await editor(ctx, session, principal);
  const lookup = await settings.lookupSessionConsumer(ctx, session);
  if (!lookup.configured) return { configured: false, canEdit, stream: "unknown", items: [] };
  if (!lookup.consumer) return { configured: true, canEdit, stream: "unknown", items: [] };
  const identity = lookup.consumer;
  const stream = settings.consumerState(session, identity.baseUrl, identity.consumerId);
  const client = new EventCenterClient({ baseUrl: identity.baseUrl, apiKey: identity.apiKey });
  const signal = ctx.abortSignal;
  const subscriptions = (await api(() => pages<Subscription>((cursor) => client.listSubscriptions(qs({ consumer_id: identity.consumerId, limit: String(PAGE_LIMIT), cursor })))))
    .filter((subscription) => subscription && typeof subscription.id === "string" && subscription.consumer_id === identity.consumerId);
  if (!subscriptions.length) return { configured: true, canEdit, stream, items: [] };
  const sources = await loadSources(client, subscriptions);
  const consumerStatus = await consumerStatusOf(client, identity.consumerId, signal);
  const items = await mapLimited(subscriptions, MAX_CONCURRENCY, async (subscription) => {
    const summary = await deliverySummary(client, subscription.id, identity.consumerId, signal);
    return routineOf(subscription, sources.get(subscription.source_id), identity, consumerStatus, summary);
  });
  return { configured: true, canEdit, stream, items };
}

async function directory(ctx: Ctx<PiRoamPrincipal>, principal: PiRoamPrincipal, settings: SettingsService): Promise<RoutineDirectory> {
  const listing = await settings.listSessionConsumers(ctx);
  if (!listing.configured) return { configured: false, items: [] };
  const readable = await mapLimited(listing.items, MAX_CONCURRENCY, async ({ session, consumerId }) => {
    return (await hasSessionTick(ctx, session, principal, "read")) ? { session: session as SessionId, consumerId } : undefined;
  });
  const allowed = readable.filter((row): row is { session: SessionId; consumerId: string } => row !== undefined);
  if (!allowed.length) return { configured: true, items: [] };
  const client = new EventCenterClient({ baseUrl: listing.baseUrl, apiKey: listing.apiKey });
  const counted = await mapLimited(allowed, MAX_CONCURRENCY, async ({ session, consumerId }) => {
    const subscriptions = (await api(() => pages<Subscription>((cursor) => client.listSubscriptions(qs({ consumer_id: consumerId, limit: String(PAGE_LIMIT), cursor })))))
      .filter((subscription) => subscription && typeof subscription.id === "string" && subscription.consumer_id === consumerId);
    if (!subscriptions.length) return undefined;
    const enabled = subscriptions.filter((subscription) => subscription.enabled === true).length;
    return { session, total: subscriptions.length, enabled, paused: subscriptions.length - enabled };
  });
  const nonempty = counted.filter((row): row is NonNullable<typeof row> => row !== undefined);
  const visible = await mapLimited(nonempty, MAX_CONCURRENCY, async (row) =>
    (await hasSessionTick(ctx, row.session, principal, "read")) ? row : undefined,
  );
  return {
    configured: true,
    items: visible.filter((row): row is NonNullable<typeof row> => row !== undefined).sort((a, b) => a.session.localeCompare(b.session)),
  };
}

async function detail(
  ctx: Ctx<PiRoamPrincipal>,
  session: string,
  settings: SettingsService,
  subscriptionId: string,
): Promise<RoutineDetail> {
  const owned = await ownedSubscription(ctx, session, settings, subscriptionId);
  const { identity, client, subscription } = owned;
  const signal = ctx.abortSignal;
  const [source, recent, consumerStatus] = await Promise.all([
    fetchSource(client, subscription.source_id),
    recentDeliveries(client, subscription.id, identity.consumerId, PAGE_LIMIT, signal),
    consumerStatusOf(client, identity.consumerId, signal),
  ]);
  const visible = recent.slice(0, DETAIL_DELIVERY_LIMIT);
  const events = await loadEvents(client, visible, signal);
  const summary = await deliverySummary(client, subscription.id, identity.consumerId, signal, { recent, events });
  const routine = routineOf(subscription, source, identity, consumerStatus, summary);
  const deliveries: RoutineDelivery[] = visible.map((delivery) => {
    const event = events.get(delivery.event_id);
    const error = safeErrorCode(delivery.last_error);
    return {
      id: delivery.id,
      type: event?.type ?? "",
      status: delivery.status,
      ...(event?.received_at ? { receivedAt: event.received_at } : {}),
      // ACK is when the session accepted the input; it is not evidence that the agent finished processing it.
      ...(delivery.acked_at ? { deliveredAt: delivery.acked_at } : {}),
      attempts: delivery.attempt_count,
      maxAttempts: delivery.max_attempts,
      ...(error ? { error } : {}),
    };
  });
  return { routine, deliveries };
}

async function check(
  ctx: Ctx<PiRoamPrincipal>,
  session: string,
  settings: SettingsService,
  subscriptionId: string,
): Promise<RoutineCheck> {
  const owned = await ownedSubscription(ctx, session, settings, subscriptionId);
  const source = await fetchSource(owned.client, owned.subscription.source_id);
  if (!source || source.source.provider !== "github" || source.source.kind !== "webhook") return { status: "unknown", events: [] };
  const repository = repositoryOf(source);
  const webhookUrl = source.webhook?.url ?? "";
  if (!repository || !webhookUrl) return { status: "unknown", events: [] };
  const config = await settings.connection(ctx, ["github"]);
  const registrar = githubRegistrar({ github: config.github, githubUrl: config.githubUrl });
  let hooks: GitHubHookInfo[];
  try {
    hooks = await registrar.list(repository);
  } catch {
    return { status: "unknown", events: [] };
  }
  const hook = hooks.find((candidate) => candidate.url === webhookUrl);
  if (!hook) return { status: "missing", events: [] };
  const events = Array.isArray(hook.events) ? hook.events.filter((name): name is string => typeof name === "string") : [];
  if (hook.active === true) return { status: "verified", events };
  if (hook.active === false) return { status: "inactive", events };
  return { status: "unknown", events };
}

export function serveRoutines(host: FacetHost<PiRoamPrincipal>, settings: SettingsService) {
  host.serve(EventCenterRoutines, ({ session }, principal, _admitted, self) => ({
    stream: self.follow(async (observer, ctx) =>
      settings.followConsumer(session, (value) =>
        observer.advance({ kind: "value", value, ops: [["r", value]], retired: false }, ctx),
      ),
    ),
    list: (_args, ctx) => list(ctx, session, principal, settings),
    directory: (_args, ctx) => directory(ctx, principal, settings),
    detail: ({ subscriptionId }, ctx) => detail(ctx, session, settings, subscriptionId),
    check: ({ subscriptionId }, ctx) => check(ctx, session, settings, subscriptionId),
    setEnabled: async ({ subscriptionId, enabled }, ctx) => {
      await requireEditor(ctx, session, principal);
      const owned = await ownedSubscription(ctx, session, settings, subscriptionId);
      await api(() => owned.client.patch<Subscription>(`/api/v1/subscriptions/${encodeURIComponent(owned.subscription.id)}`, { enabled }, { signal: ctx.abortSignal }));
      return null;
    },
    remove: async ({ subscriptionId }, ctx) => {
      await requireEditor(ctx, session, principal);
      const owned = await ownedSubscription(ctx, session, settings, subscriptionId);
      await api(() => owned.client.delete<void>(`/api/v1/subscriptions/${encodeURIComponent(owned.subscription.id)}`, { signal: ctx.abortSignal }));
      return null;
    },
  }), { admit: admitReader });
}
