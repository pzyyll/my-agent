import { randomUUID } from "node:crypto";
import {
  HUB_WS_CAPABILITY_MULTIPLEX,
  WsServerFrameSchema,
  type AgentEndpoint,
  type HubMessage,
  type PresenceEvent,
  type RegisterAgentRequest,
  type SendMessageRequest,
  type ThreadHaltedEvent,
  type UpdateAgentRequest,
  type WsClientFrame,
  type WsServerFrame,
} from "@agent-hub/core";
import { ensureHub, type EnsureHubOptions, type HubConnectionInfo } from "./discovery.ts";
import { HubClientError } from "./http-client.ts";

const PING_INTERVAL_MS = 15_000;
const RECONNECT_INITIAL_MS = 150;
const RECONNECT_MAX_MS = 3_000;

export type HubMultiplexConnectionState =
  | "disconnected"
  | "connecting"
  | "connected"
  | "reconnecting";

export interface HubMultiplexClientOptions extends EnsureHubOptions {
  resolveHub?: () => Promise<HubConnectionInfo>;
  onStateChange?: (state: HubMultiplexConnectionState) => void;
}

type MessageListener = (message: HubMessage, agent: HubMultiplexAgent) => void;
type PresenceListener = (event: PresenceEvent, agent: HubMultiplexAgent) => void;
type ThreadHaltedListener = (event: ThreadHaltedEvent, agent: HubMultiplexAgent) => void;

export interface HubMultiplexAgentOptions {
  registration: RegisterAgentRequest;
  onMessage?: MessageListener;
  onPresence?: PresenceListener;
  onThreadHalted?: ThreadHaltedListener;
}

interface AgentState {
  readonly client: HubMultiplexClient;
  readonly registration: RegisterAgentRequest;
  readonly onMessage: MessageListener | undefined;
  readonly onPresence: PresenceListener | undefined;
  readonly onThreadHalted: ThreadHaltedListener | undefined;
  handle: HubMultiplexAgent;
  endpoint: AgentEndpoint | undefined;
  currentName: string | undefined;
  currentTitle: string | null | undefined;
  currentStatus: "idle" | "busy";
  active: boolean;
  registered: boolean;
  readonly registerWaiters: Array<{
    resolve: (endpoint: AgentEndpoint) => void;
    reject: (error: Error) => void;
  }>;
  readonly unregisterWaiters: Array<{ resolve: () => void }>;
}

interface PendingSend {
  resolve(message: HubMessage): void;
  reject(error: Error): void;
}

/** One logical Agent Hub endpoint carried by a shared multiplexed WebSocket connection. */
export class HubMultiplexAgent {
  private readonly state: AgentState;

  constructor(state: AgentState) {
    this.state = state;
  }

  get agentId(): string | undefined {
    return this.state.endpoint?.agentId;
  }

  get endpoint(): AgentEndpoint | undefined {
    return this.state.endpoint;
  }

  setStatus(status: "idle" | "busy"): void {
    this.state.currentStatus = status;
    if (this.state.endpoint !== undefined && this.state.client.isConnected()) {
      this.state.client.sendFrame({
        type: "status",
        agentId: this.state.endpoint.agentId,
        status,
      });
    }
  }

  updateProfile(payload: UpdateAgentRequest): void {
    if (payload.name !== undefined) this.state.currentName = payload.name;
    if (payload.title !== undefined) this.state.currentTitle = payload.title;
    if (this.state.endpoint !== undefined && this.state.client.isConnected()) {
      this.state.client.sendFrame({
        type: "update",
        agentId: this.state.endpoint.agentId,
        payload,
      });
    }
  }

  ack(messageId: string): void {
    if (this.state.endpoint !== undefined && this.state.client.isConnected()) {
      this.state.client.sendFrame({
        type: "ack",
        agentId: this.state.endpoint.agentId,
        messageId,
      });
    }
  }

  sendMessage(payload: SendMessageRequest): Promise<HubMessage> {
    const agentId = this.state.endpoint?.agentId;
    if (agentId === undefined || !this.state.client.isConnected()) {
      return Promise.reject(new Error("Hub WebSocket is not connected."));
    }
    return this.state.client.sendAgentMessage(agentId, payload);
  }

  async unregister(): Promise<void> {
    const state = this.state;
    if (!state.active) return;
    state.active = false;
    state.registered = false;
    state.client.removeAgent(state);
    state.client.rejectRegisterWaiters(state, new Error("Hub agent unregistered."));
    const agentId = state.endpoint?.agentId ?? state.registration.agentId;
    if (agentId === undefined || !state.client.isConnected()) return;
    const requestId = `unreg-${randomUUID()}`;
    await new Promise<void>((resolve) => {
      state.unregisterWaiters.push({ resolve });
      state.client.trackUnregister(requestId, state);
      state.client.sendFrame({ type: "unregister", agentId, requestId });
    });
  }
}

