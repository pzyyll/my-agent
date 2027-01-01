// Thin typed adapter over the @hey-api/openapi-ts generated fetch SDK.
import {
  ackDelivery,
  claimDeliveries,
  createApiKey as createApiKeyOperation,
  createConsumer as createConsumerOperation,
  createSource as createSourceOperation,
  createSubscription as createSubscriptionOperation,
  deleteSubscription as deleteSubscriptionOperation,
  getEvent as getEventOperation,
  getHealthz as getHealthzOperation,
  getSource as getSourceOperation,
  getSubscription as getSubscriptionOperation,
  listConsumers as listConsumersOperation,
  listDeliveries as listDeliveriesOperation,
  listEvents as listEventsOperation,
  listSources as listSourcesOperation,
  listSubscriptions as listSubscriptionsOperation,
  nackDelivery,
  patchSource as patchSourceOperation,
  patchSubscription as patchSubscriptionOperation,
  previewSubscription as previewSubscriptionOperation,
  replayDelivery,
  replayEvent as replayEventOperation,
  rotateWebhookSecret as rotateWebhookSecretOperation,
  type ApiKeyCreated,
  type ClaimResponse,
  type Consumer,
  type ConsumerList,
  type CreateApiKeyRequest,
  type CreateSourceRequest,
  type CreateSubscriptionRequest,
  type Delivery,
  type DeliveryList,
  type Event,
  type EventList,
  type Health,
  type ListConsumersData,
  type ListDeliveriesData,
  type ListEventsData,
  type ListSourcesData,
  type ListSubscriptionsData,
  type PatchSourceRequest,
  type PatchSubscriptionRequest,
  type PreviewSubscriptionRequest,
  type SourceList,
  type SourceWithWebhook,
  type Subscription,
  type SubscriptionList,
  type SubscriptionPreview,
  type WebhookSecretResponse,
} from "./generated/index.ts";
import {
  createClient,
  createConfig,
  type Auth,
  type Client,
} from "./generated/client/index.ts";

import { EventCenterError, MissingConsumerIdError, SubscriptionRulesUnsupportedError, type EventCenterProblem } from "./errors.ts";
import { assertValidInstructions, assertValidInstructionsPatch, hasOwn } from "./instructions.ts";
import { openAvailabilityStream, type AvailabilityEvent, type StreamOptions } from "./stream.ts";
import { normalizeSubscriptionTitle } from "./title.ts";

export type * from "./generated/index.ts";
export { EventCenterError, MissingConsumerIdError, SubscriptionRulesUnsupportedError, type EventCenterProblem };

export type EventCenterOptions = { baseUrl: string; apiKey?: string; consumerId?: string; fetch?: typeof fetch };

type GeneratedResult = { data?: unknown; error?: unknown; response?: Response };

const BEARER_SECURITY: ReadonlyArray<Auth> = [{ scheme: "bearer", type: "http" }];
const SUBSCRIPTION_RULE_FORMAT = "single_type_v1";

const HEADER_CASE: Record<string, string> = {
  authorization: "Authorization",
  "content-type": "Content-Type",
  "idempotency-key": "Idempotency-Key",
};

function canonicalHeaderName(name: string): string {
  const known = HEADER_CASE[name.toLowerCase()];
  if (known) return known;
  return name
    .split("-")
    .map((part) => (part ? part[0]!.toUpperCase() + part.slice(1).toLowerCase() : part))
    .join("-");
}

function headersToRecord(headers: Headers): Record<string, string> {
  const record: Record<string, string> = {};
  headers.forEach((value, key) => {
    record[canonicalHeaderName(key)] = value;
  });
  return record;
}

// The generated fetch client passes a Request to fetch. Keep the existing SDK contract of calling custom fetch
// implementations with (url, init) and a plain headers object.
function createLegacyFetch(fetchImpl: typeof fetch): typeof fetch {
  return async (input, init) => {
    if (!(input instanceof Request)) return fetchImpl(input, init);
    const requestInit: RequestInit = {
      method: input.method,
      headers: headersToRecord(input.headers),
      signal: input.signal,
    };
    if (input.body !== null) requestInit.body = await input.text();
    return fetchImpl(input.url, requestInit);
  };
}

function parseQuery(query: string): Record<string, string> | undefined {
  if (!query) return undefined;
  const params = new URLSearchParams(query);
  const parsed: Record<string, string> = {};
  let found = false;
  for (const [key, value] of params) {
    parsed[key] = value;
    found = true;
  }
  return found ? parsed : undefined;
}

