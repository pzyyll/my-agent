import type { Agent, AgentStatus } from "@deepseek-ai/dsh-agent";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { normalizeRoomId, type AgentEndpoint, type HubMessage } from "@agent-hub/core";
import { ensureHub, HubHttpClient, HubWsClient } from "@agent-hub/sdk";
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
  readonly ws: HubWsClient;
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
    binding.ws.setStatus(status === "running" ? "busy" : "idle");
  }

  syncTitle(dshAgentId: string, title: string | null): void {
    const binding = this.bindings.get(dshAgentId);
    if (!binding) return;
    const normalized = title === null ? null : title.trim() || null;
    const current = binding.endpoint.title ?? null;
    if (normalized === current) return;
    binding.endpoint = {
      ...binding.endpoint,
      ...(normalized !== null ? { title: normalized } : {}),
    };
    if (normalized === null) {
      delete binding.endpoint.title;
    }
    binding.ws.updateProfile({ title: normalized });
  }

  updateEndpoint(dshAgentId: string, endpoint: AgentEndpoint): void {
    const binding = this.bindings.get(dshAgentId);
    if (!binding) return;
    binding.endpoint = endpoint;
    binding.ws.updateProfile({ name: endpoint.name, title: endpoint.title ?? null });
  }

  async detach(dshAgentId: string): Promise<void> {
    const binding = this.bindings.get(dshAgentId);
    if (!binding) return;
    this.bindings.delete(dshAgentId);
    try {
      await binding.http.unregisterAgent(binding.hubAgentId);
    } catch {
      // Best-effort unregister on detach.
    }
    await binding.ws.close();
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const ids = [...this.bindings.keys()];
    await Promise.all(ids.map((id) => this.detach(id)));
  }

  private async openBinding(agent: Agent, cwd: string): Promise<AgentBinding | null> {
    const room = normalizeRoomId(cwd);
    const hubAgentId = `dsh-${agent.id}`;
    const conn = await ensureHub({
      ...(this.config.hubHome !== undefined ? { hubHome: this.config.hubHome } : {}),
      ...(this.config.daemonEntry !== undefined ? { daemonEntry: this.config.daemonEntry } : {}),
    });
    if (this.disposed) return null;

    const initialTitle = this.readTitleFn?.(agent)?.trim() || undefined;
    const http = new HubHttpClient({ baseUrl: conn.baseUrl, token: conn.metadata.token });
    const ws = new HubWsClient({
      ...(this.config.hubHome !== undefined ? { hubHome: this.config.hubHome } : {}),
      ...(this.config.daemonEntry !== undefined ? { daemonEntry: this.config.daemonEntry } : {}),
      registration: {
        agentId: hubAgentId,
        room,
        name: this.config.agentName ?? "dsh",
        ...(initialTitle !== undefined ? { title: initialTitle } : {}),
        harness: "dsh",
        deliveryMode: "push",
        capabilities: ["code", "push"],
      },
      onMessage: (message) => {
        this.deliverToAgent(agent, ws, message);
      },
    });

    const endpoint = await ws.connect();
    if (this.disposed) {
      try {
        await http.unregisterAgent(endpoint.agentId);
      } catch {
        // Ignore teardown errors.
      }
      await ws.close();
      return null;
    }

    const binding: AgentBinding = {
      dshAgentId: agent.id,
      hubAgentId: endpoint.agentId,
      room,
      endpoint,
      http,
      ws,
    };
    this.bindings.set(agent.id, binding);
    if (agent.status === "running") {
      ws.setStatus("busy");
    }
    return binding;
  }

  private deliverToAgent(agent: Agent, ws: HubWsClient, message: HubMessage): void {
    if (this.seenMessages.has(message.messageId)) {
      ws.ack(message.messageId);
      return;
    }
    this.seenMessages.add(message.messageId);
    if (this.seenMessages.size > MAX_SEEN_IDS) {
      const oldest = this.seenMessages.values().next().value;
      if (oldest !== undefined) {
        this.seenMessages.delete(oldest);
      }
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
      ws.ack(message.messageId);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.config.warn?.(`agent-hub: failed to deliver message ${message.messageId}: ${detail}`);
    }
  }
}
