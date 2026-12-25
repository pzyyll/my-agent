import { randomUUID } from "node:crypto";
import {
  WsServerFrameSchema,
  type AgentEndpoint,
  type HubMessage,
  type PresenceEvent,
  type RegisterAgentRequest,
  type SendMessageRequest,
  type ThreadHaltedEvent,
  type UpdateAgentRequest,
  type WsClientFrame,
} from "@agent-hub/core";
import { ensureHub, type EnsureHubOptions, type HubConnectionInfo } from "./discovery.ts";
import { HubClientError } from "./http-client.ts";

const PING_INTERVAL_MS = 15_000;
const RECONNECT_INITIAL_MS = 150;
const RECONNECT_MAX_MS = 3_000;

export type WsConnectionState = "disconnected" | "connecting" | "connected" | "reconnecting";

export interface HubWsClientOptions extends EnsureHubOptions {
  registration: RegisterAgentRequest;
  resolveHub?: () => Promise<HubConnectionInfo>;
  onMessage?: (message: HubMessage) => void;
  onPresence?: (event: PresenceEvent) => void;
  onThreadHalted?: (event: ThreadHaltedEvent) => void;
  onStateChange?: (state: WsConnectionState) => void;
}

interface PendingSend {
  resolve(message: HubMessage): void;
  reject(error: Error): void;
}

export class HubWsClient {
  private readonly options: HubWsClientOptions;
  private readonly resolveHub: () => Promise<HubConnectionInfo>;
  private readonly pendingSends = new Map<string, PendingSend>();
  private ws: WebSocket | undefined;
  private pingTimer: ReturnType<typeof setInterval> | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private reconnectDelayMs = RECONNECT_INITIAL_MS;
  private closed = false;
  private currentStatus: "idle" | "busy" = "idle";
  private currentName: string | undefined;
  private currentTitle: string | null | undefined;
  private endpoint: AgentEndpoint | undefined;
  private connection: HubConnectionInfo | undefined;

  constructor(options: HubWsClientOptions) {
    this.options = options;
    this.currentName = options.registration.name;
    this.currentTitle = options.registration.title;
    this.resolveHub = options.resolveHub ?? (() => ensureHub(options));
  }

  get agent(): AgentEndpoint | undefined {
    return this.endpoint;
  }

  get hubConnection(): HubConnectionInfo | undefined {
    return this.connection;
  }

  async connect(): Promise<AgentEndpoint> {
    this.closed = false;
    return this.openOnce(true);
  }

  private async openOnce(initial: boolean): Promise<AgentEndpoint> {
    this.options.onStateChange?.(initial ? "connecting" : "reconnecting");
    const info = await this.resolveHub();
    this.connection = info;

    return new Promise<AgentEndpoint>((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(info.wsUrl);
      this.ws = ws;

      const finishResolve = (agent: AgentEndpoint) => {
        if (settled) return;
        settled = true;
        resolve(agent);
      };
      const finishReject = (error: Error) => {
        if (settled) return;
        settled = true;
        reject(error);
      };

      const sendFrame = (frame: WsClientFrame) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify(frame));
        }
      };

