// Authorized aggregation and actions for the session Routines remote. Every Event Center read and write goes through
// the session's own restricted Receiver client (never a management key or consumer_id parameter). Pairing and
// disconnecting are editor-only and delegate to the settings service, which owns the per-session Vault reference.
// Revoked or disabled connections stop receiving and are reported as revoked; nothing falls back to old management
// paths. GitHub hooks are never inspected here.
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
  EventCenterError,
  type ReceiverClient,
  type ReceiverDelivery,
  type ReceiverDeliveryList,
  type ReceiverEventSummary,
  type ReceiverSourceResponse,
  type Subscription,
} from "@event-center/sdk";
import {
  EventCenterRoutines,
  type Routine,
  type RoutineCondition,
  type RoutineConnection,
  type RoutineDirectory,
  type RoutineCheck,
  type RoutineDelivery,
  type RoutineDetail,
  type RoutineInstructions,
  type RoutineInstructionsSource,
  type RoutineInstructionsUpdate,
  type RoutineRule,
  type RoutineSnapshot,
} from "./routines.ts";
import type { ConnectionState, SettingsService } from "./settings.server.ts";

const ALLOW: Admission<Record<string, never>> = allow({});
const DENY: Admission<never> = deny("event-center: no access to this session");
const PAGE_LIMIT = 50;
const DETAIL_DELIVERY_LIMIT = 20;
const MAX_CONCURRENCY = 4;
const REPOSITORY_OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const REPOSITORY_NAME = /^[A-Za-z0-9._-]{1,100}$/;
/** Bounds of the stored filter contract; malformed or oversized upstream filter data is dropped, never shown. */
const MAX_RULES = 64;
const MAX_TYPE_LENGTH = 256;
const MAX_CONDITIONS = 16;
const MAX_CONDITION_VALUES = 32;
const MAX_CONDITION_STRING_LENGTH = 256;
const CONDITION_FIELD = /^[A-Za-z0-9_]{1,64}$/;
const MAX_INSTRUCTIONS_CODE_POINTS = 16000;
const INSTRUCTION_SOURCES: ReadonlySet<string> = new Set(["management", "receiver", "mcp", "legacy"]);

type ReceiverHandle = { client: ReceiverClient; consumerId: string; connectionId: string; baseUrl: string };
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

function isAuthError(error: unknown): boolean {
  return error instanceof EventCenterError && (error.status === 401 || error.status === 403);
}

function isInstructionsConflict(error: unknown): boolean {
  if (!(error instanceof EventCenterError) || error.status !== 409) return false;
  const problem = error.problem as Record<string, unknown>;
  const type = typeof problem.type === "string" ? problem.type : "";
  const code = typeof problem.code === "string" ? problem.code : "";
  return type === "instructions_conflict" || type.endsWith("#instructions_conflict") || code === "instructions_conflict";
}

function instructionCodePointLength(value: string): number {
  let count = 0;
  for (const _codePoint of value) count += 1;
  return count;
}

/** Legacy and older services omit instruction fields: default to empty text, revision 0, creation time and legacy source. */
function instructionsOf(subscription: Subscription): RoutineInstructions {
  const record = subscription as Subscription & {
    instructions?: unknown;
    instructions_revision?: unknown;
    instructions_updated_at?: unknown;
    instructions_updated_by?: unknown;
  };
  const text = typeof record.instructions === "string" ? record.instructions : "";
  const revision =
    typeof record.instructions_revision === "number" &&
    Number.isSafeInteger(record.instructions_revision) &&
    record.instructions_revision >= 0
      ? record.instructions_revision
      : 0;
  const updatedAt =
    typeof record.instructions_updated_at === "string" && record.instructions_updated_at.length > 0
      ? record.instructions_updated_at
      : typeof subscription.created_at === "string"
        ? subscription.created_at
        : "";
  const rawBy = record.instructions_updated_by;
  const updatedBy: RoutineInstructionsSource =
    typeof rawBy === "string" && INSTRUCTION_SOURCES.has(rawBy) ? (rawBy as RoutineInstructionsSource) : "legacy";
  return { text, revision, updatedAt, updatedBy };
}

