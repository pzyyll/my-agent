// M3/M4 session tools: event and delivery diagnosis plus explicit targeted event replay. Every handler receives the
// broker-resolved SessionTools, so the Event Center credential stays on the server facet. Ownership and literal confirm
// checks run before lookups or writes; response builders allowlist safe fields only.
import { invalid, type Static } from "@earendil-works/pi-roam/v1";
import type { SessionTools } from "./session-tools.server.ts";
import type {
  DeliveryStatus,
  getEventParameters,
  listDeliveriesParameters,
  replayEventParameters,
} from "./delivery-schemas.ts";

type DeliveryStatusValue = Static<typeof DeliveryStatus>;

const DELIVERY_LIMIT_DEFAULT = 50;
const DELIVERY_LIMIT_MAX = 100;
const IDEMPOTENCY_KEY_MAX = 200;
const CLOUDEVENT_STRING_FIELDS = ["specversion", "id", "source", "type", "subject", "time", "datacontenttype"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) throw invalid("args", `${field} must be a non-empty string`);
  return value;
}

function invalidResponse(what: string): never {
  throw new Error(`event-center: ${what} response is invalid`);
}

function isDeliveryStatus(value: unknown): value is DeliveryStatusValue {
  return value === "pending" || value === "leased" || value === "retry" || value === "acknowledged" || value === "dead_letter";
}

function normalizeCloudEvent(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of CLOUDEVENT_STRING_FIELDS) {
    const value = raw[field];
    if (value === undefined) continue;
    if (typeof value !== "string") invalidResponse("event");
    if (field === "subject" && value.length === 0) continue;
    out[field] = value;
  }
  if (raw.data !== undefined) {
    if (!isRecord(raw.data)) invalidResponse("event");
    out.data = raw.data;
  }
  return out;
}

// Normalized history detail: only the stored Event fields are copied, so raw bodies and unknown server fields never
// reach the model. The payload stays an untrusted JSON object; it is never interpreted or merged into the result.
function normalizeEvent(raw: unknown): Record<string, unknown> {
  if (!isRecord(raw)) invalidResponse("event");
  if (typeof raw.id !== "string" || raw.id.length === 0) invalidResponse("event");
  for (const field of ["source_id", "external_id", "type", "occurred_at", "received_at"] as const) {
    if (typeof raw[field] !== "string") invalidResponse("event");
  }
  if (!isRecord(raw.payload)) invalidResponse("event");
  const out: Record<string, unknown> = {
    id: raw.id,
    source_id: raw.source_id,
    external_id: raw.external_id,
    type: raw.type,
    payload: raw.payload,
    occurred_at: raw.occurred_at,
    received_at: raw.received_at,
  };
  if (raw.subject !== undefined && raw.subject !== null) {
    if (typeof raw.subject !== "string") invalidResponse("event");
    if (raw.subject.length > 0) out.subject = raw.subject;
  }
  if (raw.duplicate_count !== undefined) {
    const count = raw.duplicate_count;
    if (count !== null && (typeof count !== "number" || !Number.isInteger(count) || count < 0)) invalidResponse("event");
    out.duplicate_count = count;
  }
  if (raw.cloudevent !== undefined && raw.cloudevent !== null) {
    if (!isRecord(raw.cloudevent)) invalidResponse("event");
    out.cloudevent = normalizeCloudEvent(raw.cloudevent);
  }
  return out;
}

function safeDelivery(raw: unknown): {
  id: string;
  subscription_id: string;
  consumer_id: string;
  event_id: string;
  status: DeliveryStatusValue;
  attempt_count: number;
  max_attempts: number;
  next_attempt_at: string;
  acked_at?: string | null;
  created_at: string;
  updated_at: string;
} {
  if (!isRecord(raw)) invalidResponse("delivery");
  const stringField = (field: string): string => {
    const value = raw[field];
    if (typeof value !== "string" || value.length === 0) invalidResponse("delivery");
    return value;
  };
  const id = stringField("id");
  const subscriptionId = stringField("subscription_id");
  const consumerId = stringField("consumer_id");
  const eventId = stringField("event_id");
  const status = raw.status;
  if (!isDeliveryStatus(status)) invalidResponse("delivery");
  const attemptCount = raw.attempt_count;
  const maxAttempts = raw.max_attempts;
  if (typeof attemptCount !== "number" || !Number.isInteger(attemptCount) || attemptCount < 0) invalidResponse("delivery");
  if (typeof maxAttempts !== "number" || !Number.isInteger(maxAttempts) || maxAttempts < 0) invalidResponse("delivery");
  const nextAttemptAt = stringField("next_attempt_at");
  const createdAt = stringField("created_at");
  const updatedAt = stringField("updated_at");
  let ackedAt: string | null | undefined;
  if (raw.acked_at !== undefined) {
    if (raw.acked_at !== null && (typeof raw.acked_at !== "string" || raw.acked_at.length === 0)) invalidResponse("delivery");
    ackedAt = raw.acked_at as string | null;
  }
  return {
    id,
    subscription_id: subscriptionId,
    consumer_id: consumerId,
    event_id: eventId,
    status,
    attempt_count: attemptCount,
    max_attempts: maxAttempts,
    next_attempt_at: nextAttemptAt,
    ...(ackedAt !== undefined ? { acked_at: ackedAt } : {}),
    created_at: createdAt,
    updated_at: updatedAt,
  };
}