/**
 * A WebSocket connection that carries any number of logical Agent Hub endpoints. One socket authenticates once,
 * registers and unregisters agents by id, routes deliveries by `agentId`, and re-registers all active agents after
 * a reconnect. The daemon replays each agent's unacknowledged messages when it attaches the new push sink.
 */
export class HubMultiplexClient {
  private readonly options: HubMultiplexClientOptions;
  private readonly resolveHub: () => Promise<HubConnectionInfo>;
  private readonly handles = new Set<AgentState>();
  private readonly pendingRegisters = new Map<string, AgentState>();
  private readonly pendingUnregisters = new Map<string, AgentState>();
  private readonly pendingSends = new Map<string, PendingSend>();
  private ws: WebSocket | undefined;
  private pingTimer: ReturnType<typeof setInterval> | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private reconnectDelayMs = RECONNECT_INITIAL_MS;
  private closed = false;
  private authenticated = false;
  private everConnected = false;
  private openPromise: Promise<void> | undefined;
  private connection: HubConnectionInfo | undefined;

  constructor(options: HubMultiplexClientOptions = {}) {
    this.options = options;
    this.resolveHub = options.resolveHub ?? (() => ensureHub(options));
  }

  get hubConnection(): HubConnectionInfo | undefined {
    return this.connection;
  }

  isConnected(): boolean {
    return this.authenticated && this.ws?.readyState === WebSocket.OPEN;
  }

  async register(options: HubMultiplexAgentOptions): Promise<HubMultiplexAgent> {
    if (this.closed) throw new Error("Hub multiplex client is closed.");
    await this.ensureOpen();
    const state: AgentState = {
      client: this,
      registration: options.registration,
      onMessage: options.onMessage,
      onPresence: options.onPresence,
      onThreadHalted: options.onThreadHalted,
      handle: undefined as unknown as HubMultiplexAgent,
      endpoint: undefined,
      currentName: options.registration.name,
      currentTitle: options.registration.title,
      currentStatus: "idle",
      active: true,
      registered: false,
      registerWaiters: [],
      unregisterWaiters: [],
    };
    const handle = new HubMultiplexAgent(state);
    state.handle = handle;
    this.handles.add(state);
    try {
      await new Promise<AgentEndpoint>((resolve, reject) => {
        state.registerWaiters.push({ resolve, reject });
        this.sendRegister(state);
      });
    } catch (error) {
      state.active = false;
      this.handles.delete(state);
      throw error;
    }
    return handle;
  }

  sendAgentMessage(agentId: string, payload: SendMessageRequest): Promise<HubMessage> {
    const requestId = `req-${randomUUID()}`;
    if (!this.isConnected()) {
      return Promise.reject(new Error("Hub WebSocket is not connected."));
    }
    return new Promise<HubMessage>((resolve, reject) => {
      this.pendingSends.set(requestId, { resolve, reject });
      this.sendFrame({ type: "send", requestId, agentId, payload });
    });
  }

