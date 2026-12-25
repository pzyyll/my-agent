import type { Agent, AgentStatus } from "@deepseek-ai/dsh-agent";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { normalizeRoomId, type AgentEndpoint, type HubMessage } from "@agent-hub/core";
import { HubHttpClient, HubMultiplexClient, type HubMultiplexAgent } from "@agent-hub/sdk";
import { formatInboundMessage } from "./format.ts";

const MAX_SEEN_IDS = 500;

export interface DshHubBridgeConfig {
  hubHome?: string;
  daemonEntry?: string;
  agentName?: string;
  readTitle?: (agent: Agent) => string | undefined;
  warn?: (message: string) => void;
}

export interface AgentBinding {
  readonly dshAgentId: string;
  readonly hubAgentId: string;
  readonly room: string;
  endpoint: AgentEndpoint;
  readonly http: HubHttpClient;
  readonly agent: HubMultiplexAgent;
}

function isEligibleAgent(agent: Agent): string | null {
  const header = agent.session.header;
  if (header.origin === "subagent") return null;
  const cwd = header.cwd;
  if (!cwd || cwd.trim().length === 0) return null;
  return cwd;
}

export class DshHubBridge {
  private readonly config: DshHubBridgeConfig;
  private readonly bindings = new Map<string, AgentBinding>();
  private readonly connecting = new Map<string, Promise<AgentBinding | null>>();
  private readonly seenMessages = new Set<string>();
  private readonly desiredTitles = new Map<string, string | null>();
  private client: HubMultiplexClient | undefined;
  private httpClient: { readonly key: string; readonly client: HubHttpClient } | undefined;
  private readTitleFn: ((agent: Agent) => string | undefined) | undefined;
  private disposed = false;

  constructor(config: DshHubBridgeConfig) {
    this.config = config;
    this.readTitleFn = config.readTitle;
  }

  setTitleReader(
    reader: (agent: Agent) => string | undefined,
    agents: readonly Agent[] = [],
  ): void {
    this.readTitleFn = reader;
    for (const agent of agents) {
      const title = reader(agent);
      if (title !== undefined) {
        this.syncTitle(agent.id, title);
      }
    }
  }

  async attach(agent: Agent): Promise<AgentBinding | null> {
    if (this.disposed) return null;
    const cwd = isEligibleAgent(agent);
    if (!cwd) return null;

    const existing = this.bindings.get(agent.id);
    if (existing) return existing;

    const inflight = this.connecting.get(agent.id);
    if (inflight) return inflight;

    const promise = this.openBinding(agent, cwd).finally(() => {
      this.connecting.delete(agent.id);
    });
    this.connecting.set(agent.id, promise);
    return promise;
  }

  async requireBinding(agent: Agent): Promise<AgentBinding> {
    const binding = await this.attach(agent);
    if (!binding) {
      throw new Error(
        "agent-hub: this session is not eligible for hub collaboration (missing cwd, subagent session, or plugin disposed).",
      );
    }
    return binding;
  }

  syncStatus(agent: Agent, status: AgentStatus): void {
    const binding = this.bindings.get(agent.id);
    if (!binding) return;
    binding.agent.setStatus(status === "running" ? "busy" : "idle");
  }

  syncTitle(dshAgentId: string, title: string | null): void {
    const normalized = title === null ? null : title.trim() || null;
    this.desiredTitles.set(dshAgentId, normalized);
    const binding = this.bindings.get(dshAgentId);
    if (!binding) return;
    const current = binding.endpoint.title ?? null;
    if (normalized === current) return;
    binding.endpoint = {
      ...binding.endpoint,
      ...(normalized !== null ? { title: normalized } : {}),
    };
    if (normalized === null) {
      delete binding.endpoint.title;
    }
    binding.agent.updateProfile({ title: normalized });
  }

  updateEndpoint(dshAgentId: string, endpoint: AgentEndpoint): void {
    const binding = this.bindings.get(dshAgentId);
    if (!binding) return;
    binding.endpoint = endpoint;
    binding.agent.updateProfile({ name: endpoint.name, title: endpoint.title ?? null });
  }

