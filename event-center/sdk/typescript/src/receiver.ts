// Scoped receiver pairing and a restricted client for one subscription connection. The long-lived receiver bearer
// token only lives in Authorization headers sent to the paired origin; it never appears in URLs, errors or enumerable
// properties. Link parsing rejects insecure origins, credentials, query strings, wrong paths and redirects.
import type {
  ClaimResponse,
  PatchReceiverSubscriptionRequest,
  Receiver,
  ReceiverClaimRequest,
  ReceiverDelivery,
  ReceiverDeliveryList,
  ReceiverEventSummary,
  ReceiverSourceResponse,
  Subscription,
  SubscriptionList,
} from "./generated/index.ts";
import { EventCenterError } from "./errors.ts";
import { assertValidExpectedRevision, assertValidInstructions } from "./instructions.ts";
import { openReceiverStream, type AvailabilityEvent, type StreamOptions } from "./stream.ts";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const LINK_CODE = /^[A-Za-z0-9_-]+$/;
const BEARER_TOKEN = /^[!-~]+$/;

export class ConnectionLinkError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(`event-center: invalid subscription link (${reason})`);
    this.name = "ConnectionLinkError";
    this.reason = reason;
  }
}

export type ParsedConnectionLink = { baseUrl: string; code: string };

export type ReceiverPairing = {
  baseUrl: string;
  connectionId: string;
  consumerId: string;
  token: string;
};

export type ReceiverClientOptions = {
  baseUrl: string;
  token: string;
  fetch?: typeof fetch;
};

export type ReceiverSubscriptionsQuery = { limit?: number; cursor?: string };

export type ReceiverSubscriptionPatch =
  | { enabled: boolean }
  | { instructions: string; expected_revision: number };

export type ReceiverDeliveriesQuery = {
  subscription_id: string;
  limit?: number;
  cursor?: string;
  status?: string;
  event_id?: string;
};

function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname);
}

function hasUserInfo(raw: string): boolean {
  const afterScheme = raw.replace(/^[A-Za-z][A-Za-z0-9+.-]*:\/\//, "");
  const authority = afterScheme.split(/[/\\?#]/)[0] ?? "";
  return authority.includes("@");
}

function originBeforeHash(raw: string): string {
  const hash = raw.indexOf("#");
  return hash === -1 ? raw : raw.slice(0, hash);
}

function redactText(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret) out = out.split(secret).join("[redacted]");
  }
  return out;
}

function redactValue(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === "string") return redactText(value, secrets);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, secrets));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[redactText(key, secrets)] = redactValue(item, secrets);
    }
    return out;
  }
  return value;
}

function redactThrown(error: unknown, secrets: readonly string[]): unknown {
  if (error instanceof Error && secrets.some((secret) => secret && error.message.includes(secret))) {
    const safe = new Error(redactText(error.message, secrets));
    safe.name = error.name;
    return safe;
  }
  return error;
}

function problemError(response: Response, text: string, secrets: readonly string[]): EventCenterError {
  let problem: Record<string, unknown> = {};
  let detail = `HTTP ${response.status}`;
  if (text) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        problem = redactValue(parsed, secrets) as Record<string, unknown>;
        const candidate = (problem as { detail?: unknown }).detail;
        if (typeof candidate === "string" && candidate) detail = candidate;
      }
    } catch {
      // Non-JSON error bodies are never copied into errors.
    }
  }
  const safeProblem: Record<string, unknown> = { status: response.status, ...problem };
  if (typeof safeProblem.detail === "string") safeProblem.detail = redactText(safeProblem.detail, secrets);
  return new EventCenterError(response.status, safeProblem, redactText(detail, secrets));
}

function redirectRefused(response: Response, expectedOrigin: string): EventCenterError | undefined {
  const status = response.status >= 300 && response.status < 400 ? response.status : response.status || 0;
  let crossOrigin = false;
  if (response.url) {
    try {
      crossOrigin = new URL(response.url).origin !== expectedOrigin;
    } catch {
      crossOrigin = true;
    }
  }
  const refused = response.redirected === true || response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400) || crossOrigin;
  if (!refused) return undefined;
  return new EventCenterError(status, {
    status,
    type: "about:blank#redirect_refused",
    title: "Redirect Refused",
    detail: "event-center: refusing redirect from an authenticated endpoint",
  });
}

