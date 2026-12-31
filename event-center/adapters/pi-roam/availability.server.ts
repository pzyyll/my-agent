import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT, type FacetHost, type PiRoamPrincipal, withAbortSignal } from "@earendil-works/pi-roam/v1";
import { ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { EventCenterClient, EventCenterError, StreamRetryableError, StreamUnsupportedError } from "@event-center/sdk";
import { EventCenterAvailability } from "./contract.server.ts";
import type { SettingsService } from "./settings.server.ts";

function sanitizeError(error: unknown): Error {
  const status = error instanceof EventCenterError ? ` (HTTP ${error.status})` : "";
  return new Error(`Event Center availability failed${status}`);
}

type Waiter = {
  after: string;
  resolve: (value: { revision: string }) => void;
  reject: (reason: Error) => void;
  cleanup: () => void;
};

class PluginAvailabilityReader {
  private epoch = randomUUID();
  private counter = 0;
  private hasOpenedOnce = false;
  private fatalError: Error | null = null;
  private running = false;
  private ac: AbortController | null = null;
  private loopPromise: Promise<void> | null = null;
  private readonly waiters = new Set<Waiter>();

  private readonly resolveIdentity: (signal: AbortSignal) => Promise<{ baseUrl: string; apiKey: string; consumerId: string }>;

  constructor(resolveIdentity: PluginAvailabilityReader["resolveIdentity"]) {
    this.resolveIdentity = resolveIdentity;
  }

  private revision(): string {
    return `${this.epoch}:${this.counter}`;
  }

  private notifyAll(): void {
    const rev = this.revision();
    for (const w of [...this.waiters]) {
      if (w.after === "" ? this.counter > 0 : w.after !== rev) {
        this.waiters.delete(w);
        w.cleanup();
        w.resolve({ revision: rev });
      }
    }
  }

  private failAll(err: Error): void {
    this.fatalError = err;
    for (const w of [...this.waiters]) {
      this.waiters.delete(w);
      w.cleanup();
      w.reject(err);
    }
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.fatalError = null;
    const ac = new AbortController();
    this.ac = ac;
    this.loopPromise = this.run(ac.signal);
  }

  stop(): void {
    this.running = false;
    this.ac?.abort();
    this.ac = null;
    for (const w of [...this.waiters]) {
      this.waiters.delete(w);
      w.cleanup();
      w.reject(new Error("Event Center availability stopped"));
    }
  }

  restart(): void {
    const wasRunning = this.running;
    this.ac?.abort();
    this.ac = null;
    this.running = false;
    this.fatalError = null;
    this.epoch = randomUUID();
    this.counter = 0;
    this.hasOpenedOnce = false;
    this.notifyAll();
    if (wasRunning || this.waiters.size > 0) {
      this.start();
    }
  }

  private async run(signal: AbortSignal): Promise<void> {
    let backoffMs = 250;
    const maxBackoffMs = 30_000;
    while (!signal.aborted) {
      let client: EventCenterClient;
      try {
        const { baseUrl, apiKey, consumerId } = await this.resolveIdentity(signal);
        client = new EventCenterClient({ baseUrl, apiKey, consumerId });
      } catch (error) {
        if (signal.aborted) return;
        this.failAll(sanitizeError(error));
        return;
      }
      try {
        for await (const ev of client.watchAvailability(signal, {
          onOpen: () => {
            if (this.hasOpenedOnce) {
              // Rotate epoch only after reconnect succeeds (so 401/403 rejects waiters directly).
              this.epoch = randomUUID();
              this.notifyAll();
            }
            this.hasOpenedOnce = true;
          },
        })) {
          backoffMs = 250;
          if (ev.event === "delivery.available") {
            this.counter++;
            this.notifyAll();
          }
        }
        if (signal.aborted) return;
        await sleep(backoffMs, signal);
        backoffMs = Math.min(backoffMs * 2, maxBackoffMs);
      } catch (error) {
        if (signal.aborted) return;
        const safeErr = sanitizeError(error);
        if (
          error instanceof StreamUnsupportedError ||
          (error instanceof EventCenterError && (error.status === 401 || error.status === 403))
        ) {
          this.failAll(safeErr);
          return;
        }
        const retryAfter = error instanceof StreamRetryableError ? (error.retryAfterMs ?? 0) : 0;
        const waitMs = Math.max(retryAfter, Math.round(backoffMs * (0.8 + Math.random() * 0.4)));
        await sleep(waitMs, signal);
        backoffMs = Math.min(backoffMs * 2, maxBackoffMs);
      }
    }
  }

  waitForChange(after: string, signal?: AbortSignal): Promise<{ revision: string }> {
    // Ensure reader is active before checking revision so no concurrent hint is lost.
    if (!this.running && !this.fatalError) {
      this.start();
    }
    if (this.fatalError) {
      return Promise.reject(this.fatalError);
    }
    const rev = this.revision();
    if (after === "" ? this.counter > 0 : after !== rev) {
      return Promise.resolve({ revision: rev });
    }
    if (signal?.aborted) {
      return Promise.reject(new Error("Event Center availability wait cancelled"));
    }
    return new Promise<{ revision: string }>((resolve, reject) => {
      const onAbort = () => {
        this.waiters.delete(waiter);
        reject(new Error("Event Center availability wait cancelled"));
      };
      const cleanup = () => {
        signal?.removeEventListener("abort", onAbort);
      };
      const waiter: Waiter = { after, resolve, reject, cleanup };
      this.waiters.add(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

export type AvailabilityHub = {
  restartAll(): void;
  closeAll(): void;
};

export function serveAvailability(host: FacetHost<PiRoamPrincipal>, settings: SettingsService): AvailabilityHub {
  const readers = new Map<string, { reader: PluginAvailabilityReader; refs: number }>();

  host.serve(
    EventCenterAvailability,
    ({ plugin }, self) => {
      const runtime = self.registry(ServerRuntime);
      let entry = readers.get(plugin);
      if (!entry) {
        const reader = new PluginAvailabilityReader(async (signal) => {
          const id = await runtime.value.host.root(
            (root) => settings.pluginConsumer(root, plugin),
            withAbortSignal(signal, BACKGROUND_CONTEXT),
          );
          return { baseUrl: id.baseUrl, apiKey: id.apiKey, consumerId: id.consumerId };
        });
        entry = { reader, refs: 0 };
        readers.set(plugin, entry);
      }
      const bound = entry;
      bound.refs++;

      self.open(
        async () => bound,
        async () => {
          bound.refs--;
          if (bound.refs <= 0) {
            bound.reader.stop();
            if (readers.get(plugin) === bound) readers.delete(plugin);
          }
        },
      );

      return {
        waitForChange: ({ after }, ctx) => bound.reader.waitForChange(after, ctx.abortSignal),
      };
    },
    { untraced: true },
  );

  return {
    restartAll() {
      for (const { reader } of readers.values()) reader.restart();
    },
    closeAll() {
      for (const { reader } of readers.values()) reader.stop();
      readers.clear();
    },
  };
}
