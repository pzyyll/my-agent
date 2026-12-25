import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  HarnessKindSchema,
  normalizeRoomId,
  type AgentEndpoint,
  type HarnessKind,
  type HubMessage,
} from "@agent-hub/core";
import {
  HubClientError,
  HubHttpClient,
  HubMultiplexClient,
  type HubMultiplexAgent,
  type DaemonSpawnCommand,
} from "@agent-hub/sdk";

export interface HubMcpOptions {
  harness: HarnessKind;
  name?: string;
  defaultCwd?: string;
  hubHome?: string;
  daemonEntry?: string;
  daemonCommand?: DaemonSpawnCommand;
}

export interface HubMcpHandle {
  readonly server: McpServer;
  connectDefaultRoom(): Promise<void>;
  close(): Promise<void>;
}

interface RoomSession {
  room: string;
  agent: AgentEndpoint;
  handle: HubMultiplexAgent;
  readonly http: HubHttpClient;
}

function formatJsonResult(payload: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
  };
}

function formatErrorResult(error: unknown) {
  if (error instanceof HubClientError) {
    const details = error.details ? `\n${JSON.stringify(error.details, null, 2)}` : "";
    return {
      isError: true,
      content: [{ type: "text" as const, text: `[${error.code}] ${error.message}${details}` }],
    };
  }
  const message = error instanceof Error ? error.message : String(error);
  return {
    isError: true,
    content: [{ type: "text" as const, text: message }],
  };
}

function formatMessagesSummary(messages: HubMessage[]): string {
  if (messages.length === 0) {
    return "No new messages.";
  }
  return JSON.stringify(messages, null, 2);
}

class RoomSessionManager {
  private readonly options: HubMcpOptions;
  private readonly sessions = new Map<string, RoomSession>();
  private readonly connecting = new Map<string, Promise<RoomSession>>();
  private client: HubMultiplexClient | undefined;
  private httpClient: { readonly key: string; readonly client: HubHttpClient } | undefined;

  constructor(options: HubMcpOptions) {
    this.options = options;
  }

