// The server-side Hub bridge: one Hub binding per eligible Roam session, owned for the server's life (never by a
// session's worker). It registers the session in its room, keeps its title and busy status in step, places incoming
// messages in the session's main conversation through SessionControl, and acknowledges a message only after Roam
// accepted that placement. Hub HTTP calls refresh their client from the current SDK connection, so a daemon restart
// with a new port or token needs no re-registration from callers.

import type { AgentEndpoint, HubMessage } from "@agent-hub/core";
import {
  ensureHub,
  type HubConnectionInfo,
  HubClientError,
  HubHttpClient,
  HubWsClient,
} from "@agent-hub/sdk";
import { BACKGROUND_CONTEXT, invalid, type SessionId } from "@earendil-works/pi-roam/v1";
import type { ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { SessionControl } from "@earendil-works/pi-roam/v1/sessions";
import { HUB_AUTHOR_NAME, formatInboundMessage } from "./messages.ts";
import { roamAgentId } from "./peers.ts";
import { roamHubPlugin } from "./plugin.ts";

/** How many message ids one binding remembers as placed (the oldest are forgotten first). */
const MAX_SEEN_IDS = 500;

/** What the bridge needs from the server's own runtime (attached once its routine is live). */
export type RuntimeRef = { readonly value: ServerRuntime };

/** What a bridge may be configured with (defaults: the SDK's environment and `pi-roam` as the agent name). */
export type RoamHubBridgeOptions = {
  readonly hubHome?: string;
  readonly daemonEntry?: string;
  readonly agentName?: string;
  readonly warn?: (message: string) => void;
};

/** One session's live Hub binding. */
export type RoamHubBinding = {
  readonly session: SessionId;
  readonly hubAgentId: string;
  readonly room: string;
  readonly ws: HubWsClient;
  endpoint: AgentEndpoint;
  /** The workspace title last pushed to the Hub (a hub_rename title stands until the workspace title changes). */
  lastWorkspaceTitle: string | undefined;
  status: "idle" | "busy";
  readonly seen: Set<string>;
  http: { readonly key: string; readonly client: HubHttpClient } | undefined;
  closed: boolean;
};

/** Whether `error` is a stale-connection or stale-credential failure worth one refresh-and-retry. */
function isStaleConnection(error: unknown): boolean {
  if (error instanceof HubClientError) return error.code === "UNAUTHORIZED" || error.status === 401;
  return error instanceof TypeError;
}

/** The bridge behind the plugin's server facet (see the file's head). */
export class RoamHubBridge {
  readonly #options: RoamHubBridgeOptions;
  readonly #bindings = new Map<SessionId, RoamHubBinding>();
  readonly #connecting = new Map<SessionId, Promise<RoamHubBinding>>();
  /** Message placements under way, by Hub message id: push and wait share one call (no double placement). */
  readonly #deliveries = new Map<string, Promise<void>>();
  #runtime: RuntimeRef | undefined;
  #disposed = false;
  #kick: (() => void) | undefined;

  constructor(options: RoamHubBridgeOptions = {}) {
    this.#options = options;
  }

  /** Sets the reconciler's wake-up callback (called when settings change). */
  setKick(kick: (() => void) | undefined): void {
    this.#kick = kick;
  }

  /** Asks the reconciler to run now (a settings change, a presence change). */
  kick(): void {
    this.#kick?.();
  }

  /** Attaches the server runtime the bridge acts through (SessionControl runs as the server). */
  attachRuntime(runtime: RuntimeRef): void {
    this.#runtime = runtime;
  }

  /** Logs a warning through the configured sink. */
  warn(message: string): void {
    (this.#options.warn ?? ((line) => console.warn(line)))(message);
  }

  /** The binding of `session`, or a refusal naming that Agent Hub is not on for it. */
  requireBinding(session: SessionId): RoamHubBinding {
    const binding = this.#bindings.get(session);
    if (binding === undefined) {
      throw invalid("args", "agent-hub: Agent Hub is not enabled for this session");
    }
    return binding;
  }

  /** The live binding of `session`, if any. */
  bindingOf(session: SessionId): RoamHubBinding | undefined {
    return this.#bindings.get(session);
  }

  /** The sessions this bridge currently has a binding for. */
  boundSessions(): readonly SessionId[] {
    return [...this.#bindings.keys()];
  }

  #hubOptions(): { readonly hubHome?: string; readonly daemonEntry?: string } {
    return {
      ...(this.#options.hubHome !== undefined ? { hubHome: this.#options.hubHome } : {}),
      ...(this.#options.daemonEntry !== undefined
        ? { daemonEntry: this.#options.daemonEntry }
        : {}),
    };
  }

  /**
   * Makes sure `session` has a binding in `room` (opening one, or replacing a binding to another room). Returns the
   * binding once its WebSocket registered. Serialized per session.
   */
  async ensureBinding(
    session: SessionId,
    profile: { readonly room: string; readonly title?: string },
  ): Promise<RoamHubBinding> {
    if (this.#disposed) throw new Error("agent-hub: the bridge is disposed");
    for (;;) {
      const existing = this.#bindings.get(session);
      if (existing !== undefined && existing.room === profile.room) return existing;
      if (existing !== undefined) await this.stop(session);
      const inflight = this.#connecting.get(session);
      if (inflight !== undefined) {
        const bound = await inflight.catch(() => undefined);
        if (bound !== undefined && bound.room === profile.room) return bound;
        continue;
      }
      const opening = this.#openBinding(session, profile).finally(() => {
        this.#connecting.delete(session);
      });
      this.#connecting.set(session, opening);
      const bound = await opening;
      if (bound.room === profile.room) return bound;
      await this.stop(session);
    }
  }

  async #openBinding(
    session: SessionId,
    profile: { readonly room: string; readonly title?: string },
  ): Promise<RoamHubBinding> {
    const hubAgentId = roamAgentId(session);
    const title = profile.title?.trim();
    const options = {
      ...this.#hubOptions(),
      registration: {
        agentId: hubAgentId,
        room: profile.room,
        name: this.#options.agentName ?? "pi-roam",
        ...(title !== undefined && title.length > 0 ? { title } : {}),
        harness: "pi" as const,
        deliveryMode: "push" as const,
        capabilities: ["code", "push"],
      },
      onMessage: (message: HubMessage) => {
        void this.deliverMessage(session, message).catch((error: unknown) => {
          const detail = error instanceof Error ? error.message : String(error);
          this.warn(
            `agent-hub: failed to deliver message ${message.messageId} to Roam session ${session}: ${detail}`,
          );
        });
      },
    };
    const ws = new HubWsClient(options);
    const endpoint = await ws.connect();
    if (this.#disposed) {
      try {
        await ws.close();
      } catch {
        // Best-effort close of a binding opened during disposal.
      }
      throw new Error("agent-hub: the bridge is disposed");
    }
    const binding: RoamHubBinding = {
      session,
      hubAgentId,
      room: profile.room,
      ws,
      endpoint,
      lastWorkspaceTitle: title !== undefined && title.length > 0 ? title : undefined,
      status: "idle",
      seen: new Set(),
      http: undefined,
      closed: false,
    };
    this.#bindings.set(session, binding);
    return binding;
  }

  /** Closes `session`'s binding: unregisters it from the room and closes its WebSocket. Safe to repeat. */
  async stop(session: SessionId): Promise<void> {
    const inflight = this.#connecting.get(session);
    if (inflight !== undefined) {
      try {
        await inflight;
      } catch {
        // The opening failed; nothing to close.
      }
    }
    const binding = this.#bindings.get(session);
    if (binding === undefined) return;
    this.#bindings.delete(session);
    binding.closed = true;
    try {
      await this.#withHttp(binding, (http) => http.unregisterAgent(binding.hubAgentId));
    } catch {
      // Best-effort unregister; closing the socket also marks the agent offline.
    }
    try {
      await binding.ws.close();
    } catch {
      // Best-effort close.
    }
  }

  /** Stops every binding; the bridge is unusable afterwards. */
  async dispose(): Promise<void> {
    this.#disposed = true;
    const sessions = new Set<SessionId>([...this.#bindings.keys(), ...this.#connecting.keys()]);
    await Promise.all([...sessions].map((session) => this.stop(session)));
  }

  /** Pushes `title` to the Hub when the workspace title differs from the one last pushed. */
  syncTitle(session: SessionId, title: string): void {
    const binding = this.#bindings.get(session);
    if (binding === undefined) return;
    const normalized = title.trim();
    const next = normalized.length > 0 ? normalized : undefined;
    if (binding.lastWorkspaceTitle === next) return;
    binding.lastWorkspaceTitle = next;
    binding.ws.updateProfile({ title: next ?? null });
    const endpoint: AgentEndpoint = { ...binding.endpoint };
    if (next !== undefined) endpoint.title = next;
    else delete endpoint.title;
    binding.endpoint = endpoint;
  }

  /** Pushes idle/busy to the Hub when it changed. */
  syncStatus(session: SessionId, busy: boolean): void {
    const binding = this.#bindings.get(session);
    if (binding === undefined) return;
    const status = busy ? "busy" : "idle";
    if (binding.status === status) return;
    binding.status = status;
    binding.ws.setStatus(status);
  }

  /** Records an endpoint the Hub returned for this binding (a rename or list refresh). */
  syncEndpoint(session: SessionId, endpoint: AgentEndpoint): void {
    const binding = this.#bindings.get(session);
    if (binding !== undefined) binding.endpoint = endpoint;
  }

  /** Runs `fn` with an HTTP client for `binding`, refreshing it from the SDK's current connection when it changed. */
  async #withHttp<T>(binding: RoamHubBinding, fn: (http: HubHttpClient) => Promise<T>): Promise<T> {
    let client: HubHttpClient;
    const connection = binding.ws.hubConnection;
    if (connection !== undefined) {
      client = this.#clientFor(binding, connection);
    } else {
      client = this.#clientFor(binding, await ensureHub(this.#hubOptions()));
    }
    try {
      return await fn(client);
    } catch (error) {
      if (!isStaleConnection(error)) throw error;
      const refreshed = await ensureHub(this.#hubOptions());
      return await fn(this.#clientFor(binding, refreshed));
    }
  }

  /** The HTTP client of `binding` at `connection`, kept while its address and token stay the same. */
  #clientFor(binding: RoamHubBinding, connection: HubConnectionInfo): HubHttpClient {
    const key = `${connection.baseUrl}\n${connection.metadata.token}`;
    if (binding.http?.key !== key) {
      binding.http = {
        key,
        client: new HubHttpClient({
          baseUrl: connection.baseUrl,
          token: connection.metadata.token,
        }),
      };
    }
    return binding.http.client;
  }

  /** Runs a Hub HTTP call as `session`'s binding, refreshing stale credentials once. */
  async http<T>(session: SessionId, fn: (http: HubHttpClient) => Promise<T>): Promise<T> {
    return this.#withHttp(this.requireBinding(session), fn);
  }

  /** Looks up the binding for a direct call from server code (no refusal): `undefined` when not bound. */
  async deliverMessage(session: SessionId, message: HubMessage): Promise<void> {
    const binding = this.#bindings.get(session);
    if (binding === undefined || binding.closed) {
      throw new Error(`agent-hub: no Hub binding for session ${session}`);
    }
    const id = message.messageId;
    const inflight = this.#deliveries.get(id);
    if (inflight !== undefined) return inflight;
    let task: Promise<void>;
    task = (async () => {
      if (!binding.seen.has(id)) {
        await this.#placeInput(session, message);
        binding.seen.add(id);
        if (binding.seen.size > MAX_SEEN_IDS) {
          const oldest = binding.seen.values().next().value;
          if (oldest !== undefined) binding.seen.delete(oldest);
        }
      }
      await this.#ack(binding, id);
    })().finally(() => {
      if (this.#deliveries.get(id) === task) this.#deliveries.delete(id);
    });
    this.#deliveries.set(id, task);
    return task;
  }

  /**
   * Places `message` in session `session`'s main conversation as a plugin input, once per request id. The
   * conversation is left out on purpose (the main one of the moment); Pi Roam scopes the request id's idempotency by
   * conversation, so switching the main conversation before a redelivery can place the message again in the new one.
   */
  async #placeInput(session: SessionId, message: HubMessage): Promise<void> {
    const runtime = this.#runtime;
    if (runtime === undefined) throw new Error("agent-hub: the bridge runtime is not attached");
    await runtime.value.host.root(async (root) => {
      const control = await root.get(SessionControl, { session });
      await control.send(
        {
          text: formatInboundMessage(message),
          author: { kind: "plugin", plugin: roamHubPlugin.name, name: HUB_AUTHOR_NAME },
          requestId: message.messageId,
          whenBusy: "followUp",
        },
        root,
      );
    }, BACKGROUND_CONTEXT);
  }

  /** Acknowledges a placed message; a failure is logged and left for the Hub's redelivery (placement is idempotent). */
  async #ack(binding: RoamHubBinding, messageId: string): Promise<void> {
    try {
      await this.#withHttp(binding, (http) => http.ackMessage(messageId));
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.warn(`agent-hub: could not acknowledge message ${messageId}: ${detail}`);
    }
  }
}

/** The bridge's public shape for callers that only need Hub calls (broker, tests). */
export type BridgeLike = Pick<
  RoamHubBridge,
  "requireBinding" | "bindingOf" | "http" | "deliverMessage" | "syncEndpoint" | "warn"
>;
