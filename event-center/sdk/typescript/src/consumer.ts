// At-least-once consumer loop. Defaults to HTTPS SSE availability hints triggering immediate wait_seconds=0 drains.
// Explicit transport: "long-poll" remains available for compatibility with legacy installations.
import { EventCenterError, type ClaimedDelivery, type ClaimResponse, type Delivery } from "./client.ts";
import { MissingConsumerIdError } from "./errors.ts";
import { StreamRetryableError, StreamUnsupportedError, type AvailabilityEvent, type StreamOptions } from "./stream.ts";

export type EventHandler = (event: ClaimedDelivery["event"], delivery: ClaimedDelivery, signal: AbortSignal) => Promise<void>;
export type ConsumerTransport = "sse" | "long-poll";
export type ConsumerState = "connecting" | "connected" | "reconnecting" | "disconnected";

/** Delivery operations shared by management-key clients and scoped ReceiverClient instances. */
export type ConsumerClient = {
  claim(input: { limit?: number; wait_seconds?: number }, signal?: AbortSignal): Promise<ClaimResponse>;
  ack(deliveryId: string, leaseToken: string, signal?: AbortSignal): Promise<Delivery>;
  nack(deliveryId: string, leaseToken: string, error?: string, signal?: AbortSignal): Promise<Delivery>;
  watchAvailability(signal: AbortSignal, options?: StreamOptions): AsyncIterable<AvailabilityEvent>;
};

export type ConsumerOptions = {
  client: ConsumerClient;
  onEvent: EventHandler;
  limit?: number;
  waitSeconds?: number;
  transport?: ConsumerTransport;
  heartbeatTimeoutMs?: number;
  maxFrameBytes?: number;
  signal?: AbortSignal;
  onError?: (error: unknown) => void;
  onState?: (state: ConsumerState) => void;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  /** test hook: sleep implementation */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
};

export const defaultSleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
  if (signal?.aborted) return resolve();
  const t = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(t); resolve(); }, { once: true });
});

function jitterDelay(ms: number, cap: number): number {
  const bounded = Math.min(Math.max(0, ms), cap);
  return Math.round(bounded * (0.8 + Math.random() * 0.4));
}

export class EventConsumer {
  private readonly opts: ConsumerOptions;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private state?: ConsumerState;
  constructor(opts: ConsumerOptions) {
    this.opts = opts;
    this.sleep = opts.sleep ?? defaultSleep;
  }

  private setState(state: ConsumerState): void {
    if (this.state === state) return;
    this.state = state;
    this.opts.onState?.(state);
  }

  /** Runs until signal aborts (or a fatal auth/unsupported-stream error occurs). Returns when stopped. */
  async run(): Promise<void> {
    if (this.opts.transport === "long-poll") {
      return this.runLongPoll();
    }
    return this.runSSE();
  }