export class EventCenterClient {
  private readonly api: Client;
  private readonly baseUrl: string;
  private readonly apiKey?: string;
  /** Consumer selected for delivery consumption. Optional for management-only clients. */
  readonly consumerId?: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: EventCenterOptions) {
    const baseUrl = options.baseUrl.replace(/\/+$/, "");
    const fetchImpl = options.fetch ?? fetch;
    const consumerId = options.consumerId?.trim();
    this.baseUrl = baseUrl;
    this.apiKey = options.apiKey;
    this.consumerId = consumerId ? consumerId : undefined;
    this.fetchImpl = fetchImpl;
    this.api = createClient(
      createConfig({
        baseUrl,
        fetch: createLegacyFetch(fetchImpl),
        // Remove the generator's default JSON Content-Type; operations that send a body set it explicitly.
        headers: { "Content-Type": null },
        parseAs: "json",
        ...(options.apiKey ? { auth: options.apiKey } : {}),
      }),
    );
  }

  private unwrap<T>(result: GeneratedResult): T {
    if (result.response?.ok) {
      if (result.response.status === 204) return undefined as T;
      return result.data as T;
    }
    if (result.response) {
      const problem: EventCenterProblem =
        typeof result.error === "object" && result.error !== null
          ? (result.error as EventCenterProblem)
          : {};
      const message = typeof problem.detail === "string" ? problem.detail : undefined;
      throw new EventCenterError(result.response.status, problem, message);
    }
    if (result.error instanceof Error) throw result.error;
    throw new Error(result.error === undefined ? "event-center: request failed" : String(result.error));
  }

  private async finish<T>(request: Promise<GeneratedResult>): Promise<T> {
    return this.unwrap<T>(await request);
  }

  private requireConsumerId(operation: string): string {
    if (!this.consumerId) throw new MissingConsumerIdError(operation);
    return this.consumerId;
  }

  async request<T>(method: string, path: string, body?: unknown, init: RequestInit = {}): Promise<T> {
    const { headers, method: _method, body: _body, ...rest } = init;
    const requestHeaders = new Headers(headers);
    if (body !== undefined) requestHeaders.set("Content-Type", "application/json");
    const requestOptions = {
      ...rest,
      url: path,
      method: method.toUpperCase(),
      body,
      headers: requestHeaders,
      security: BEARER_SECURITY,
    } as Parameters<Client["request"]>[0];
    return this.unwrap<T>(await this.api.request(requestOptions));
  }
  get<T>(path: string, init?: RequestInit) { return this.request<T>("GET", path, undefined, init); }
  post<T>(path: string, body?: unknown, init?: RequestInit) { return this.request<T>("POST", path, body, init); }
  patch<T>(path: string, body?: unknown, init?: RequestInit) { return this.request<T>("PATCH", path, body, init); }
  delete<T>(path: string, init?: RequestInit) { return this.request<T>("DELETE", path, undefined, init); }

  listConsumers(query = ""): Promise<ConsumerList> {
    return this.finish<ConsumerList>(
      listConsumersOperation({
        client: this.api,
        query: parseQuery(query) as ListConsumersData["query"],
      }),
    );
  }
  createConsumer(input: { name: string }): Promise<Consumer> {
    return this.finish<Consumer>(createConsumerOperation({ client: this.api, body: input }));
  }
  async createConsumerConnection(consumerId: string): Promise<{ id: string; consumer_id: string; connection_url: string; expires_at: string }> {
    if (typeof consumerId !== "string" || consumerId.length === 0) {
      throw new TypeError("event-center: createConsumerConnection requires a consumerId");
    }
    return this.post(`/api/v1/consumers/${encodeURIComponent(consumerId)}/connections`);
  }
  async listConsumerConnections(consumerId: string): Promise<{
    items: Array<{ id: string; consumer_id: string; status: string; created_at: string; expires_at: string; paired_at?: string; revoked_at?: string }>;
  }> {
    if (typeof consumerId !== "string" || consumerId.length === 0) {
      throw new TypeError("event-center: listConsumerConnections requires a consumerId");
    }
    return this.get(`/api/v1/consumers/${encodeURIComponent(consumerId)}/connections`);
  }
  async revokeConsumerConnection(consumerId: string, connectionId: string): Promise<void> {
    if (typeof consumerId !== "string" || consumerId.length === 0) {
      throw new TypeError("event-center: revokeConsumerConnection requires a consumerId");
    }
    if (typeof connectionId !== "string" || connectionId.length === 0) {
      throw new TypeError("event-center: revokeConsumerConnection requires a connectionId");
    }
    return this.delete(`/api/v1/consumers/${encodeURIComponent(consumerId)}/connections/${encodeURIComponent(connectionId)}`);
  }
  createApiKey(input: CreateApiKeyRequest): Promise<ApiKeyCreated> {
    return this.finish<ApiKeyCreated>(
      createApiKeyOperation({ client: this.api, body: input }),
    );
  }
  listSources(query = "", signal?: AbortSignal): Promise<SourceList> {
    return this.finish<SourceList>(
      listSourcesOperation({
        client: this.api,
        query: parseQuery(query) as ListSourcesData["query"],
        ...(signal ? { signal } : {}),
      }),
    );
  }
  createSource(input: Record<string, unknown>, idempotencyKey?: string): Promise<SourceWithWebhook> {
    return this.finish<SourceWithWebhook>(
      createSourceOperation({
        client: this.api,
        body: input as CreateSourceRequest,
        ...(idempotencyKey ? { headers: { "Idempotency-Key": idempotencyKey } } : {}),
      }),
    );
  }
  getSource(id: string): Promise<SourceWithWebhook> {
    return this.finish<SourceWithWebhook>(
      getSourceOperation({ client: this.api, path: { id } }),
    );
  }
  patchSource(id: string, input: Record<string, unknown>): Promise<SourceWithWebhook> {
    return this.finish<SourceWithWebhook>(
      patchSourceOperation({ client: this.api, path: { id }, body: input as PatchSourceRequest }),
    );
  }
  listSubscriptions(query = ""): Promise<SubscriptionList> {
    return this.finish<SubscriptionList>(
      listSubscriptionsOperation({
        client: this.api,
        query: parseQuery(query) as ListSubscriptionsData["query"],
      }),
    );
  }
  getHealthz(): Promise<Health> {
    return this.finish<Health>(getHealthzOperation({ client: this.api }));
  }
  private async requireSubscriptionRulesSupport(operation: string, input: Record<string, unknown>): Promise<void> {
    const filter = input?.filter;
    if (!filter || typeof filter !== "object" || Array.isArray(filter)) return;
    if ((filter as Record<string, unknown>).rules === undefined) return;
    // Older servers ignore unknown filter keys and can widen a rules subscription to all events. A server that only
    // reports the retired multi-type capability lacks the single-type format, so both signals are required.
    const health = await this.getHealthz();
    const ruleFormat = (health as { subscription_rule_format?: unknown } | undefined)?.subscription_rule_format;
    if (health?.subscription_rules !== true || ruleFormat !== SUBSCRIPTION_RULE_FORMAT) {
      throw new SubscriptionRulesUnsupportedError(operation);
    }
  }
  async createSubscription(input: Record<string, unknown>): Promise<Subscription> {
    if (input === null || typeof input !== "object" || Array.isArray(input)) {
      throw new TypeError("event-center: createSubscription requires an input object");
    }
    const body: Record<string, unknown> = {
      ...input,
      title: normalizeSubscriptionTitle(input.title, "createSubscription"),
    };
    if (hasOwn(body, "instructions")) assertValidInstructions(body.instructions, "createSubscription");
    await this.requireSubscriptionRulesSupport("createSubscription", body);
    return this.finish<Subscription>(
      createSubscriptionOperation({
        client: this.api,
        body: body as CreateSubscriptionRequest,
      }),
    );
  }
  getSubscription(id: string): Promise<Subscription> {
    return this.finish<Subscription>(
      getSubscriptionOperation({ client: this.api, path: { id } }),
    );
  }
  async patchSubscription(id: string, input: Record<string, unknown>): Promise<Subscription> {
    if (input === null || typeof input !== "object" || Array.isArray(input)) {
      throw new TypeError("event-center: patchSubscription requires an input object");
    }
    const body: Record<string, unknown> = hasOwn(input, "title")
      ? { ...input, title: normalizeSubscriptionTitle(input.title, "patchSubscription") }
      : input;
    assertValidInstructionsPatch(body, "patchSubscription");
    await this.requireSubscriptionRulesSupport("patchSubscription", body);
    return this.finish<Subscription>(
      patchSubscriptionOperation({
        client: this.api,
        path: { id },
        body: body as PatchSubscriptionRequest,
      }),
    );
  }
  async previewSubscription(input: PreviewSubscriptionRequest): Promise<SubscriptionPreview> {
    await this.requireSubscriptionRulesSupport("previewSubscription", input);
    return this.finish<SubscriptionPreview>(
      previewSubscriptionOperation({ client: this.api, body: input }),
    );
  }
  rotateWebhookSecret(id: string): Promise<WebhookSecretResponse> {
    return this.finish<WebhookSecretResponse>(
      rotateWebhookSecretOperation({ client: this.api, path: { id } }),
    );
  }
  deleteSubscription(id: string): Promise<void> {
    return this.finish<void>(
      deleteSubscriptionOperation({ client: this.api, path: { id } }),
    );
  }
  listEvents(query = ""): Promise<EventList> {
    return this.finish<EventList>(
      listEventsOperation({
        client: this.api,
        query: parseQuery(query) as ListEventsData["query"],
      }),
    );
  }
  getEvent(id: string): Promise<Event> {
    return this.finish<Event>(getEventOperation({ client: this.api, path: { id } }));
  }
  watchAvailability(signal: AbortSignal, options?: StreamOptions): AsyncIterable<AvailabilityEvent> {
    return openAvailabilityStream({
      baseUrl: this.baseUrl,
      ...(this.apiKey ? { apiKey: this.apiKey } : {}),
      consumerId: this.consumerId ?? "",
      fetchImpl: this.fetchImpl,
      signal,
      options,
    });
  }

  listDeliveries(query: NonNullable<ListDeliveriesData["query"]> = {}): Promise<DeliveryList> {
    if (query === null || typeof query !== "object" || Array.isArray(query)) {
      return Promise.reject(new TypeError("event-center: listDeliveries requires a query object"));
    }
    const scoped: NonNullable<ListDeliveriesData["query"]> = {};
    for (const key of ["subscription_id", "event_id", "status", "limit", "cursor"] as const) {
      const value = query?.[key];
      if (value !== undefined && value !== null) (scoped as Record<string, unknown>)[key] = value;
    }
    return this.finish<DeliveryList>(
      listDeliveriesOperation({ client: this.api, query: scoped }),
    );
  }
  async claim(input: { limit?: number; wait_seconds?: number }, signal?: AbortSignal): Promise<ClaimResponse> {
    const consumerId = this.requireConsumerId("claim");
    return this.finish<ClaimResponse>(
      claimDeliveries({
        client: this.api,
        body: { ...input, consumer_id: consumerId },
        ...(signal ? { signal } : {}),
      }),
    );
  }
  async ack(deliveryId: string, leaseToken: string, signal?: AbortSignal): Promise<Delivery> {
    const consumerId = this.requireConsumerId("ack");
    return this.finish<Delivery>(
      ackDelivery({
        client: this.api,
        path: { id: deliveryId },
        body: { lease_token: leaseToken, consumer_id: consumerId },
        ...(signal ? { signal } : {}),
      }),
    );
  }
  async nack(deliveryId: string, leaseToken: string, error?: string, signal?: AbortSignal): Promise<Delivery> {
    const consumerId = this.requireConsumerId("nack");
    return this.finish<Delivery>(
      nackDelivery({
        client: this.api,
        path: { id: deliveryId },
        body: { lease_token: leaseToken, consumer_id: consumerId, ...(error ? { error } : {}) },
        ...(signal ? { signal } : {}),
      }),
    );
  }
  replay(deliveryId: string): Promise<Delivery> {
    return this.finish<Delivery>(
      replayDelivery({ client: this.api, path: { id: deliveryId } }),
    );
  }
  async replayEvent(eventId: string, subscriptionId: string, idempotencyKey: string): Promise<Delivery> {
    if (typeof idempotencyKey !== "string" || idempotencyKey.length === 0 || idempotencyKey.length > 200) {
      throw new TypeError("event-center: replayEvent requires an idempotencyKey of 1-200 characters");
    }
    return this.finish<Delivery>(
      replayEventOperation({
        client: this.api,
        path: { id: eventId },
        body: { subscription_id: subscriptionId },
        headers: { "Idempotency-Key": idempotencyKey },
      }),
    );
  }
}