/** Strict server-side validation; messages never include the instruction text. */
function validateInstructionsInput(
  instructions: unknown,
  expectedRevision: unknown,
): { instructions: string; expectedRevision: number } {
  if (typeof instructions !== "string") throw invalid("args", "event-center: instructions must be a string");
  if (instructions.includes("\u0000")) throw invalid("args", "event-center: instructions must not contain NUL");
  if (instructionCodePointLength(instructions) > MAX_INSTRUCTIONS_CODE_POINTS) {
    throw invalid("args", "event-center: instructions must be at most 16000 Unicode code points");
  }
  if (typeof expectedRevision !== "number" || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
    throw invalid("args", "event-center: expectedRevision must be a non-negative integer");
  }
  return { instructions, expectedRevision };
}

function safeApiError(error: unknown): Error {
  return error instanceof EventCenterError
    ? new Error(`Event Center request failed (HTTP ${error.status})`)
    : new Error("Event Center request failed");
}

async function markRevoked(ctx: Ctx<PiRoamPrincipal>, session: string, settings: SettingsService, receiver: ReceiverHandle): Promise<void> {
  try {
    await settings.markRevoked(ctx, session, receiver.connectionId);
  } catch {
    // The revoked snapshot is still reported; the next state read retries the persisted mark.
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

function toConnection(state: ConnectionState): RoutineConnection {
  const connection: RoutineConnection = { state: state.state };
  if (state.consumerId) connection.consumerId = state.consumerId;
  if (state.connectionId) connection.connectionId = state.connectionId;
  if (state.pairedAt) connection.pairedAt = state.pairedAt;
  if (state.name) connection.name = state.name;
  if (state.legacyConsumerId) connection.legacyConsumerId = state.legacyConsumerId;
  return connection;
}

function idleSnapshot(state: ConnectionState, canEdit: boolean): RoutineSnapshot {
  return {
    configured: false,
    canEdit,
    stream: "unknown",
    connection: toConnection(state),
    ...(state.state === "active" && state.consumerId ? { consumerId: state.consumerId } : {}),
    items: [],
  };
}

function ownedSubscriptionRecord(subscription: Subscription | undefined, consumerId: string): boolean {
  if (!subscription || typeof subscription.id !== "string") return false;
  return typeof subscription.consumer_id !== "string" || subscription.consumer_id === consumerId;
}

async function allSubscriptions(client: ReceiverClient, consumerId: string, signal: AbortSignal | undefined): Promise<Subscription[]> {
  const records = await pages<Subscription>((cursor) => client.listSubscriptions({ limit: PAGE_LIMIT, ...(cursor ? { cursor } : {}) }, signal));
  return records.filter((subscription) => ownedSubscriptionRecord(subscription, consumerId));
}

async function requireReceiver(ctx: Ctx<PiRoamPrincipal>, session: string, settings: SettingsService): Promise<ReceiverHandle> {
  let receiver: ReceiverHandle | undefined;
  try {
    receiver = await settings.receiverFor(ctx, session);
  } catch (error) {
    throw safeApiError(error);
  }
  if (!receiver) throw invalid("args", "event-center: subscription not found");
  return receiver;
}

async function fetchSource(client: ReceiverClient, sourceId: string, signal: AbortSignal | undefined): Promise<ReceiverSourceResponse | undefined> {
  try {
    return await client.getSource(sourceId, signal);
  } catch (error) {
    if (error instanceof EventCenterError && error.status === 404) return undefined;
    throw error;
  }
}

async function loadSources(client: ReceiverClient, subscriptions: readonly Subscription[], signal: AbortSignal | undefined): Promise<Map<string, ReceiverSourceResponse>> {
  const sourceIds = [...new Set(subscriptions.map((subscription) => subscription.source_id))];
  const entries = await mapLimited(sourceIds, MAX_CONCURRENCY, async (sourceId) => [sourceId, await fetchSource(client, sourceId, signal)] as const);
  const sources = new Map<string, ReceiverSourceResponse>();
  for (const [sourceId, entry] of entries) if (entry) sources.set(sourceId, entry);
  return sources;
}

async function eventOf(client: ReceiverClient, eventId: string, signal: AbortSignal | undefined): Promise<ReceiverEventSummary | undefined> {
  try {
    return await client.getEvent(eventId, signal);
  } catch (error) {
    if (error instanceof EventCenterError && error.status === 404) return undefined;
    throw error;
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

function repositoryOf(entry: ReceiverSourceResponse | undefined): string {
  const source = entry?.source;
  if (!source || source.provider !== "github") return "";
  return safeRepository(source.external_id) ?? "";
}

/** Subscription title with fallbacks for older services: source display name, then a fixed label. */
function titleOf(subscription: Subscription, entry: ReceiverSourceResponse | undefined): string {
  const raw = (subscription as Subscription & { title?: unknown }).title;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed !== "") return trimmed;
  }
  const sourceName = entry?.source?.name;
  if (typeof sourceName === "string" && sourceName.trim() !== "") return sourceName;
  return "Untitled";
}

function kindOf(entry: ReceiverSourceResponse | undefined): Routine["kind"] {
  if (entry?.source.kind === "watcher") return "watcher";
  if (entry?.source.provider === "github") return "github";
  return "webhook";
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

function ownedDeliveries(page: ReceiverDeliveryList | undefined, subscriptionId: string, consumerId: string): ReceiverDelivery[] {
  const items = Array.isArray(page?.items) ? page.items : [];
  return items.filter(
    (delivery) =>
      delivery.subscription_id === subscriptionId &&
      (typeof delivery.consumer_id !== "string" || delivery.consumer_id === consumerId),
  );
}

async function recentDeliveries(
  client: ReceiverClient,
  subscriptionId: string,
  consumerId: string,
  limit: number,
  signal: AbortSignal | undefined,
): Promise<ReceiverDelivery[]> {
  const page = await client.listDeliveries({ subscription_id: subscriptionId, limit }, signal);
  return ownedDeliveries(page, subscriptionId, consumerId);
}

async function hasDeadLetter(client: ReceiverClient, subscriptionId: string, consumerId: string, signal: AbortSignal | undefined): Promise<boolean> {
  const page = await client.listDeliveries({ subscription_id: subscriptionId, status: "dead_letter", limit: 5 }, signal);
  return ownedDeliveries(page, subscriptionId, consumerId).some((delivery) => delivery.status === "dead_letter");
}

async function loadEvents(
  client: ReceiverClient,
  deliveries: readonly ReceiverDelivery[],
  signal: AbortSignal | undefined,
): Promise<Map<string, ReceiverEventSummary | undefined>> {
  const eventIds = [...new Set(deliveries.map((delivery) => delivery.event_id).filter((id): id is string => typeof id === "string" && id !== ""))];
  const entries = await mapLimited(eventIds, MAX_CONCURRENCY, async (eventId) => [eventId, await eventOf(client, eventId, signal)] as const);
  return new Map(entries);
}

async function deliverySummary(
  client: ReceiverClient,
  subscriptionId: string,
  consumerId: string,
  signal: AbortSignal | undefined,
  cached?: { recent: ReceiverDelivery[]; events: Map<string, ReceiverEventSummary | undefined> },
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
  const newest = items[0]; // The Receiver delivery list keeps newest first.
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
  entry: ReceiverSourceResponse | undefined,
  consumerId: string,
  consumerStatus: string,
  summary: Summary,
): Routine {
  const source = entry?.source;
  const kind = kindOf(entry);
  const filter = (subscription.filter ?? {}) as {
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
    consumerId,
    title: titleOf(subscription, entry),
    repository: repositoryOf(entry),
    kind,
    enabled: subscription.enabled,
    sourceStatus: source?.status ?? "unknown",
    consumerStatus,
    types: [...(Array.isArray(filter.types) ? filter.types : [])],
    conditions: safeConditions(filter.conditions),
    rules,
    excludeActors: [...(Array.isArray(filter.exclude_actors) ? filter.exclude_actors : [])],
    scopeMode: subscription.scope_mode,
    ...(summary.lastReceivedAt ? { lastReceivedAt: summary.lastReceivedAt } : {}),
    ...(summary.lastDeliveredAt ? { lastDeliveredAt: summary.lastDeliveredAt } : {}),
    failed: summary.failed,
    hasInstructions: instructionsOf(subscription).text !== "",
  };
}

type Owned = { receiver: ReceiverHandle; client: ReceiverClient; subscription: Subscription };

async function ownedSubscription(
  ctx: Ctx<PiRoamPrincipal>,
  session: string,
  settings: SettingsService,
  subscriptionId: string,
): Promise<Owned> {
  const receiver = await requireReceiver(ctx, session, settings);
  let subscription: Subscription | undefined;
  try {
    subscription = await receiver.client.getSubscription(subscriptionId, ctx.abortSignal);
  } catch (error) {
    if (isAuthError(error)) {
      await markRevoked(ctx, session, settings, receiver);
      throw safeApiError(error);
    }
    if (error instanceof EventCenterError && error.status === 404) throw invalid("args", "event-center: subscription not found");
    throw safeApiError(error);
  }
  if (!ownedSubscriptionRecord(subscription, receiver.consumerId) || subscription!.id !== subscriptionId) {
    throw invalid("args", "event-center: subscription not found");
  }
  return { receiver, client: receiver.client, subscription: subscription! };
}

async function list(
  ctx: Ctx<PiRoamPrincipal>,
  session: string,
  principal: PiRoamPrincipal,
  settings: SettingsService,
): Promise<RoutineSnapshot> {
  const canEdit = await editor(ctx, session, principal);
  const state = await settings.connectionState(ctx, session);
  if (state.state !== "active") return idleSnapshot(state, canEdit);
  const receiver = await settings.receiverFor(ctx, session);
  if (!receiver) return idleSnapshot(await settings.connectionState(ctx, session), canEdit);
  try {
    const signal = ctx.abortSignal;
    const info = await receiver.client.getReceiver(signal);
    if (!info || info.consumer_id !== receiver.consumerId || info.connection_id !== receiver.connectionId) {
      throw new Error("event-center: receiver identity mismatch");
    }
    const connection: RoutineConnection = { ...toConnection(state), ...(info.name ? { name: info.name } : {}) };
    const stream = settings.consumerState(session, receiver.baseUrl, receiver.consumerId);
    const subscriptions = await allSubscriptions(receiver.client, receiver.consumerId, signal);
    if (!subscriptions.length) {
      return { configured: true, canEdit, stream, connection, consumerId: receiver.consumerId, items: [] };
    }
    const sources = await loadSources(receiver.client, subscriptions, signal);
    const items = await mapLimited(subscriptions, MAX_CONCURRENCY, async (subscription) => {
      const summary = await deliverySummary(receiver.client, subscription.id, receiver.consumerId, signal);
      return routineOf(subscription, sources.get(subscription.source_id), receiver.consumerId, info.status, summary);
    });
    return { configured: true, canEdit, stream, connection, consumerId: receiver.consumerId, items };
  } catch (error) {
    if (isAuthError(error)) {
      await markRevoked(ctx, session, settings, receiver);
      const current = await settings.connectionState(ctx, session).catch(() => undefined);
      return idleSnapshot(current?.state === "revoked" ? current : { ...state, state: "revoked" }, canEdit);
    }
    throw safeApiError(error);
  }
}

async function directory(ctx: Ctx<PiRoamPrincipal>, principal: PiRoamPrincipal, settings: SettingsService): Promise<RoutineDirectory> {
  const bindings = await settings.listBindings(ctx);
  if (!bindings.length) return { configured: true, items: [] };
  // Check readability before touching each session's Vault reference.
  const readable = await mapLimited(bindings, MAX_CONCURRENCY, async (binding) =>
    (await hasSessionTick(ctx, binding.session, principal, "read")) ? binding : undefined,
  );
  const allowed = readable.filter((row): row is NonNullable<typeof row> => row !== undefined);
  if (!allowed.length) return { configured: true, items: [] };
  const counted = await mapLimited(allowed, MAX_CONCURRENCY, async (binding) => {
    let receiver: ReceiverHandle | undefined;
    try {
      receiver = await settings.receiverFor(ctx, binding.session);
    } catch (error) {
      throw safeApiError(error);
    }
    if (!receiver || receiver.connectionId !== binding.connectionId) return undefined;
    let subscriptions: Subscription[];
    try {
      subscriptions = await allSubscriptions(receiver.client, receiver.consumerId, ctx.abortSignal);
    } catch (error) {
      if (isAuthError(error)) await markRevoked(ctx, binding.session, settings, receiver);
      throw safeApiError(error);
    }
    if (!subscriptions.length) return undefined;
    const enabled = subscriptions.filter((subscription) => subscription.enabled === true).length;
    return { session: binding.session as SessionId, total: subscriptions.length, enabled, paused: subscriptions.length - enabled };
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
  const { receiver, client, subscription } = owned;
  const signal = ctx.abortSignal;
  try {
    const [source, recent, info] = await Promise.all([
      fetchSource(client, subscription.source_id, signal),
      recentDeliveries(client, subscription.id, receiver.consumerId, PAGE_LIMIT, signal),
      client.getReceiver(signal),
    ]);
    if (!info || info.consumer_id !== receiver.consumerId) throw new Error("event-center: receiver identity mismatch");
    const visible = recent.slice(0, DETAIL_DELIVERY_LIMIT);
    const events = await loadEvents(client, visible, signal);
    const summary = await deliverySummary(client, subscription.id, receiver.consumerId, signal, { recent, events });
    const routine = routineOf(subscription, source, receiver.consumerId, info.status, summary);
    const deliveries: RoutineDelivery[] = visible.map((delivery) => {
      const event = events.get(delivery.event_id);
      return {
        id: delivery.id,
        type: event?.type ?? "",
        status: delivery.status,
        ...(event?.received_at ? { receivedAt: event.received_at } : {}),
        // ACK is when the session accepted the input; it is not evidence that the agent finished processing it.
        ...(delivery.acked_at ? { deliveredAt: delivery.acked_at } : {}),
        attempts: delivery.attempt_count,
        maxAttempts: delivery.max_attempts,
      };
    });
    return { routine, instructions: instructionsOf(subscription), deliveries };
  } catch (error) {
    if (isAuthError(error)) await markRevoked(ctx, session, settings, receiver);
    throw safeApiError(error);
  }
}

async function writeInstructions(
  ctx: Ctx<PiRoamPrincipal>,
  session: string,
  principal: PiRoamPrincipal,
  settings: SettingsService,
  args: { subscriptionId: string; instructions: unknown; expectedRevision: unknown },
): Promise<RoutineInstructionsUpdate> {
  await requireEditor(ctx, session, principal);
  const input = validateInstructionsInput(args.instructions, args.expectedRevision);
  const owned = await ownedSubscription(ctx, session, settings, args.subscriptionId);
  try {
    const updated = await owned.client.patchSubscription(
      owned.subscription.id,
      { instructions: input.instructions, expected_revision: input.expectedRevision },
      ctx.abortSignal,
    );
    return { status: "saved", instructions: instructionsOf(updated) };
  } catch (error) {
    if (isInstructionsConflict(error)) return { status: "conflict" };
    if (isAuthError(error)) await markRevoked(ctx, session, settings, owned.receiver);
    throw safeApiError(error);
  }
}

// The upstream GitHub hook state is unknown to Pi Roam: checks perform no GitHub lookup and report not checked.
async function check(
  ctx: Ctx<PiRoamPrincipal>,
  session: string,
  settings: SettingsService,
  subscriptionId: string,
): Promise<RoutineCheck> {
  await ownedSubscription(ctx, session, settings, subscriptionId);
  return { status: "unknown", events: [] };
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
      try {
        await owned.client.patchSubscription(owned.subscription.id, { enabled }, ctx.abortSignal);
      } catch (error) {
        if (isAuthError(error)) await markRevoked(ctx, session, settings, owned.receiver);
        throw safeApiError(error);
      }
      return null;
    },
    setInstructions: ({ subscriptionId, instructions, expectedRevision }, ctx) =>
      writeInstructions(ctx, session, principal, settings, { subscriptionId, instructions, expectedRevision }),
    remove: async ({ subscriptionId }, ctx) => {
      await requireEditor(ctx, session, principal);
      const owned = await ownedSubscription(ctx, session, settings, subscriptionId);
      try {
        await owned.client.deleteSubscription(owned.subscription.id, ctx.abortSignal);
      } catch (error) {
        if (isAuthError(error)) await markRevoked(ctx, session, settings, owned.receiver);
        throw safeApiError(error);
      }
      return null;
    },
    connect: async ({ connectionUrl }, ctx) => {
      await requireEditor(ctx, session, principal);
      try {
        return toConnection(await settings.connectSession(ctx, session, connectionUrl));
      } catch {
        throw new Error("event-center: pairing failed");
      }
    },
    disconnect: async (_args, ctx) => {
      await requireEditor(ctx, session, principal);
      try {
        return toConnection(await settings.disconnectSession(ctx, session));
      } catch {
        throw new Error("event-center: disconnect failed");
      }
    },
  }), { admit: admitReader, untraced: true });
}