  /** @internal */
  sendFrame(frame: WsClientFrame): void {
    if (this.ws !== undefined && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(frame));
    }
  }

  /** @internal */
  trackUnregister(requestId: string, state: AgentState): void {
    this.pendingUnregisters.set(requestId, state);
  }

  /** @internal */
  removeAgent(state: AgentState): void {
    this.handles.delete(state);
  }

  /** @internal */
  rejectRegisterWaiters(state: AgentState, error: Error): void {
    for (const waiter of state.registerWaiters.splice(0)) waiter.reject(error);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.stopPing();
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    const error = new Error("Hub multiplex client closed.");
    this.rejectPendingSends(error);
    for (const state of this.handles) {
      state.registered = false;
      this.rejectRegisterWaiters(state, error);
      for (const waiter of state.unregisterWaiters.splice(0)) waiter.resolve();
    }
    for (const state of this.pendingUnregisters.values()) {
      for (const waiter of state.unregisterWaiters.splice(0)) waiter.resolve();
    }
    this.handles.clear();
    this.pendingRegisters.clear();
    this.pendingUnregisters.clear();
    this.authenticated = false;
    const ws = this.ws;
    this.ws = undefined;
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      await new Promise<void>((resolve) => {
        ws.addEventListener("close", () => resolve(), { once: true });
        ws.close(1000, "Client closing");
      });
    }
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.options.onStateChange?.("disconnected");
  }

  private async ensureOpen(): Promise<void> {
    if (this.closed) throw new Error("Hub multiplex client is closed.");
    if (this.isConnected()) return;
    if (this.openPromise === undefined) {
      const initial = !this.everConnected;
      this.openPromise = this.openOnce(initial).finally(() => {
        this.openPromise = undefined;
      });
    }
    return this.openPromise;
  }

  private openOnce(initial: boolean): Promise<void> {
    this.options.onStateChange?.(initial ? "connecting" : "reconnecting");
    return new Promise<void>((resolve, reject) => {
      void this.resolveHub().then(
        (info) => {
          this.connection = info;
          if (this.closed) {
            reject(new Error("Hub multiplex client closed."));
            return;
          }
          this.openSocket(info, resolve, reject);
        },
        (error: unknown) => reject(error instanceof Error ? error : new Error(String(error))),
      );
    });
  }

  private openSocket(
    info: HubConnectionInfo,
    resolveOpen: () => void,
    rejectOpen: (error: Error) => void,
  ): void {
    let settled = false;
    const finishResolve = () => {
      if (settled) return;
      settled = true;
      resolveOpen();
    };
    const finishReject = (error: Error) => {
      if (settled) return;
      settled = true;
      rejectOpen(error);
    };
    const ws = new WebSocket(info.wsUrl);
    this.ws = ws;

    ws.addEventListener("open", () => {
      this.sendFrame({
        type: "auth",
        token: info.metadata.token,
        capabilities: [HUB_WS_CAPABILITY_MULTIPLEX],
      });
    });

    ws.addEventListener("message", (event) => {
      let rawJson: unknown;
      try {
        rawJson = JSON.parse(String(event.data));
      } catch {
        return;
      }
      const parsed = WsServerFrameSchema.safeParse(rawJson);
      if (!parsed.success) return;
      this.handleFrame(parsed.data, ws, finishResolve, finishReject);
    });

    ws.addEventListener("error", () => {
      if (!settled) {
        finishReject(new Error(`Failed to connect to agent-hub WebSocket at ${info.wsUrl}`));
      }
    });

    ws.addEventListener("close", () => {
      this.stopPing();
      if (this.ws === ws) this.ws = undefined;
      this.authenticated = false;
      const error = new Error("WebSocket connection closed.");
      this.rejectPendingSends(error);
      for (const state of this.handles) {
        state.registered = false;
        this.rejectRegisterWaiters(state, error);
      }
      this.pendingRegisters.clear();
      this.resolvePendingUnregisters();
      if (!settled) {
        finishReject(new Error("WebSocket closed before authentication completed."));
      }
      if (!this.closed) {
        this.scheduleReconnect();
      } else {
        this.options.onStateChange?.("disconnected");
      }
    });
  }

  private handleFrame(
    frame: WsServerFrame,
    ws: WebSocket,
    finishResolve: () => void,
    finishReject: (error: Error) => void,
  ): void {
    switch (frame.type) {
      case "auth.ok": {
        if (!frame.capabilities?.includes(HUB_WS_CAPABILITY_MULTIPLEX)) {
          finishReject(
            new Error("agent-hub daemon does not support multiplexed WebSocket connections."),
          );
          ws.close();
          return;
        }
        this.authenticated = true;
        this.everConnected = true;
        this.reconnectDelayMs = RECONNECT_INITIAL_MS;
        if (this.reconnectTimer !== undefined) {
          clearTimeout(this.reconnectTimer);
          this.reconnectTimer = undefined;
        }
        this.startPing();
        this.options.onStateChange?.("connected");
        for (const state of this.handles) {
          if (state.active) this.sendRegister(state);
        }
        finishResolve();
        return;
      }
      case "auth.error":
        finishReject(new HubClientError("UNAUTHORIZED", 401, frame.message));
        ws.close();
        return;
      case "registered": {
        const state =
          (frame.requestId !== undefined
            ? this.pendingRegisters.get(frame.requestId)
            : undefined) ?? this.findByAgentId(frame.agent.agentId);
        if (frame.requestId !== undefined) this.pendingRegisters.delete(frame.requestId);
        if (state === undefined || !state.active) return;
        state.endpoint = frame.agent;
        state.registered = true;
        state.currentName = frame.agent.name;
        state.currentTitle = frame.agent.title ?? null;
        if (state.currentStatus !== "idle") {
          this.sendFrame({
            type: "status",
            agentId: frame.agent.agentId,
            status: state.currentStatus,
          });
        }
        for (const waiter of state.registerWaiters.splice(0)) waiter.resolve(frame.agent);
        return;
      }
      case "unregistered": {
        const state =
          frame.requestId !== undefined ? this.pendingUnregisters.get(frame.requestId) : undefined;
        if (frame.requestId !== undefined) this.pendingUnregisters.delete(frame.requestId);
        if (state !== undefined) {
          for (const waiter of state.unregisterWaiters.splice(0)) waiter.resolve();
        }
        return;
      }
      case "agent.updated": {
        const state = this.findByAgentId(frame.agent.agentId);
        if (state === undefined) return;
        state.endpoint = frame.agent;
        state.currentName = frame.agent.name;
        state.currentTitle = frame.agent.title ?? null;
        return;
      }
      case "message.deliver": {
        const state =
          (frame.agentId !== undefined ? this.findByAgentId(frame.agentId) : undefined) ??
          this.findByAgentId(frame.message.toAgentId) ??
          (this.handles.size === 1 ? [...this.handles][0] : undefined);
        if (state?.active) state.onMessage?.(frame.message, state.handle);
        return;
      }
      case "message.sent": {
        if (frame.requestId === undefined) return;
        const pending = this.pendingSends.get(frame.requestId);
        if (pending === undefined) return;
        this.pendingSends.delete(frame.requestId);
        pending.resolve(frame.message);
        return;
      }
      case "message.error": {
        if (frame.requestId === undefined) return;
        const pending = this.pendingSends.get(frame.requestId);
        if (pending === undefined) return;
        this.pendingSends.delete(frame.requestId);
        pending.reject(new HubClientError(frame.code, 400, frame.message, frame.details));
        return;
      }
      case "presence.update": {
        if (frame.agentId !== undefined) {
          const state = this.findByAgentId(frame.agentId);
          if (state?.active) state.onPresence?.(frame.event, state.handle);
          return;
        }
        for (const state of this.handles) {
          if (state.active) state.onPresence?.(frame.event, state.handle);
        }
        return;
      }
      case "thread.halted": {
        if (frame.agentId !== undefined) {
          const state = this.findByAgentId(frame.agentId);
          if (state?.active) state.onThreadHalted?.(frame.event, state.handle);
          return;
        }
        for (const state of this.handles) {
          if (state.active) state.onThreadHalted?.(frame.event, state.handle);
        }
        return;
      }
      case "pong":
        return;
    }
  }

  private sendRegister(state: AgentState): void {
    if (!this.isConnected() || !state.active) return;
    const requestId = `reg-${randomUUID()}`;
    this.pendingRegisters.set(requestId, state);
    this.sendFrame({
      type: "register",
      requestId,
      payload: this.registrationPayload(state),
    });
  }

  private registrationPayload(state: AgentState): RegisterAgentRequest {
    const { title: _ignoredTitle, ...base } = state.registration;
    const effectiveTitle = state.currentTitle === null ? undefined : state.currentTitle;
    const agentId = state.endpoint?.agentId ?? state.registration.agentId;
    return {
      ...base,
      ...(state.currentName !== undefined ? { name: state.currentName } : {}),
      ...(effectiveTitle !== undefined ? { title: effectiveTitle } : {}),
      ...(agentId !== undefined ? { agentId } : {}),
    };
  }

  private findByAgentId(agentId: string): AgentState | undefined {
    for (const state of this.handles) {
      if (state.endpoint?.agentId === agentId) return state;
    }
    return undefined;
  }

  private resolvePendingUnregisters(): void {
    const states = new Set(this.pendingUnregisters.values());
    this.pendingUnregisters.clear();
    for (const state of states) {
      for (const waiter of state.unregisterWaiters.splice(0)) waiter.resolve();
    }
  }

  private rejectPendingSends(error: Error): void {
    for (const [, pending] of this.pendingSends) pending.reject(error);
    this.pendingSends.clear();
  }

  private startPing(): void {
    this.stopPing();
    this.pingTimer = setInterval(() => {
      this.sendFrame({ type: "ping", ts: Date.now() });
    }, PING_INTERVAL_MS);
    if (typeof this.pingTimer === "object" && "unref" in this.pingTimer) {
      this.pingTimer.unref();
    }
  }

  private stopPing(): void {
    if (this.pingTimer !== undefined) {
      clearInterval(this.pingTimer);
      this.pingTimer = undefined;
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer !== undefined || this.closed) return;
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, RECONNECT_MAX_MS);
    this.options.onStateChange?.("reconnecting");
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this.closed) return;
      this.ensureOpen().catch(() => {
        if (!this.closed) this.scheduleReconnect();
      });
    }, delay);
    if (typeof this.reconnectTimer === "object" && "unref" in this.reconnectTimer) {
      this.reconnectTimer.unref();
    }
  }
}
