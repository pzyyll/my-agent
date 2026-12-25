import type {
  AgentEndpoint,
  HubMessage,
  PresenceEvent,
  RegisterAgentRequest,
  SendMessageRequest,
  ThreadHaltedEvent,
  UpdateAgentRequest,
} from "@agent-hub/core";
import type { EnsureHubOptions, HubConnectionInfo } from "./discovery.ts";
import {
  HubMultiplexClient,
  type HubMultiplexAgent,
  type HubMultiplexAgentOptions,
  type HubMultiplexConnectionState,
} from "./multiplex-client.ts";

export type WsConnectionState = HubMultiplexConnectionState;

export interface HubWsClientOptions extends EnsureHubOptions {
  registration: RegisterAgentRequest;
  resolveHub?: () => Promise<HubConnectionInfo>;
  onMessage?: (message: HubMessage) => void;
  onPresence?: (event: PresenceEvent) => void;
  onThreadHalted?: (event: ThreadHaltedEvent) => void;
  onStateChange?: (state: WsConnectionState) => void;
}

/**
 * One logical Agent Hub endpoint over a private multiplexed WebSocket. Kept for single-agent callers; multi-agent
 * hosts use `HubMultiplexClient` directly so all logical agents share one connection.
 */
export class HubWsClient {
  private readonly options: HubWsClientOptions;
  private readonly client: HubMultiplexClient;
  private handle: HubMultiplexAgent | undefined;

  constructor(options: HubWsClientOptions) {
    this.options = options;
    this.client = new HubMultiplexClient(options);
  }

  get agent(): AgentEndpoint | undefined {
    return this.handle?.endpoint;
  }

  get hubConnection(): HubConnectionInfo | undefined {
    return this.client.hubConnection;
  }

  async connect(): Promise<AgentEndpoint> {
    if (this.handle === undefined) {
      const registrationOptions: HubMultiplexAgentOptions = {
        registration: this.options.registration,
        ...(this.options.onMessage !== undefined
          ? { onMessage: (message) => this.options.onMessage?.(message) }
          : {}),
        ...(this.options.onPresence !== undefined
          ? { onPresence: (event) => this.options.onPresence?.(event) }
          : {}),
        ...(this.options.onThreadHalted !== undefined
          ? { onThreadHalted: (event) => this.options.onThreadHalted?.(event) }
          : {}),
      };
      this.handle = await this.client.register(registrationOptions);
    }
    const endpoint = this.handle.endpoint;
    if (endpoint === undefined)
      throw new Error("Hub WebSocket registration did not return an endpoint.");
    return endpoint;
  }

  setStatus(status: "idle" | "busy"): void {
    this.handle?.setStatus(status);
  }

  updateProfile(payload: UpdateAgentRequest): void {
    this.handle?.updateProfile(payload);
  }

  ack(messageId: string): void {
    this.handle?.ack(messageId);
  }

  sendMessage(payload: SendMessageRequest): Promise<HubMessage> {
    if (this.handle === undefined) {
      return Promise.reject(new Error("Hub WebSocket is not connected."));
    }
    return this.handle.sendMessage(payload);
  }

  async close(): Promise<void> {
    await this.client.close();
  }
}
