import { EventCenterError, MissingConsumerIdError } from "./errors.ts";

export const DEFAULT_MAX_FRAME_BYTES = 16 * 1024;
export const DEFAULT_HEARTBEAT_TIMEOUT_MS = 45_000;

export type AvailabilityEvent = {
  event: string;
  data: string;
};

export type StreamOptions = {
  maxFrameBytes?: number;
  heartbeatTimeoutMs?: number;
  onOpen?: () => void;
};

export class StreamUnsupportedError extends EventCenterError {
  constructor(status: number, detail: string) {
    super(status, { status, type: "about:blank#unsupported_stream", title: "Stream Unsupported", detail }, detail);
  }
}

export class StreamRetryableError extends EventCenterError {
  readonly retryAfterMs: number | null;
  constructor(status: number, detail: string, retryAfterMs: number | null, problem: Record<string, unknown> = {}) {
    super(status, { status, detail, ...problem }, detail);
    this.retryAfterMs = retryAfterMs;
  }
}

export function parseRetryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    const secs = Number.parseInt(trimmed, 10);
    return Number.isFinite(secs) && secs >= 0 ? secs * 1000 : null;
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - Date.now());
  }
  return null;
}

export function isEventStreamContentType(header: string | null): boolean {
  if (!header) return false;
  const mediaType = header.split(";")[0]?.trim().toLowerCase() ?? "";
  return mediaType === "text/event-stream";
}

function combineSignals(parent: AbortSignal, child: AbortSignal): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController();
  const onParent = () => controller.abort(parent.reason);
  const onChild = () => controller.abort(child.reason);
  if (parent.aborted) {
    controller.abort(parent.reason);
  } else if (child.aborted) {
    controller.abort(child.reason);
  } else {
    parent.addEventListener("abort", onParent, { once: true });
    child.addEventListener("abort", onChild, { once: true });
  }
  return {
    signal: controller.signal,
    dispose: () => {
      parent.removeEventListener("abort", onParent);
      child.removeEventListener("abort", onChild);
    },
  };
}

type EventStreamParams = {
  url: string;
  expectedOrigin: string;
  headers: Record<string, string>;
  fetchImpl: typeof fetch;
  signal: AbortSignal;
  options?: StreamOptions;
  secrets?: readonly string[];
};

function redactStreamText(text: string, secrets: readonly string[] | undefined): string {
  if (!secrets) return text;
  let out = text;
  for (const secret of secrets) {
    if (secret) out = out.split(secret).join("[redacted]");
  }
  return out;
}

function redactStreamValue(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === "string") return redactStreamText(value, secrets);
  if (Array.isArray(value)) return value.map((item) => redactStreamValue(item, secrets));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[redactStreamText(key, secrets)] = redactStreamValue(item, secrets);
    }
    return out;
  }
  return value;
}

function streamOrigin(baseUrl: string): string {
  try {
    return new URL(baseUrl.replace(/\/+$/, "")).origin;
  } catch {
    return "";
  }
}