async function requireOwnedSubscription(id: string, deps: SessionTools) {
  const subscription = await deps.ownedSubscription(id);
  if (!isRecord(subscription) || subscription.id !== id || subscription.consumer_id !== deps.consumerId) {
    throw invalid("args", "subscription not found for this session");
  }
  return subscription;
}

export async function getEvent(args: Static<typeof getEventParameters>, deps: SessionTools) {
  const eventId = requireNonEmptyString(args?.event_id, "event_id");
  const raw = await deps.client.getEvent(eventId);
  const event = normalizeEvent(raw);
  if (event.id !== eventId) invalidResponse("event");
  return event;
}

export async function listDeliveries(args: Static<typeof listDeliveriesParameters>, deps: SessionTools) {
  const subscriptionId = requireNonEmptyString(args?.subscription_id, "subscription_id");
  if (args.event_id !== undefined) requireNonEmptyString(args.event_id, "event_id");
  if (args.cursor !== undefined) requireNonEmptyString(args.cursor, "cursor");
  const limit = args.limit ?? DELIVERY_LIMIT_DEFAULT;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > DELIVERY_LIMIT_MAX) {
    throw invalid("args", `limit must be an integer from 1 to ${DELIVERY_LIMIT_MAX}`);
  }
  const status = args.status;
  if (status !== undefined && !isDeliveryStatus(status)) {
    throw invalid("args", "status must be one of pending, leased, retry, acknowledged, dead_letter");
  }
  await requireOwnedSubscription(subscriptionId, deps);

  const query = {
    subscription_id: subscriptionId,
    limit,
    ...(args.event_id !== undefined ? { event_id: args.event_id } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(args.cursor !== undefined ? { cursor: args.cursor } : {}),
  };
  const response = await deps.client.listDeliveries(query);
  if (!isRecord(response) || !Array.isArray(response.items)) invalidResponse("delivery list");
  const next = response.next_cursor;
  if (next !== undefined && next !== null && (typeof next !== "string" || next.length === 0)) invalidResponse("delivery list");
  const items = response.items.map((raw) => {
    const item = safeDelivery(raw);
    if (item.subscription_id !== subscriptionId || item.consumer_id !== deps.consumerId) {
      throw new Error("event-center: delivery row does not match the requested subscription");
    }
    if (args.event_id !== undefined && item.event_id !== args.event_id) {
      throw new Error("event-center: delivery row does not match the requested event");
    }
    if (status !== undefined && item.status !== status) {
      throw new Error("event-center: delivery row does not match the requested status");
    }
    return item;
  });
  return { items, ...(typeof next === "string" ? { next_cursor: next } : {}) };
}

export async function replayEvent(args: Static<typeof replayEventParameters>, deps: SessionTools) {
  // confirm is never proof of human approval: the server broker also checks its deployment opt-in before provisioning,
  // and this handler requires the literal boolean true before any ownership lookup, event lookup or replay call.
  if (args?.confirm !== true) {
    throw invalid("args", "replay_event requires confirm: true given only after explicit user authorization");
  }
  const eventId = requireNonEmptyString(args.event_id, "event_id");
  const subscriptionId = requireNonEmptyString(args.subscription_id, "subscription_id");
  const idempotencyKey = args.idempotency_key;
  if (typeof idempotencyKey !== "string" || idempotencyKey.trim().length === 0 || idempotencyKey.length > IDEMPOTENCY_KEY_MAX) {
    throw invalid("args", `idempotency_key must be a non-empty string of at most ${IDEMPOTENCY_KEY_MAX} characters`);
  }
  const subscription = await requireOwnedSubscription(subscriptionId, deps);

  const rawEvent = await deps.client.getEvent(eventId);
  if (!isRecord(rawEvent) || rawEvent.id !== eventId || typeof rawEvent.source_id !== "string" || rawEvent.source_id.length === 0) {
    invalidResponse("event");
  }
  if (rawEvent.source_id !== subscription.source_id) {
    throw invalid("args", "event and subscription are not on the same source");
  }

  const rawDelivery = await deps.client.replayEvent(eventId, subscriptionId, idempotencyKey);
  const delivery = safeDelivery(rawDelivery);
  if (delivery.subscription_id !== subscriptionId || delivery.consumer_id !== deps.consumerId || delivery.event_id !== eventId) {
    throw new Error("event-center: replay response does not match the requested event and subscription");
  }
  return delivery;
}
