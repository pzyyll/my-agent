// Minimal typed HTTP client for the Event Center V0.1 OpenAPI surface (fetch + Bearer API keys).
export type EventCenterOptions = { baseUrl: string; apiKey?: string; fetch?: typeof fetch };
export class EventCenterError extends Error {
  readonly status: number;
  readonly problem: { title?: string; detail?: string; type?: string };
  constructor(status: number, problem: { title?: string; detail?: string; type?: string }, message?: string) {
    super(message ?? problem.detail ?? problem.title ?? `HTTP ${status}`);
    this.status = status;
    this.problem = problem;
  }
}
export class EventCenterClient {
  private readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly fetchImpl: typeof fetch;
  constructor(options: EventCenterOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.apiKey = options.apiKey;
    this.fetchImpl = options.fetch ?? fetch;
  }
  async request<T>(method: string, path: string, body?: unknown, init: RequestInit = {}): Promise<T> {
    const headers: Record<string, string> = { ...(init.headers as Record<string, string> | undefined) };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const res = await this.fetchImpl(this.baseUrl + path, { ...init, method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    if (res.status === 204) return undefined as T;
    const text = await res.text();
    let data: any = undefined;
    try { data = text ? JSON.parse(text) : undefined; } catch { data = undefined; }
    if (!res.ok) throw new EventCenterError(res.status, data ?? {}, typeof data?.detail === "string" ? data.detail : undefined);
    return data as T;
  }
  get<T>(path: string, init?: RequestInit) { return this.request<T>("GET", path, undefined, init); }
  post<T>(path: string, body?: unknown, init?: RequestInit) { return this.request<T>("POST", path, body, init); }
  patch<T>(path: string, body?: unknown, init?: RequestInit) { return this.request<T>("PATCH", path, body, init); }
  delete<T>(path: string, init?: RequestInit) { return this.request<T>("DELETE", path, undefined, init); }

  listConsumers(query = "") { return this.get<any>(`/api/v1/consumers${query}`); }
  createConsumer(input: { name: string }) { return this.post<any>("/api/v1/consumers", input); }
  createConsumerKey(id: string, input: { name: string }) { return this.post<any>(`/api/v1/consumers/${encodeURIComponent(id)}/keys`, input); }
  listSources(query = "") { return this.get<any>(`/api/v1/sources${query}`); }
  createSource(input: Record<string, unknown>, idempotencyKey?: string) {
    return this.request<any>("POST", "/api/v1/sources", input, idempotencyKey ? { headers: { "Idempotency-Key": idempotencyKey } } : {});
  }
  getSource(id: string) { return this.get<any>(`/api/v1/sources/${encodeURIComponent(id)}`); }
  patchSource(id: string, input: Record<string, unknown>) { return this.patch<any>(`/api/v1/sources/${encodeURIComponent(id)}`, input); }
  listSubscriptions(query = "") { return this.get<any>(`/api/v1/subscriptions${query}`); }
  createSubscription(input: Record<string, unknown>) { return this.post<any>("/api/v1/subscriptions", input); }
  rotateWebhookSecret(id: string) { return this.post<any>(`/api/v1/sources/${encodeURIComponent(id)}/webhook/rotate-secret`, {}); }
  deleteSubscription(id: string) { return this.delete<void>(`/api/v1/subscriptions/${encodeURIComponent(id)}`); }
  listEvents(query = "") { return this.get<any>(`/api/v1/events${query}`); }
  claim(input: { limit?: number; wait_seconds?: number }, signal?: AbortSignal) {
    return this.post<any>("/api/v1/deliveries/claim", input, signal ? { signal } : {});
  }
  ack(deliveryId: string, leaseToken: string) { return this.post<any>(`/api/v1/deliveries/${encodeURIComponent(deliveryId)}/ack`, { lease_token: leaseToken }); }
  nack(deliveryId: string, leaseToken: string, error?: string) { return this.post<any>(`/api/v1/deliveries/${encodeURIComponent(deliveryId)}/nack`, { lease_token: leaseToken, ...(error ? { error } : {}) }); }
  replay(deliveryId: string) { return this.post<any>(`/api/v1/deliveries/${encodeURIComponent(deliveryId)}/replay`); }
}
export interface ClaimedDelivery {
  delivery_id: string; lease_token: string; lease_expires_at: string;
  event: { id: string; type: string; source_id: string; external_id: string; subject?: string; payload: Record<string, unknown>; occurred_at: string; received_at: string; cloudevent: Record<string, unknown> };
}