      ws.addEventListener("open", () => {
        sendFrame({ type: "auth", token: info.metadata.token });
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
        const frame = parsed.data;

        switch (frame.type) {
          case "auth.ok": {
            const { title: _ignoredTitle, ...baseRegistration } = this.options.registration;
            const effectiveTitle = this.currentTitle === null ? undefined : this.currentTitle;
            const registration: RegisterAgentRequest = {
              ...baseRegistration,
              ...(this.currentName !== undefined ? { name: this.currentName } : {}),
              ...(effectiveTitle !== undefined ? { title: effectiveTitle } : {}),
              ...(this.endpoint?.agentId
                ? { agentId: this.endpoint.agentId }
                : this.options.registration.agentId
                  ? { agentId: this.options.registration.agentId }
                  : {}),
            };
            sendFrame({ type: "register", payload: registration });
            break;
          }
          case "auth.error":
            finishReject(new HubClientError("UNAUTHORIZED", 401, frame.message));
            ws.close();
            break;
          case "registered":
            this.endpoint = frame.agent;
            this.currentName = frame.agent.name;
            this.currentTitle = frame.agent.title ?? null;
            this.reconnectDelayMs = RECONNECT_INITIAL_MS;
            this.startPing();
            if (this.currentStatus !== "idle") {
              sendFrame({ type: "status", status: this.currentStatus });
            }
            this.options.onStateChange?.("connected");
            finishResolve(frame.agent);
            break;
          case "agent.updated":
            this.endpoint = frame.agent;
            this.currentName = frame.agent.name;
            this.currentTitle = frame.agent.title ?? null;
            break;
          case "message.deliver":
            this.options.onMessage?.(frame.message);
            break;
          case "message.sent": {
            if (frame.requestId) {
              const pending = this.pendingSends.get(frame.requestId);
              if (pending) {
                this.pendingSends.delete(frame.requestId);
                pending.resolve(frame.message);
              }
            }
            break;
          }
          case "message.error": {
            if (frame.requestId) {
              const pending = this.pendingSends.get(frame.requestId);
              if (pending) {
                this.pendingSends.delete(frame.requestId);
                pending.reject(new HubClientError(frame.code, 400, frame.message, frame.details));
              }
            }
            break;
          }
          case "presence.update":
            this.options.onPresence?.(frame.event);
            break;
          case "thread.halted":
            this.options.onThreadHalted?.(frame.event);
            break;
          case "pong":
            break;
        }
      });

      ws.addEventListener("error", () => {
        if (!settled) {
          finishReject(new Error(`Failed to connect to agent-hub WebSocket at ${info.wsUrl}`));
        }
      });

      ws.addEventListener("close", () => {
        this.stopPing();
        if (this.ws === ws) {
          this.ws = undefined;
        }
        this.rejectPendingSends(new Error("WebSocket connection closed."));
        if (!settled) {
          finishReject(new Error("WebSocket closed before registration completed."));
        }
        if (!this.closed) {
          this.scheduleReconnect();
        } else {
          this.options.onStateChange?.("disconnected");
        }
      });
    });
  }

  setStatus(status: "idle" | "busy"): void {
    this.currentStatus = status;
    this.sendRaw({ type: "status", status });
  }

  updateProfile(payload: UpdateAgentRequest): void {
    if (payload.name !== undefined) {
      this.currentName = payload.name;
    }
    if (payload.title !== undefined) {
      this.currentTitle = payload.title;
    }
    this.sendRaw({ type: "update", payload });
  }

  ack(messageId: string): void {
    this.sendRaw({ type: "ack", messageId });
  }

  sendMessage(payload: SendMessageRequest): Promise<HubMessage> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("Hub WebSocket is not connected."));
    }
    const requestId = `req-${randomUUID()}`;
    return new Promise<HubMessage>((resolve, reject) => {
      this.pendingSends.set(requestId, { resolve, reject });
      this.sendRaw({ type: "send", requestId, payload });
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    this.stopPing();
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.rejectPendingSends(new Error("Hub WebSocket client closed."));
    const ws = this.ws;
    this.ws = undefined;
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      await new Promise<void>((resolve) => {
        ws.addEventListener("close", () => resolve(), { once: true });
        ws.close(1000, "Client closing");
      });
    }
    this.options.onStateChange?.("disconnected");
  }

  private sendRaw(frame: WsClientFrame): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(frame));
    }
  }

  private startPing(): void {
    this.stopPing();
    this.pingTimer = setInterval(() => {
      this.sendRaw({ type: "ping", ts: Date.now() });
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

  private rejectPendingSends(error: Error): void {
    for (const [, pending] of this.pendingSends) {
      pending.reject(error);
    }
    this.pendingSends.clear();
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer !== undefined || this.closed) return;
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, RECONNECT_MAX_MS);
    this.options.onStateChange?.("reconnecting");
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this.closed) return;
      this.openOnce(false).catch(() => {
        if (!this.closed) {
          this.scheduleReconnect();
        }
      });
    }, delay);
    if (typeof this.reconnectTimer === "object" && "unref" in this.reconnectTimer) {
      this.reconnectTimer.unref();
    }
  }
}