export function parseConnectionLink(connectionUrl: string): ParsedConnectionLink {
  if (typeof connectionUrl !== "string") throw new ConnectionLinkError("invalid_url");
  const raw = connectionUrl.trim();
  if (!raw || /[\s\u0000-\u001f\u007f\\]/.test(raw)) throw new ConnectionLinkError("invalid_url");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConnectionLinkError("invalid_url");
  }
  const loopback = isLoopbackHost(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new ConnectionLinkError("insecure_origin");
  }
  if (url.username !== "" || url.password !== "" || hasUserInfo(raw)) {
    throw new ConnectionLinkError("credentials_not_allowed");
  }
  const beforeHash = originBeforeHash(raw);
  if (url.search !== "" || beforeHash.includes("?")) {
    throw new ConnectionLinkError("query_not_allowed");
  }
  if (url.pathname !== "/connect") throw new ConnectionLinkError("invalid_path");
  const hashIndex = raw.indexOf("#");
  if (hashIndex === -1) throw new ConnectionLinkError("invalid_code");
  const code = raw.slice(hashIndex + 1);
  if (!LINK_CODE.test(code)) throw new ConnectionLinkError("invalid_code");
  return { baseUrl: url.origin, code };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

export async function pairReceiverFromLink(
  connectionUrl: string,
  options: { fetch?: typeof fetch; signal?: AbortSignal } = {},
): Promise<ReceiverPairing> {
  const { baseUrl, code } = parseConnectionLink(connectionUrl);
  const fetchImpl = options.fetch ?? fetch;
  const url = `${baseUrl}/api/v1/receiver/pair`;
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ code }),
      redirect: "manual",
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch (error) {
    throw redactThrown(error, [code]);
  }
  const refused = redirectRefused(response, baseUrl);
  if (refused) throw refused;
  let text = "";
  try {
    text = await response.text();
  } catch (error) {
    throw redactThrown(error, [code]);
  }
  if (!response.ok) throw problemError(response, text, [code]);
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : undefined;
  } catch {
    throw new EventCenterError(response.status, { status: response.status, detail: "invalid pairing response" });
  }
  const record = data !== null && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : undefined;
  const connectionId = record?.connection_id;
  const consumerId = record?.consumer_id;
  const token = record?.token;
  if (!isNonEmptyString(connectionId) || !isNonEmptyString(consumerId) || typeof token !== "string" || !BEARER_TOKEN.test(token)) {
    throw new EventCenterError(response.status, { status: response.status, detail: "invalid pairing response" });
  }
  return { baseUrl, connectionId, consumerId, token };
}

function validateReceiverBaseUrl(value: unknown): string {
  if (typeof value !== "string") throw new TypeError("event-center: receiver baseUrl must be an HTTPS origin");
  const raw = value.trim();
  if (!raw || /[\s\u0000-\u001f\u007f\\]/.test(raw)) {
    throw new TypeError("event-center: receiver baseUrl must be an HTTPS origin");
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new TypeError("event-center: receiver baseUrl must be an HTTPS origin");
  }
  const loopback = isLoopbackHost(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new TypeError("event-center: receiver baseUrl must use HTTPS (HTTP is allowed only for loopback hosts)");
  }
  if (url.username !== "" || url.password !== "" || hasUserInfo(raw)) {
    throw new TypeError("event-center: receiver baseUrl must not contain credentials");
  }
  if (url.search !== "" || url.hash !== "" || originBeforeHash(raw).includes("?")) {
    throw new TypeError("event-center: receiver baseUrl must not contain a query or fragment");
  }
  if (url.pathname !== "/") {
    throw new TypeError("event-center: receiver baseUrl must be an origin without a path");
  }
  return url.origin;
}

type QueryValue = string | number | undefined | null;

function buildQuery(query: Record<string, QueryValue> | undefined): string {
  if (!query) return "";
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === "") continue;
    params.set(key, String(value));
  }
  const text = params.toString();
  return text ? `?${text}` : "";
}