async function* openEventStream(params: EventStreamParams): AsyncGenerator<AvailabilityEvent, void, void> {
  const maxFrameBytes = params.options?.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
  const heartbeatTimeoutMs = params.options?.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;
  const timeoutAc = new AbortController();
  const { signal, dispose } = combineSignals(params.signal, timeoutAc.signal);

  let timer: ReturnType<typeof setTimeout> | undefined;
  const resetWatchdog = () => {
    if (timer !== undefined) clearTimeout(timer);
    if (heartbeatTimeoutMs > 0) {
      timer = setTimeout(() => {
        timeoutAc.abort(new Error("event-center: SSE heartbeat timed out"));
      }, heartbeatTimeoutMs);
    }
  };

  try {
    resetWatchdog();
    const resp = await params.fetchImpl(params.url, {
      method: "GET",
      headers: params.headers,
      redirect: "manual",
      signal,
    });
    let crossOrigin = false;
    if (resp.url) {
      try {
        crossOrigin = new URL(resp.url).origin !== params.expectedOrigin;
      } catch {
        crossOrigin = true;
      }
    }
    if (resp.redirected || resp.type === "opaqueredirect" || (resp.status >= 300 && resp.status < 400) || crossOrigin) {
      throw new EventCenterError(resp.status, { status: resp.status, detail: "refusing redirect on authenticated SSE stream" });
    }
    if (!resp.ok) {
      const retryAfterMs = parseRetryAfterMs(resp.headers.get("retry-after"));
      let problem: Record<string, unknown> = {};
      let detail = `HTTP ${resp.status}`;
      try {
        const text = await resp.text();
        if (text) {
          const parsed = JSON.parse(text);
          if (parsed && typeof parsed === "object") {
            problem = (params.secrets ? redactStreamValue(parsed, params.secrets) : parsed) as Record<string, unknown>;
            if (typeof problem.detail === "string" && problem.detail) detail = problem.detail;
          }
        }
      } catch {
        // Leave default detail when body is not JSON.
      }
      detail = redactStreamText(detail, params.secrets);
      if (resp.status === 404 || resp.status === 405) {
        throw new StreamUnsupportedError(resp.status, detail);
      }
      if (resp.status === 429 || resp.status >= 500) {
        throw new StreamRetryableError(resp.status, detail, retryAfterMs, problem);
      }
      throw new EventCenterError(resp.status, { status: resp.status, detail, ...problem }, detail);
    }
    if (!isEventStreamContentType(resp.headers.get("content-type"))) {
      try { await resp.body?.cancel(); } catch { /* ignore */ }
      throw new StreamUnsupportedError(resp.status, `unexpected SSE Content-Type: ${resp.headers.get("content-type") ?? "missing"}`);
    }
    if (!resp.body) {
      throw new StreamUnsupportedError(resp.status, "SSE response has no body stream");
    }
    params.options?.onOpen?.();

    const reader = resp.body.getReader();
    const decoder = new TextDecoder("utf-8");
    const encoder = new TextEncoder();
    let buffer = "";
    let frameBytes = 0;
    let eventName = "";
    let dataLines: string[] = [];

    const consumeLine = (rawLine: string): AvailabilityEvent | null => {
      frameBytes += encoder.encode(rawLine).byteLength + 1;
      if (frameBytes > maxFrameBytes) {
        throw new Error(`event-center: SSE frame exceeded ${maxFrameBytes} bytes`);
      }
      if (rawLine === "") {
        frameBytes = 0;
        if (!eventName && dataLines.length === 0) return null;
        const ev: AvailabilityEvent = { event: eventName || "message", data: dataLines.join("\n") };
        eventName = "";
        dataLines = [];
        return ev;
      }
      if (rawLine.startsWith(":")) {
        // Comment heartbeat keeps the connection alive without producing an event.
        return null;
      }
      const colon = rawLine.indexOf(":");
      const field = colon === -1 ? rawLine : rawLine.slice(0, colon);
      let value = colon === -1 ? "" : rawLine.slice(colon + 1);
      if (value.startsWith(" ")) value = value.slice(1);
      if (field === "event") eventName = value;
      else if (field === "data") dataLines.push(value);
      // Intentionally ignore `id:` (SSE IDs are never delivery cursors).
      return null;
    };

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          buffer += decoder.decode();
          break;
        }
        resetWatchdog();
        buffer += decoder.decode(value, { stream: true });

        let idx = 0;
        while (idx < buffer.length) {
          const lf = buffer.indexOf("\n", idx);
          const cr = buffer.indexOf("\r", idx);
          if (lf === -1 && cr === -1) break;
          let end: number;
          let next: number;
          if (cr !== -1 && (lf === -1 || cr < lf)) {
            if (cr === buffer.length - 1) break; // Wait for potential LF in CRLF split across chunks.
            end = cr;
            next = buffer[cr + 1] === "\n" ? cr + 2 : cr + 1;
          } else {
            end = lf;
            next = lf + 1;
          }
          const line = buffer.slice(idx, end);
          idx = next;
          const ev = consumeLine(line);
          if (ev) yield ev;
        }
        if (idx > 0) buffer = buffer.slice(idx);
        if (frameBytes + encoder.encode(buffer).byteLength > maxFrameBytes) {
          throw new Error(`event-center: SSE frame exceeded ${maxFrameBytes} bytes`);
        }
      }
    } finally {
      try { await reader.cancel(); } catch { /* ignore */ }
      reader.releaseLock();
    }
  } catch (error) {
    if (params.signal.aborted && !timeoutAc.signal.aborted) {
      return;
    }
    throw error;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    dispose();
  }
}

export async function* openAvailabilityStream(params: {
  baseUrl: string;
  apiKey?: string;
  consumerId: string;
  fetchImpl: typeof fetch;
  signal: AbortSignal;
  options?: StreamOptions;
}): AsyncGenerator<AvailabilityEvent, void, void> {
  const consumerId = params.consumerId.trim();
  if (!consumerId) throw new MissingConsumerIdError("watchAvailability");
  const baseUrl = params.baseUrl.replace(/\/+$/, "");
  const headers: Record<string, string> = { Accept: "text/event-stream" };
  if (params.apiKey) headers.Authorization = `Bearer ${params.apiKey}`;
  yield* openEventStream({
    url: `${baseUrl}/api/v1/deliveries/stream?consumer_id=${encodeURIComponent(consumerId)}`,
    expectedOrigin: streamOrigin(baseUrl),
    headers,
    fetchImpl: params.fetchImpl,
    signal: params.signal,
    ...(params.options ? { options: params.options } : {}),
    ...(params.apiKey ? { secrets: [params.apiKey] } : {}),
  });
}

export async function* openReceiverStream(params: {
  baseUrl: string;
  token: string;
  fetchImpl: typeof fetch;
  signal: AbortSignal;
  options?: StreamOptions;
}): AsyncGenerator<AvailabilityEvent, void, void> {
  const baseUrl = params.baseUrl.replace(/\/+$/, "");
  const url = new URL(`${baseUrl}/api/v1/receiver/stream`);
  const headers: Record<string, string> = {
    Accept: "text/event-stream",
    Authorization: `Bearer ${params.token}`,
  };
  yield* openEventStream({
    url: url.toString(),
    expectedOrigin: url.origin,
    headers,
    fetchImpl: params.fetchImpl,
    signal: params.signal,
    ...(params.options ? { options: params.options } : {}),
    secrets: [params.token],
  });
}
