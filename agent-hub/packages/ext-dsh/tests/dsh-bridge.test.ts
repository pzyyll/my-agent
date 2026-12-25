import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import type { Agent, AgentStatus } from "@deepseek-ai/dsh-agent";
import type { UserMessage } from "@deepseek-ai/dsh-llm";
import type { SessionId } from "@deepseek-ai/dsh-session";
import type { ToolDefinition, ToolRunContext } from "@deepseek-ai/dsh-tools";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { startDaemon, type DaemonHandle } from "../../hub-daemon/src/index.ts";
import { createHubMcpServer, type HubMcpHandle } from "../../hub-mcp/src/index.ts";
import { apply } from "../src/index.ts";

type EventListener = (...args: unknown[]) => unknown;
type ProjectionListener = (session: { id: SessionId }, key: string, value: unknown) => void;

function createFakeDshContext(
  initialAgents: Agent[],
  initialTitles: Record<string, string | null> = {},
) {
  const listeners = new Map<string, EventListener[]>();
  const projectionListeners: ProjectionListener[] = [];
  const titles = new Map<string, string | null>(Object.entries(initialTitles));
  const tools = new Map<string, ToolDefinition>();
  const disposers: Array<() => unknown> = [];
  const agents = [...initialAgents];
  const warnings: string[] = [];

  const sessionProjections = {
    getProjections(session: { id: SessionId }, keys?: readonly string[]) {
      if (!keys || keys.includes("title")) {
        return { values: { title: titles.get(session.id) ?? null } };
      }
      return { values: {} };
    },
    onChanged(listener: ProjectionListener) {
      projectionListeners.push(listener);
      return () => {
        const idx = projectionListeners.indexOf(listener);
        if (idx >= 0) projectionListeners.splice(idx, 1);
      };
    },
  };

  const ctx = {
    agents: {
      list: () => agents,
    },
    sessionProjections,
    tools: {
      register: (tool: ToolDefinition) => {
        tools.set(tool.name, tool);
        return () => tools.delete(tool.name);
      },
    },
    logger: {
      warn: (msg: string) => warnings.push(msg),
      info: () => {},
      error: (msg: string) => warnings.push(msg),
      debug: () => {},
    },
    effect: (factory: () => unknown) => {
      const result = factory();
      if (typeof result === "function") {
        disposers.push(result as () => unknown);
      }
    },
    inject: (_deps: string[], callback: (scope: unknown) => void) => {
      callback(ctx);
    },
    on: (event: string, listener: EventListener) => {
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
      return () => {
        const idx = list.indexOf(listener);
        if (idx >= 0) list.splice(idx, 1);
      };
    },
  };

  return {
    ctx: ctx as unknown as Context,
    tools,
    warnings,
    setTitle(sessionId: SessionId, title: string | null) {
      titles.set(sessionId, title);
      for (const listener of projectionListeners) {
        listener({ id: sessionId }, "title", title);
      }
    },
    async emit(event: string, payload: unknown) {
      for (const listener of listeners.get(event) ?? []) {
        await listener(payload);
      }
    },
    addAgent(agent: Agent) {
      agents.push(agent);
    },
    removeAgent(agentId: SessionId) {
      const idx = agents.findIndex((a) => a.id === agentId);
      if (idx >= 0) agents.splice(idx, 1);
    },
    async dispose() {
      for (const d of disposers.reverse()) {
        await d();
      }
    },
  };
}

function createFakeAgent(id: string, cwd: string, origin?: string) {
  const followups: UserMessage[] = [];
  const agent = {
    id: id as SessionId,
    status: "idle" as AgentStatus,
    session: {
      id: id as SessionId,
      header: {
        id: id as SessionId,
        cwd,
        ...(origin !== undefined ? { origin } : {}),
      },
    },
    followup(message: UserMessage) {
      followups.push(message);
    },
  } as unknown as Agent;
  return { agent, followups };
}

function toolExec(agent: Agent): ToolRunContext {
  return {
    agent,
    signal: new AbortController().signal,
  } as unknown as ToolRunContext;
}

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

async function waitFor(condition: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("Timed out waiting for condition");
}