  private async runSSE(): Promise<void> {
    this.setState("connecting");
    const { client, signal } = this.opts;
    const baseBackoff = this.opts.backoffBaseMs ?? 250;
    const maxBackoff = this.opts.backoffMaxMs ?? 30_000;
    const limit = this.opts.limit ?? 10;

    let streamBackoff = baseBackoff;
    let dirty = false;
    let stopFatal = false;
    let drainPromise: Promise<void> | null = null;
    const loopAc = new AbortController();
    const onParentAbort = () => loopAc.abort(signal?.reason);
    if (signal?.aborted) loopAc.abort(signal.reason);
    else signal?.addEventListener("abort", onParentAbort, { once: true });

    const scheduleDrain = () => {
      if (loopAc.signal.aborted || stopFatal) return;
      dirty = true;
      if (drainPromise) return;
      drainPromise = (async () => {
        let claimBackoff = baseBackoff;
        try {
          while (!loopAc.signal.aborted && !stopFatal && dirty) {
            dirty = false;
            let items: ClaimedDelivery[];
            try {
              const response = await client.claim({ limit, wait_seconds: 0 }, loopAc.signal);
              items = response.items ?? [];
              claimBackoff = baseBackoff;
            } catch (error) {
              if (loopAc.signal.aborted) return;
              this.opts.onError?.(error);
              if (
                error instanceof MissingConsumerIdError ||
                (error instanceof EventCenterError && (error.status === 401 || error.status === 403))
              ) {
                stopFatal = true;
                loopAc.abort(error);
                return;
              }
              dirty = true;
              await this.sleep(jitterDelay(claimBackoff, maxBackoff), loopAc.signal);
              claimBackoff = Math.min(claimBackoff * 2, maxBackoff);
              continue;
            }
            await this.processBatch(items, loopAc.signal);
            if (items.length >= limit) {
              dirty = true;
            }
          }
        } finally {
          drainPromise = null;
        }
        if (dirty && !loopAc.signal.aborted && !stopFatal) {
          scheduleDrain();
        }
      })();
    };

    try {
      if (typeof client.watchAvailability !== "function") {
        const err = new StreamUnsupportedError(0, "client does not implement watchAvailability");
        this.opts.onError?.(err);
        return;
      }
      while (!loopAc.signal.aborted && !stopFatal) {
        let sawEvent = false;
        try {
          for await (const ev of client.watchAvailability(loopAc.signal, {
            ...(this.opts.heartbeatTimeoutMs !== undefined ? { heartbeatTimeoutMs: this.opts.heartbeatTimeoutMs } : {}),
            ...(this.opts.maxFrameBytes !== undefined ? { maxFrameBytes: this.opts.maxFrameBytes } : {}),
            onOpen: () => this.setState("connected"),
          })) {
            sawEvent = true;
            streamBackoff = baseBackoff;
            if (ev.event === "delivery.available") {
              scheduleDrain();
            }
          }
          if (loopAc.signal.aborted || stopFatal) break;
          this.setState("reconnecting");
          await this.sleep(jitterDelay(streamBackoff, maxBackoff), loopAc.signal);
          streamBackoff = sawEvent ? baseBackoff : Math.min(streamBackoff * 2, maxBackoff);
        } catch (error) {
          if (loopAc.signal.aborted || stopFatal) break;
          this.opts.onError?.(error);
          if (
            error instanceof MissingConsumerIdError ||
            error instanceof StreamUnsupportedError ||
            (error instanceof EventCenterError && (error.status === 401 || error.status === 403))
          ) {
            stopFatal = true;
            loopAc.abort(error);
            break;
          }
          this.setState("reconnecting");
          const retryAfter = error instanceof StreamRetryableError ? (error.retryAfterMs ?? 0) : 0;
          const waitMs = Math.max(retryAfter, jitterDelay(streamBackoff, maxBackoff));
          await this.sleep(waitMs, loopAc.signal);
          streamBackoff = Math.min(streamBackoff * 2, maxBackoff);
        }
      }
    } finally {
      loopAc.abort();
      signal?.removeEventListener("abort", onParentAbort);
      if (drainPromise) {
        try { await drainPromise; } catch { /* errors already reported via onError */ }
      }
      this.setState("disconnected");
    }
  }

  private async runLongPoll(): Promise<void> {
    this.setState("connecting");
    const { client, signal } = this.opts;
    let backoff = this.opts.backoffBaseMs ?? 250;
    const maxBackoff = this.opts.backoffMaxMs ?? 30_000;
    try {
      while (!signal?.aborted) {
        try {
          const response = await client.claim({ limit: this.opts.limit ?? 10, wait_seconds: this.opts.waitSeconds ?? 30 }, signal);
          backoff = this.opts.backoffBaseMs ?? 250;
          this.setState("connected");
          const items: ClaimedDelivery[] = response.items ?? [];
          await this.processBatch(items, signal);
          if (items.length === 0 && !(this.opts.waitSeconds ?? 30)) await this.sleep(backoff, signal);
        } catch (error) {
          if (signal?.aborted) return;
          this.opts.onError?.(error);
          if (error instanceof MissingConsumerIdError) return;
          this.setState("reconnecting");
          await this.sleep(backoff, signal);
          backoff = Math.min(backoff * 2, maxBackoff);
        }
      }
    } finally {
      this.setState("disconnected");
    }
  }

  private async processBatch(items: ClaimedDelivery[], signal?: AbortSignal): Promise<void> {
    const { client, onEvent } = this.opts;
    for (const item of items) {
      if (signal?.aborted) break;
      try {
        await onEvent(item.event, item, signal ?? new AbortController().signal);
      } catch (error) {
        if (signal?.aborted) break;
        this.opts.onError?.(error);
        try {
          await client.nack(
            item.delivery_id,
            item.lease_token,
            error instanceof Error ? error.message.slice(0, 1000) : "harness refused input",
            signal,
          );
        } catch (nackError) {
          if (signal?.aborted) break;
          this.opts.onError?.(nackError);
        }
        continue;
      }
      await this.ackWithRetry(item, signal);
    }
  }

  /** ACKs an accepted event, retrying transport/5xx failures with backoff. A 4xx means the lease is no longer valid. */
  private async ackWithRetry(item: ClaimedDelivery, signal?: AbortSignal): Promise<void> {
    let delay = this.opts.backoffBaseMs ?? 250;
    const maxDelay = this.opts.backoffMaxMs ?? 30_000;
    for (;;) {
      if (signal?.aborted) return;
      try {
        await this.opts.client.ack(item.delivery_id, item.lease_token, signal);
        return;
      } catch (error) {
        if (signal?.aborted) return;
        if (error instanceof EventCenterError && error.status >= 400 && error.status < 500) {
          this.opts.onError?.(error);
          return;
        }
        this.opts.onError?.(error);
        await this.sleep(delay, signal);
        delay = Math.min(delay * 2, maxDelay);
      }
    }
  }
}
