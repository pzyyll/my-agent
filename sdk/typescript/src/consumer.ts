// At-least-once consumer loop: claim over HTTPS long polling, hand each event to a Harness adapter, ACK only when the
// adapter accepted the input, NACK on refusal, retry ACK on transport errors (never NACK an accepted event), reconnect
// with exponential backoff on claim transport errors.
import { EventCenterError, type ClaimedDelivery, type EventCenterClient } from "./client.ts";

export type EventHandler = (event: ClaimedDelivery["event"], delivery: ClaimedDelivery, signal: AbortSignal) => Promise<void>;
export type ConsumerOptions = {
  client: EventCenterClient;
  onEvent: EventHandler;
  limit?: number;
  waitSeconds?: number;
  signal?: AbortSignal;
  onError?: (error: unknown) => void;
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

export class EventConsumer {
  private readonly opts: ConsumerOptions;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  constructor(opts: ConsumerOptions) { this.opts = opts; this.sleep = opts.sleep ?? defaultSleep; }

  /** Runs until signal aborts. Returns when stopped. */
  async run(): Promise<void> {
    const { client, onEvent, signal } = this.opts;
    let backoff = this.opts.backoffBaseMs ?? 250;
    const maxBackoff = this.opts.backoffMaxMs ?? 30_000;
    while (!signal?.aborted) {
      try {
        const response = await client.claim({ limit: this.opts.limit ?? 10, wait_seconds: this.opts.waitSeconds ?? 30 }, signal);
        backoff = this.opts.backoffBaseMs ?? 250;
        const items: ClaimedDelivery[] = response.items ?? [];
        for (const item of items) {
          if (signal?.aborted) break;
          // The harness either accepted the input or refused it. A refusal NACKs; once accepted, only ACK retries remain.
          try {
            await onEvent(item.event, item, signal ?? new AbortController().signal);
          } catch (error) {
            this.opts.onError?.(error);
            try { await client.nack(item.delivery_id, item.lease_token, error instanceof Error ? error.message.slice(0, 1000) : "harness refused input"); } catch (nackError) { this.opts.onError?.(nackError); }
            continue;
          }
          await this.ackWithRetry(item, signal);
        }
        if (items.length === 0 && !(this.opts.waitSeconds ?? 30)) await this.sleep(backoff, signal);
      } catch (error) {
        if (signal?.aborted) return;
        this.opts.onError?.(error);
        await this.sleep(backoff, signal);
        backoff = Math.min(backoff * 2, maxBackoff);
      }
    }
  }

  /** ACKs an accepted event, retrying transport/5xx failures with backoff. A 4xx means the lease is no longer valid. */
  private async ackWithRetry(item: ClaimedDelivery, signal?: AbortSignal): Promise<void> {
    let delay = this.opts.backoffBaseMs ?? 250;
    const maxDelay = this.opts.backoffMaxMs ?? 30_000;
    for (;;) {
      if (signal?.aborted) return;
      try {
        await this.opts.client.ack(item.delivery_id, item.lease_token);
        return;
      } catch (error) {
        if (error instanceof EventCenterError && error.status >= 400 && error.status < 500) {
          // Lease expired or already acknowledged elsewhere: retrying cannot help; the event may be redelivered.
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