describe("agy <-> hub-daemon <-> ext-dsh end-to-end", () => {
  test("delegates task from Agy to dsh via WS push, replies back, handles offline & blackboard/claims", async () => {
    const hubHome = mkdtempSync(path.join(tmpdir(), "hub-e2e-home-"));
    const workspace = mkdtempSync(path.join(tmpdir(), "hub-e2e-ws-"));
    tempDirs.push(hubHome, workspace);

    const daemon: DaemonHandle = await startDaemon({ hubHome, writeMetadata: true });
    cleanups.push(() => daemon.close());

    const dshFake = createFakeAgent("session-dsh-1", workspace);
    const subagentFake = createFakeAgent("session-sub-1", workspace, "subagent");
    const fakeDsh = createFakeDshContext([dshFake.agent, subagentFake.agent], {
      "session-dsh-1": "初始会话",
    });
    apply(fakeDsh.ctx, { hubHome, agentName: "dsh" });
    cleanups.push(() => fakeDsh.dispose());

    const agyMcp: HubMcpHandle = createHubMcpServer({
      harness: "agy",
      name: "agy",
      defaultCwd: workspace,
      hubHome,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const agyClient = new Client({ name: "agy", version: "0.1.0" });
    await agyMcp.server.connect(serverTransport);
    await agyClient.connect(clientTransport);
    cleanups.push(async () => {
      await agyClient.close();
      await agyMcp.close();
    });

    // 1. Agy lists agents and discovers dsh online with its initial title (and NOT the subagent)
    let onlineDsh: Array<{ name: string; title?: string; status: string; agentId: string }> = [];
    let listAgents: Array<{ name: string; title?: string; status: string; agentId: string }> = [];
    await waitFor(() => {
      return fakeDsh.tools.has("hub_send") && listAgents.length >= 0;
    });
    const waitDeadline = Date.now() + 3_000;
    while (Date.now() < waitDeadline) {
      const listRes = await agyClient.callTool({ name: "hub_list_agents", arguments: {} });
      expect(listRes.isError).toBeFalsy();
      const listData = JSON.parse(
        (listRes.content as Array<{ type: string; text: string }>)[0]?.text ?? "{}",
      ) as { agents: Array<{ name: string; title?: string; status: string; agentId: string }> };
      listAgents = listData.agents;
      onlineDsh = listAgents.filter((a) => a.name.startsWith("dsh") && a.status !== "offline");
      if (onlineDsh.length === 1 && onlineDsh[0]?.title === "初始会话") break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(onlineDsh).toHaveLength(1);
    expect(onlineDsh[0]?.agentId).toBe("dsh-session-dsh-1");
    expect(onlineDsh[0]?.title).toBe("初始会话");
    expect(listAgents.some((a) => a.agentId.includes("session-sub-1"))).toBe(false);

    // 1b. Live title projection change syncs to hub and allows keyword + harness:keyword lookup
    fakeDsh.setTitle(dshFake.agent.id, "排查 DeepLX 服务失效");
    const titleDeadline = Date.now() + 3_000;
    while (Date.now() < titleDeadline) {
      const listRes = await agyClient.callTool({ name: "hub_list_agents", arguments: {} });
      const listData = JSON.parse(
        (listRes.content as Array<{ type: string; text: string }>)[0]?.text ?? "{}",
      ) as { agents: Array<{ agentId: string; title?: string }> };
      const target = listData.agents.find((a) => a.agentId === "dsh-session-dsh-1");
      if (target?.title === "排查 DeepLX 服务失效") break;
      await new Promise((r) => setTimeout(r, 25));
    }

    // 2. Agy delegates a task via hub_send using keyword lookup -> dsh receives followup via WS push
    const sendRes = await agyClient.callTool({
      name: "hub_send",
      arguments: {
        to: "DeepLX",
        summary: "Implement parser guard",
        body: "Reject empty input strings.",
        files: ["src/parser.ts"],
        acceptance_criteria: "Tests pass.",
      },
    });
    expect(sendRes.isError).toBeFalsy();
    const sent = JSON.parse(
      (sendRes.content as Array<{ type: string; text: string }>)[0]?.text ?? "{}",
    ) as { threadId: string; messageId: string };

    await waitFor(() => dshFake.followups.length === 1);
    const followup = dshFake.followups[0]!;
    expect(followup.source.kind).toBe("agent-hub");
    const followupText = (followup.content[0] as { type: "text"; text: string }).text;
    expect(followupText).toContain(sent.threadId);
    expect(followupText).toContain("Implement parser guard");
    expect(followupText).toContain("src/parser.ts");

    // 2b. harness:keyword also resolves and dsh hub_rename works
    const sendPrefix = await agyClient.callTool({
      name: "hub_send",
      arguments: {
        to: "dsh:DeepLX",
        summary: "Check prefix routing",
        body: "Verify dsh:DeepLX reaches this session.",
      },
    });
    expect(sendPrefix.isError).toBeFalsy();
    await waitFor(() => dshFake.followups.length === 2);

    const renameTool = fakeDsh.tools.get("hub_rename");
    expect(renameTool).toBeDefined();
    await renameTool!.execute({ name: "reviewer" }, toolExec(dshFake.agent));
    const sendRenamed = await agyClient.callTool({
      name: "hub_send",
      arguments: {
        to: "reviewer",
        summary: "Check alias routing",
        body: "Verify renamed alias works.",
      },
    });
    expect(sendRenamed.isError).toBeFalsy();
    await waitFor(() => dshFake.followups.length === 3);

    // 3. dsh executes hub_reply -> Agy receives reply via hub_wait
    const replyTool = fakeDsh.tools.get("hub_reply");
    expect(replyTool).toBeDefined();
    await replyTool!.execute(
      {
        thread_id: sent.threadId,
        summary: "Guard implemented",
        body: "Added empty-string check and tests.",
        files: ["src/parser.ts"],
      },
      toolExec(dshFake.agent),
    );

    const waitRes = await agyClient.callTool({
      name: "hub_wait",
      arguments: { thread_id: sent.threadId, wait_ms: 2_000 },
    });
    expect(waitRes.isError).toBeFalsy();
    const waitText = (waitRes.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
    expect(waitText).toContain("Guard implemented");

    // 4. Blackboard & file claim conflict between Agy and dsh
    const bbTool = fakeDsh.tools.get("hub_blackboard")!;
    await bbTool.execute(
      { action: "patch", goal: "Shared parser hardening", notes: "Done in dsh" },
      toolExec(dshFake.agent),
    );
    const agyBb = await agyClient.callTool({
      name: "hub_blackboard",
      arguments: { action: "get" },
    });
    expect((agyBb.content as Array<{ type: string; text: string }>)[0]?.text ?? "").toContain(
      "Shared parser hardening",
    );

    const claimTool = fakeDsh.tools.get("hub_claim")!;
    await claimTool.execute(
      { action: "claim", files: ["src/parser.ts"], reason: "Finishing docs" },
      toolExec(dshFake.agent),
    );
    const conflict = await agyClient.callTool({
      name: "hub_claim",
      arguments: { action: "claim", files: ["src/parser.ts"] },
    });
    expect(conflict.isError).toBe(true);
    expect((conflict.content as Array<{ type: string; text: string }>)[0]?.text ?? "").toContain(
      "FILE_CONFLICT",
    );

    // 5. dsh disposes -> Agy gets TARGET_OFFLINE
    fakeDsh.removeAgent(dshFake.agent.id);
    await fakeDsh.emit("agent/disposed", { agent: dshFake.agent });
    const offlineDeadline = Date.now() + 3_000;
    let offlineText = "";
    let offlineIsError = false;
    while (Date.now() < offlineDeadline) {
      const offline = await agyClient.callTool({
        name: "hub_send",
        arguments: {
          to: "dsh",
          summary: "Follow-up",
          body: "Are you still there?",
        },
      });
      offlineIsError = Boolean(offline.isError);
      offlineText = (offline.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
      if (offlineIsError && offlineText.includes("TARGET_OFFLINE")) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(offlineIsError).toBe(true);
    expect(offlineText).toContain("TARGET_OFFLINE");
  });

  test("carries several dsh sessions over one shared WebSocket", async () => {
    const hubHome = mkdtempSync(path.join(tmpdir(), "hub-e2e-shared-home-"));
    const workspace = mkdtempSync(path.join(tmpdir(), "hub-e2e-shared-ws-"));
    tempDirs.push(hubHome, workspace);
    const daemon: DaemonHandle = await startDaemon({ hubHome, writeMetadata: true });
    cleanups.push(() => daemon.close());

    const NativeWebSocket = globalThis.WebSocket;
    let sockets = 0;
    globalThis.WebSocket = class extends NativeWebSocket {
      constructor(...args: ConstructorParameters<typeof NativeWebSocket>) {
        super(...args);
        sockets += 1;
      }
    } as typeof WebSocket;

    const first = createFakeAgent("session-dsh-a", workspace);
    const second = createFakeAgent("session-dsh-b", workspace);
    const fakeDsh = createFakeDshContext([first.agent, second.agent], {
      "session-dsh-a": "First session",
      "session-dsh-b": "Second session",
    });
    try {
      apply(fakeDsh.ctx, { hubHome, agentName: "dsh" });
      cleanups.push(() => fakeDsh.dispose());
      const list = async () => {
        const res = await fetch(
          `${daemon.baseUrl}/v1/rooms/agents?room=${encodeURIComponent(workspace)}`,
          {
            headers: { Authorization: `Bearer ${daemon.token}` },
          },
        );
        const body = (await res.json()) as {
          agents: Array<{ agentId: string; status: string; title?: string }>;
        };
        return body.agents;
      };
      let bothOnline = false;
      const readyDeadline = Date.now() + 3_000;
      while (Date.now() < readyDeadline) {
        const agents = await list();
        const online = agents.filter(
          (a) => a.agentId.startsWith("dsh-session-dsh-") && a.status !== "offline",
        );
        if (
          online.length === 2 &&
          online.some((a) => a.title === "First session") &&
          online.some((a) => a.title === "Second session")
        ) {
          bothOnline = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(bothOnline).toBe(true);
      expect(sockets).toBe(1);
      fakeDsh.removeAgent(first.agent.id);
      await fakeDsh.emit("agent/disposed", { agent: first.agent });
      let secondOnline = false;
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        const agents = await list();
        const a = agents.find((agent) => agent.agentId === "dsh-session-dsh-a");
        const b = agents.find((agent) => agent.agentId === "dsh-session-dsh-b");
        if (a?.status === "offline" && b?.status !== "offline") {
          secondOnline = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(secondOnline).toBe(true);
      expect(sockets).toBe(1);
    } finally {
      globalThis.WebSocket = NativeWebSocket;
    }
  });
});