  async detach(dshAgentId: string): Promise<void> {
    const binding = this.bindings.get(dshAgentId);
    if (!binding) return;
    this.bindings.delete(dshAgentId);
    this.desiredTitles.delete(dshAgentId);
    try {
      await binding.agent.unregister();
    } catch {
      // Best-effort unregister on detach; the shared connection still carries its other agents.
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const ids = [...this.bindings.keys()];
    await Promise.all(ids.map((id) => this.detach(id)));
    const client = this.client;
    this.client = undefined;
    this.httpClient = undefined;
    await client?.close();
  }

  private ensureClient(): HubMultiplexClient {
    if (this.client === undefined) {
      this.client = new HubMultiplexClient({
        ...(this.config.hubHome !== undefined ? { hubHome: this.config.hubHome } : {}),
        ...(this.config.daemonEntry !== undefined ? { daemonEntry: this.config.daemonEntry } : {}),
      });
    }
    return this.client;
  }

  private httpForConnection(): HubHttpClient {
    const connection = this.client?.hubConnection;
    if (connection === undefined) throw new Error("Agent Hub is not connected.");
    const key = `${connection.baseUrl}\n${connection.metadata.token}`;
    if (this.httpClient?.key !== key) {
      this.httpClient = {
        key,
        client: new HubHttpClient({
          baseUrl: connection.baseUrl,
          token: connection.metadata.token,
        }),
      };
    }
    return this.httpClient.client;
  }

  private async openBinding(agent: Agent, cwd: string): Promise<AgentBinding | null> {
    const room = normalizeRoomId(cwd);
    const hubAgentId = `dsh-${agent.id}`;
    const desiredTitle = this.desiredTitles.get(agent.id);
    const readTitle = this.readTitleFn?.(agent)?.trim() || undefined;
    const initialTitle = desiredTitle === null ? undefined : (desiredTitle ?? readTitle);
    const client = this.ensureClient();
    const handle = await client.register({
      registration: {
        agentId: hubAgentId,
        room,
        name: this.config.agentName ?? "dsh",
        ...(initialTitle !== undefined ? { title: initialTitle } : {}),
        harness: "dsh",
        deliveryMode: "push",
        capabilities: ["code", "push"],
      },
      onMessage: (message, sender) => {
        this.deliverToAgent(agent, sender, message);
      },
    });
    if (this.disposed) {
      try {
        await handle.unregister();
      } catch {
        // Ignore teardown errors.
      }
      return null;
    }
    const endpoint = handle.endpoint;
    if (endpoint === undefined) throw new Error("Agent Hub did not return a dsh endpoint.");
    const http = () => this.httpForConnection();
    const binding: AgentBinding = {
      dshAgentId: agent.id,
      hubAgentId: endpoint.agentId,
      room,
      endpoint,
      agent: handle,
      get http() {
        return http();
      },
    };
    this.bindings.set(agent.id, binding);
    const pendingTitle = this.desiredTitles.get(agent.id);
    if (pendingTitle !== undefined) this.syncTitle(agent.id, pendingTitle);
    if (agent.status === "running") {
      handle.setStatus("busy");
    }
    return binding;
  }

  private deliverToAgent(agent: Agent, sender: HubMultiplexAgent, message: HubMessage): void {
    if (this.seenMessages.has(message.messageId)) {
      sender.ack(message.messageId);
      return;
    }
    try {
      agent.followup(
        createUserMessage({
          content: [{ type: "text", text: formatInboundMessage(message) }],
          source: {
            kind: "agent-hub",
            form: "relay",
            messageId: message.messageId,
            threadId: message.threadId,
            fromAgentId: message.fromAgentId,
            fromName: message.fromName,
          },
        }),
      );
      this.seenMessages.add(message.messageId);
      if (this.seenMessages.size > MAX_SEEN_IDS) {
        const oldest = this.seenMessages.values().next().value;
        if (oldest !== undefined) {
          this.seenMessages.delete(oldest);
        }
      }
      sender.ack(message.messageId);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.config.warn?.(`agent-hub: failed to deliver message ${message.messageId}: ${detail}`);
    }
  }
}