  private ensureClient(): HubMultiplexClient {
    if (this.client === undefined) {
      this.client = new HubMultiplexClient({
        ...(this.options.hubHome !== undefined ? { hubHome: this.options.hubHome } : {}),
        ...(this.options.daemonEntry !== undefined
          ? { daemonEntry: this.options.daemonEntry }
          : {}),
        ...(this.options.daemonCommand !== undefined
          ? { daemonCommand: this.options.daemonCommand }
          : {}),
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

  resolveRoom(workspace?: string): string {
    return normalizeRoomId(workspace ?? this.options.defaultCwd ?? process.cwd());
  }

  async getSession(workspace?: string): Promise<RoomSession> {
    const room = this.resolveRoom(workspace);
    const existing = this.sessions.get(room);
    if (existing) {
      return existing;
    }
    const inflight = this.connecting.get(room);
    if (inflight) {
      return inflight;
    }

    const promise = this.openSession(room).finally(() => {
      this.connecting.delete(room);
    });
    this.connecting.set(room, promise);
    return promise;
  }

  private async openSession(room: string): Promise<RoomSession> {
    const client = this.ensureClient();
    const handle = await client.register({
      registration: {
        room,
        harness: this.options.harness,
        ...(this.options.name !== undefined ? { name: this.options.name } : {}),
        deliveryMode: "pull",
        capabilities: ["mcp"],
      },
    });
    const agent = handle.endpoint;
    if (agent === undefined) throw new Error("Agent Hub did not return an MCP endpoint.");
    const http = () => this.httpForConnection();
    const session: RoomSession = {
      room,
      agent,
      handle,
      get http() {
        return http();
      },
    };
    this.sessions.set(room, session);
    return session;
  }

  async closeAll(): Promise<void> {
    const active = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.all(
      active.map(async (session) => {
        try {
          await session.handle.unregister();
        } catch {
          // Best-effort unregister on shutdown; closing the shared connection detaches the rest.
        }
      }),
    );
    const client = this.client;
    this.client = undefined;
    this.httpClient = undefined;
    await client?.close();
  }
}

export function createHubMcpServer(options: HubMcpOptions): HubMcpHandle {
  const harness = HarnessKindSchema.parse(options.harness);
  const manager = new RoomSessionManager({ ...options, harness });
  const server = new McpServer({
    name: "agent-hub",
    version: "0.1.0",
  });

  server.registerTool(
    "hub_list_agents",
    {
      description:
        "List online and known agents in the current workspace room, including this session's identity.",
      inputSchema: {
        workspace: z.string().optional().describe("Optional workspace path; defaults to cwd."),
      },
    },
    async ({ workspace }) => {
      try {
        const session = await manager.getSession(workspace);
        const agents = await session.http.listAgents(session.room);
        return formatJsonResult({
          self: {
            agentId: session.agent.agentId,
            name: session.agent.name,
            ...(session.agent.title !== undefined ? { title: session.agent.title } : {}),
            room: session.room,
          },
          agents,
        });
      } catch (error) {
        return formatErrorResult(error);
      }
    },
  );

  server.registerTool(
    "hub_rename",
    {
      description:
        "Update this session's short hub name or display title so other agents can address it easily.",
      inputSchema: {
        name: z.string().min(1).optional().describe("Optional short alias (e.g. reviewer, coder)."),
        title: z
          .string()
          .nullable()
          .optional()
          .describe("Optional display title (null clears it)."),
        workspace: z.string().optional().describe("Optional workspace path; defaults to cwd."),
      },
    },
    async (args) => {
      try {
        if (args.name === undefined && args.title === undefined) {
          throw new Error("Provide at least one of name or title.");
        }
        const session = await manager.getSession(args.workspace);
        const updated = await session.http.updateAgent(session.agent.agentId, {
          ...(args.name !== undefined ? { name: args.name } : {}),
          ...(args.title !== undefined ? { title: args.title } : {}),
        });
        session.agent = updated;
        session.handle.updateProfile({ name: updated.name, title: updated.title ?? null });
        return formatJsonResult({ agent: updated });
      } catch (error) {
        return formatErrorResult(error);
      }
    },
  );

  server.registerTool(
    "hub_send",
    {
      description:
        "Send a structured task, question, or message to another agent in the workspace room. Fails with TARGET_OFFLINE when the recipient is not online (default strict policy).",
      inputSchema: {
        to: z
          .string()
          .min(1)
          .describe(
            "Target agentId, short name, session title (exact or keyword substring), harness kind, or harness:keyword (e.g. dsh:DeepLX).",
          ),
        summary: z.string().min(1).describe("Short one-line summary of the task or message."),
        body: z.string().min(1).describe("Full structured details and instructions."),
        kind: z.enum(["task", "reply", "question", "progress", "system"]).optional(),
        files: z.array(z.string()).optional().describe("Relevant workspace file paths."),
        acceptance_criteria: z.string().optional().describe("How to verify completion."),
        thread_id: z.string().optional().describe("Existing thread ID to continue."),
        offline_policy: z.enum(["strict", "enqueue"]).optional(),
        workspace: z.string().optional().describe("Optional workspace path; defaults to cwd."),
      },
    },
    async (args) => {
      try {
        const session = await manager.getSession(args.workspace);
        const message = await session.http.sendMessage({
          fromAgentId: session.agent.agentId,
          room: session.room,
          to: args.to,
          summary: args.summary,
          body: args.body,
          ...(args.thread_id !== undefined ? { threadId: args.thread_id } : {}),
          ...(args.kind !== undefined ? { kind: args.kind } : {}),
          ...(args.files !== undefined ? { files: args.files } : {}),
          ...(args.acceptance_criteria !== undefined
            ? { acceptanceCriteria: args.acceptance_criteria }
            : {}),
          offlinePolicy: args.offline_policy ?? "strict",
        });
        return formatJsonResult({
          messageId: message.messageId,
          threadId: message.threadId,
          toAgentId: message.toAgentId,
          toName: message.toName,
          hopCount: message.hopCount,
        });
      } catch (error) {
        return formatErrorResult(error);
      }
    },
  );

  server.registerTool(
    "hub_reply",
    {
      description: "Reply to an existing collaboration thread.",
      inputSchema: {
        thread_id: z.string().min(1).describe("Thread ID to reply to."),
        summary: z.string().min(1).describe("Short one-line summary of the reply."),
        body: z.string().min(1).describe("Reply content."),
        files: z.array(z.string()).optional().describe("Relevant modified or referenced files."),
        kind: z.enum(["reply", "question", "progress"]).optional(),
        workspace: z.string().optional().describe("Optional workspace path; defaults to cwd."),
      },
    },
    async (args) => {
      try {
        const session = await manager.getSession(args.workspace);
        const thread = await session.http.getThread(args.thread_id);
        let peerId: string | undefined;
        for (let i = thread.messages.length - 1; i >= 0; i--) {
          const msg = thread.messages[i];
          if (!msg) continue;
          if (msg.fromAgentId !== session.agent.agentId) {
            peerId = msg.fromAgentId;
            break;
          }
          if (msg.toAgentId !== session.agent.agentId) {
            peerId = msg.toAgentId;
            break;
          }
        }
        if (!peerId) {
          throw new Error(`Could not determine recipient peer for thread "${args.thread_id}".`);
        }
        const message = await session.http.sendMessage({
          fromAgentId: session.agent.agentId,
          room: session.room,
          to: peerId,
          threadId: args.thread_id,
          kind: args.kind ?? "reply",
          summary: args.summary,
          body: args.body,
          ...(args.files !== undefined ? { files: args.files } : {}),
        });
        return formatJsonResult({
          messageId: message.messageId,
          threadId: message.threadId,
          toAgentId: message.toAgentId,
          toName: message.toName,
          hopCount: message.hopCount,
        });
      } catch (error) {
        return formatErrorResult(error);
      }
    },
  );

  server.registerTool(
    "hub_wait",
    {
      description:
        "Wait for incoming messages or replies in this agent's inbox and acknowledge delivered messages.",
      inputSchema: {
        thread_id: z.string().optional().describe("Optional thread ID filter."),
        wait_ms: z
          .number()
          .int()
          .min(0)
          .max(60_000)
          .optional()
          .describe("Long-poll duration in ms (default 25000; 0 for immediate check)."),
        after_seq: z.number().int().min(0).optional().describe("Only return messages after seq."),
        workspace: z.string().optional().describe("Optional workspace path; defaults to cwd."),
      },
    },
    async (args) => {
      try {
        const session = await manager.getSession(args.workspace);
        const messages = await session.http.waitInbox(session.agent.agentId, {
          ...(args.thread_id !== undefined ? { threadId: args.thread_id } : {}),
          ...(args.after_seq !== undefined ? { afterSeq: args.after_seq } : {}),
          unackedOnly: args.after_seq === undefined,
          waitMs: args.wait_ms ?? 25_000,
        });
        for (const message of messages) {
          await session.http.ackMessage(message.messageId);
        }
        return {
          content: [{ type: "text" as const, text: formatMessagesSummary(messages) }],
        };
      } catch (error) {
        return formatErrorResult(error);
      }
    },
  );

  server.registerTool(
    "hub_blackboard",
    {
      description: "Read or update the shared structured blackboard for the workspace room.",
      inputSchema: {
        action: z.enum(["get", "patch"]),
        goal: z.string().optional(),
        decisions: z.array(z.string()).optional(),
        active_files: z.array(z.string()).optional(),
        verification: z.string().optional(),
        notes: z.string().optional(),
        workspace: z.string().optional().describe("Optional workspace path; defaults to cwd."),
      },
    },
    async (args) => {
      try {
        const session = await manager.getSession(args.workspace);
        if (args.action === "get") {
          const blackboard = await session.http.getBlackboard(session.room);
          return formatJsonResult({ blackboard });
        }
        const blackboard = await session.http.patchBlackboard({
          room: session.room,
          ...(args.goal !== undefined ? { goal: args.goal } : {}),
          ...(args.decisions !== undefined ? { decisions: args.decisions } : {}),
          ...(args.active_files !== undefined ? { activeFiles: args.active_files } : {}),
          ...(args.verification !== undefined ? { verification: args.verification } : {}),
          ...(args.notes !== undefined ? { notes: args.notes } : {}),
          updatedBy: session.agent.name,
        });
        return formatJsonResult({ blackboard });
      } catch (error) {
        return formatErrorResult(error);
      }
    },
  );

  server.registerTool(
    "hub_claim",
    {
      description:
        "List, claim, or release collaborative soft file locks in the workspace room to avoid overlapping edits.",
      inputSchema: {
        action: z.enum(["list", "claim", "release"]),
        files: z.array(z.string()).optional(),
        reason: z.string().optional(),
        workspace: z.string().optional().describe("Optional workspace path; defaults to cwd."),
      },
    },
    async (args) => {
      try {
        const session = await manager.getSession(args.workspace);
        if (args.action === "list") {
          const claims = await session.http.listClaims(session.room);
          return formatJsonResult({ claims });
        }
        if (args.action === "claim") {
          if (!args.files || args.files.length === 0) {
            throw new Error("files must be provided when action is 'claim'.");
          }
          const claims = await session.http.claimFiles({
            room: session.room,
            agentId: session.agent.agentId,
            files: args.files,
            ...(args.reason !== undefined ? { reason: args.reason } : {}),
          });
          return formatJsonResult({ claims });
        }
        const claims = await session.http.releaseFiles({
          room: session.room,
          agentId: session.agent.agentId,
          ...(args.files !== undefined ? { files: args.files } : {}),
        });
        return formatJsonResult({ claims });
      } catch (error) {
        return formatErrorResult(error);
      }
    },
  );

  return {
    server,
    async connectDefaultRoom() {
      await manager.getSession(options.defaultCwd);
    },
    async close() {
      await manager.closeAll();
      await server.close();
    },
  };
}