function requireIdentifier(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError(`event-center: receiver ${label} is required`);
  }
  return value;
}

function requireObject(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`event-center: receiver ${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

export class ReceiverClient {
  readonly baseUrl: string;
  readonly #token: string;
  readonly #fetchImpl: typeof fetch;

  constructor(options: ReceiverClientOptions) {
    const baseUrl = validateReceiverBaseUrl(options?.baseUrl);
    const token = options?.token;
    if (typeof token !== "string" || !BEARER_TOKEN.test(token)) {
      throw new TypeError("event-center: receiver token must be a non-empty bearer credential");
    }
    this.baseUrl = baseUrl;
    this.#token = token;
    this.#fetchImpl = options.fetch ?? fetch;
  }

  async #request<T>(
    method: string,
    path: string,
    options: { body?: unknown; query?: Record<string, QueryValue>; signal?: AbortSignal } = {},
  ): Promise<T> {
    const url = `${this.baseUrl}${path}${buildQuery(options.query)}`;
    const headers: Record<string, string> = {
      Accept: "application/json",
      Authorization: `Bearer ${this.#token}`,
    };
    const init: RequestInit = { method, headers, redirect: "manual" };
    if (options.signal) init.signal = options.signal;
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(options.body);
    }
    let response: Response;
    try {
      response = await this.#fetchImpl(url, init);
    } catch (error) {
      throw redactThrown(error, [this.#token]);
    }
    const refused = redirectRefused(response, this.baseUrl);
    if (refused) throw refused;
    if (response.status === 204) return undefined as T;
    let text: string;
    try {
      text = await response.text();
    } catch (error) {
      throw redactThrown(error, [this.#token]);
    }
    if (!response.ok) throw problemError(response, text, [this.#token]);
    if (!text) return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new EventCenterError(response.status, { status: response.status, detail: "invalid JSON response" }, "event-center: invalid JSON response");
    }
  }

  async getReceiver(signal?: AbortSignal): Promise<Receiver> {
    return this.#request<Receiver>("GET", "/api/v1/receiver", signal ? { signal } : {});
  }

  async listSubscriptions(query: ReceiverSubscriptionsQuery = {}, signal?: AbortSignal): Promise<SubscriptionList> {
    const input = requireObject(query, "subscriptions query");
    const params: Record<string, QueryValue> = {};
    if (input.limit !== undefined) params.limit = input.limit as QueryValue;
    if (input.cursor !== undefined) params.cursor = input.cursor as QueryValue;
    return this.#request<SubscriptionList>("GET", "/api/v1/receiver/subscriptions", { query: params, ...(signal ? { signal } : {}) });
  }

  async getSubscription(id: string, signal?: AbortSignal): Promise<Subscription> {
    const subscriptionId = requireIdentifier(id, "subscription id");
    return this.#request<Subscription>("GET", `/api/v1/receiver/subscriptions/${encodeURIComponent(subscriptionId)}`, signal ? { signal } : {});
  }

  async patchSubscription(
    id: string,
    input: ReceiverSubscriptionPatch | PatchReceiverSubscriptionRequest,
    signal?: AbortSignal,
  ): Promise<Subscription> {
    const subscriptionId = requireIdentifier(id, "subscription id");
    const body = requireObject(input, "subscription update");
    const keys = Object.keys(body);
    let payload: { enabled: boolean } | { instructions: string; expected_revision: number };
    if (keys.length === 1 && keys[0] === "enabled" && typeof body.enabled === "boolean") {
      payload = { enabled: body.enabled };
    } else if (
      keys.length === 2 &&
      Object.prototype.hasOwnProperty.call(body, "instructions") &&
      Object.prototype.hasOwnProperty.call(body, "expected_revision")
    ) {
      assertValidInstructions(body.instructions, "receiver patchSubscription");
      assertValidExpectedRevision(body.expected_revision, "receiver patchSubscription");
      payload = { instructions: body.instructions, expected_revision: body.expected_revision };
    } else {
      throw new TypeError(
        "event-center: receiver patchSubscription accepts exactly { enabled: boolean } or { instructions, expected_revision }",
      );
    }
    return this.#request<Subscription>("PATCH", `/api/v1/receiver/subscriptions/${encodeURIComponent(subscriptionId)}`, {
      body: payload,
      ...(signal ? { signal } : {}),
    });
  }

  async deleteSubscription(id: string, signal?: AbortSignal): Promise<void> {
    const subscriptionId = requireIdentifier(id, "subscription id");
    return this.#request<void>("DELETE", `/api/v1/receiver/subscriptions/${encodeURIComponent(subscriptionId)}`, signal ? { signal } : {});
  }

  async getSource(id: string, signal?: AbortSignal): Promise<ReceiverSourceResponse> {
    const sourceId = requireIdentifier(id, "source id");
    return this.#request<ReceiverSourceResponse>("GET", `/api/v1/receiver/sources/${encodeURIComponent(sourceId)}`, signal ? { signal } : {});
  }

  async listDeliveries(query: ReceiverDeliveriesQuery, signal?: AbortSignal): Promise<ReceiverDeliveryList> {
    const input = requireObject(query, "deliveries query");
    const subscriptionId = requireIdentifier(input.subscription_id, "subscription id");
    const params: Record<string, QueryValue> = { subscription_id: subscriptionId };
    for (const key of ["limit", "cursor", "status", "event_id"] as const) {
      if (input[key] !== undefined) params[key] = input[key] as QueryValue;
    }
    return this.#request<ReceiverDeliveryList>("GET", "/api/v1/receiver/deliveries", { query: params, ...(signal ? { signal } : {}) });
  }

  async getEvent(id: string, signal?: AbortSignal): Promise<ReceiverEventSummary> {
    const eventId = requireIdentifier(id, "event id");
    return this.#request<ReceiverEventSummary>("GET", `/api/v1/receiver/events/${encodeURIComponent(eventId)}`, signal ? { signal } : {});
  }

  watchAvailability(signal: AbortSignal, options?: StreamOptions): AsyncIterable<AvailabilityEvent> {
    return openReceiverStream({
      baseUrl: this.baseUrl,
      token: this.#token,
      fetchImpl: this.#fetchImpl,
      signal,
      ...(options ? { options } : {}),
    });
  }

  async claim(input: ReceiverClaimRequest = {}, signal?: AbortSignal): Promise<ClaimResponse> {
    const request = requireObject(input, "claim request");
    for (const key of Object.keys(request)) {
      if (key !== "limit" && key !== "wait_seconds") {
        throw new TypeError("event-center: receiver claim accepts only limit and wait_seconds");
      }
    }
    const body: { limit?: number; wait_seconds?: number } = {};
    if (request.limit !== undefined) body.limit = request.limit as number;
    if (request.wait_seconds !== undefined) body.wait_seconds = request.wait_seconds as number;
    return this.#request<ClaimResponse>("POST", "/api/v1/receiver/claim", { ...(signal ? { signal } : {}), body });
  }

  async ack(deliveryId: string, leaseToken: string, signal?: AbortSignal): Promise<ReceiverDelivery> {
    const id = requireIdentifier(deliveryId, "delivery id");
    const lease = requireIdentifier(leaseToken, "lease token");
    return this.#request<ReceiverDelivery>("POST", `/api/v1/receiver/deliveries/${encodeURIComponent(id)}/ack`, {
      body: { lease_token: lease },
      ...(signal ? { signal } : {}),
    });
  }

  async nack(deliveryId: string, leaseToken: string, error?: string, signal?: AbortSignal): Promise<ReceiverDelivery> {
    const id = requireIdentifier(deliveryId, "delivery id");
    const lease = requireIdentifier(leaseToken, "lease token");
    if (error !== undefined && typeof error !== "string") {
      throw new TypeError("event-center: receiver nack error must be a string");
    }
    return this.#request<ReceiverDelivery>("POST", `/api/v1/receiver/deliveries/${encodeURIComponent(id)}/nack`, {
      body: { lease_token: lease, ...(error !== undefined ? { error } : {}) },
      ...(signal ? { signal } : {}),
    });
  }
}
