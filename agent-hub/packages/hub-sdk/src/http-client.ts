import type {
  AgentEndpoint,
  Blackboard,
  ClaimFilesRequest,
  FileClaim,
  HealthResponse,
  HubErrorCode,
  HubMessage,
  PatchBlackboardRequest,
  RegisterAgentRequest,
  ReleaseFilesRequest,
  SendMessageRequest,
  ThreadInfo,
  UpdateAgentRequest,
} from "@agent-hub/core";
import { HubErrorResponseSchema } from "@agent-hub/core";

export class HubClientError extends Error {
  readonly code: HubErrorCode;
  readonly status: number;
  readonly details: Record<string, unknown> | undefined;

  constructor(
    code: HubErrorCode,
    status: number,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "HubClientError";
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export interface HubHttpClientOptions {
  baseUrl: string;
  token: string;
}

export interface WaitInboxOptions {
  afterSeq?: number;
  threadId?: string;
  unackedOnly?: boolean;
  waitMs?: number;
  signal?: AbortSignal;
}

export class HubHttpClient {
  private readonly baseUrl: string;
  private readonly token: string;

  constructor(options: HubHttpClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.token = options.token;
  }

  private async request<T>(
    method: string,
    pathname: string,
    options: { body?: unknown; signal?: AbortSignal } = {},
  ): Promise<T> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
    };
    const init: RequestInit = {
      method,
      headers,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    };
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(options.body);
    }

    const res = await fetch(`${this.baseUrl}${pathname}`, init);
    const json: unknown = await res.json();
    if (!res.ok) {
      const parsed = HubErrorResponseSchema.safeParse(json);
      if (parsed.success) {
        throw new HubClientError(
          parsed.data.error.code,
          res.status,
          parsed.data.error.message,
          parsed.data.error.details,
        );
      }
      throw new HubClientError(
        "INTERNAL_ERROR",
        res.status,
        `Hub request failed with HTTP ${res.status}`,
      );
    }
    return json as T;
  }

  health(signal?: AbortSignal): Promise<HealthResponse> {
    return this.request<HealthResponse>("GET", "/health", signal ? { signal } : {});
  }

  async shutdown(): Promise<void> {
    await this.request<{ ok: true }>("POST", "/v1/admin/shutdown");
  }

  async registerAgent(payload: RegisterAgentRequest, signal?: AbortSignal): Promise<AgentEndpoint> {
    const res = await this.request<{ agent: AgentEndpoint }>("POST", "/v1/agents/register", {
      body: payload,
      ...(signal ? { signal } : {}),
    });
    return res.agent;
  }

  async updateAgent(
    agentId: string,
    payload: UpdateAgentRequest,
    signal?: AbortSignal,
  ): Promise<AgentEndpoint> {
    const res = await this.request<{ agent: AgentEndpoint }>(
      "PATCH",
      `/v1/agents/${encodeURIComponent(agentId)}`,
      {
        body: payload,
        ...(signal ? { signal } : {}),
      },
    );
    return res.agent;
  }

  async heartbeat(
    agentId: string,
    status?: "idle" | "busy",
    signal?: AbortSignal,
  ): Promise<AgentEndpoint> {
    const res = await this.request<{ agent: AgentEndpoint }>(
      "POST",
      `/v1/agents/${encodeURIComponent(agentId)}/heartbeat`,
      {
        body: status ? { status } : {},
        ...(signal ? { signal } : {}),
      },
    );
    return res.agent;
  }

  async unregisterAgent(agentId: string): Promise<void> {
    await this.request<{ ok: true }>("DELETE", `/v1/agents/${encodeURIComponent(agentId)}`);
  }

  async listAgents(room: string, signal?: AbortSignal): Promise<AgentEndpoint[]> {
    const res = await this.request<{ agents: AgentEndpoint[] }>(
      "GET",
      `/v1/rooms/agents?room=${encodeURIComponent(room)}`,
      signal ? { signal } : {},
    );
    return res.agents;
  }

  async sendMessage(payload: SendMessageRequest, signal?: AbortSignal): Promise<HubMessage> {
    const res = await this.request<{ message: HubMessage }>("POST", "/v1/messages", {
      body: payload,
      ...(signal ? { signal } : {}),
    });
    return res.message;
  }

  async waitInbox(agentId: string, options: WaitInboxOptions = {}): Promise<HubMessage[]> {
    const params = new URLSearchParams();
    if (options.afterSeq !== undefined) params.set("after_seq", String(options.afterSeq));
    if (options.threadId !== undefined) params.set("thread_id", options.threadId);
    if (options.unackedOnly) params.set("unacked_only", "true");
    if (options.waitMs !== undefined) params.set("wait_ms", String(options.waitMs));
    const query = params.toString();
    const res = await this.request<{ messages: HubMessage[] }>(
      "GET",
      `/v1/agents/${encodeURIComponent(agentId)}/inbox${query ? `?${query}` : ""}`,
      options.signal ? { signal: options.signal } : {},
    );
    return res.messages;
  }

  async ackMessage(messageId: string, signal?: AbortSignal): Promise<HubMessage> {
    const res = await this.request<{ message: HubMessage }>(
      "POST",
      `/v1/messages/${encodeURIComponent(messageId)}/ack`,
      signal ? { signal } : {},
    );
    return res.message;
  }

  async getThread(threadId: string, signal?: AbortSignal): Promise<ThreadInfo> {
    const res = await this.request<{ thread: ThreadInfo }>(
      "GET",
      `/v1/threads/${encodeURIComponent(threadId)}`,
      signal ? { signal } : {},
    );
    return res.thread;
  }

  async getBlackboard(room: string, signal?: AbortSignal): Promise<Blackboard> {
    const res = await this.request<{ blackboard: Blackboard }>(
      "GET",
      `/v1/rooms/blackboard?room=${encodeURIComponent(room)}`,
      signal ? { signal } : {},
    );
    return res.blackboard;
  }

  async patchBlackboard(
    payload: PatchBlackboardRequest,
    signal?: AbortSignal,
  ): Promise<Blackboard> {
    const res = await this.request<{ blackboard: Blackboard }>("PATCH", "/v1/rooms/blackboard", {
      body: payload,
      ...(signal ? { signal } : {}),
    });
    return res.blackboard;
  }

  async listClaims(room: string, signal?: AbortSignal): Promise<FileClaim[]> {
    const res = await this.request<{ claims: FileClaim[] }>(
      "GET",
      `/v1/rooms/claims?room=${encodeURIComponent(room)}`,
      signal ? { signal } : {},
    );
    return res.claims;
  }

  async claimFiles(payload: ClaimFilesRequest, signal?: AbortSignal): Promise<FileClaim[]> {
    const res = await this.request<{ claims: FileClaim[] }>("POST", "/v1/rooms/claims", {
      body: payload,
      ...(signal ? { signal } : {}),
    });
    return res.claims;
  }

  async releaseFiles(payload: ReleaseFilesRequest, signal?: AbortSignal): Promise<FileClaim[]> {
    const res = await this.request<{ claims: FileClaim[] }>("DELETE", "/v1/rooms/claims", {
      body: payload,
      ...(signal ? { signal } : {}),
    });
    return res.claims;
  }
}
