import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { startDaemon, type DaemonHandle } from "../../hub-daemon/src/index.ts";
import { HubHttpClient } from "@agent-hub/sdk";
import { createHubMcpServer, type HubMcpHandle } from "../src/index.ts";

const tempDirs: string[] = [];
const daemons: DaemonHandle[] = [];
const mcpHandles: HubMcpHandle[] = [];
const mcpClients: Client[] = [];

async function setup() {
  const dir = mkdtempSync(path.join(tmpdir(), "hub-mcp-"));
  tempDirs.push(dir);
  const workspace = mkdtempSync(path.join(tmpdir(), "hub-mcp-ws-"));
  tempDirs.push(workspace);
  const daemon = await startDaemon({ hubHome: dir, writeMetadata: true });
  daemons.push(daemon);

  const hubMcp = createHubMcpServer({
    harness: "agy",
    name: "agy",
    defaultCwd: workspace,
    hubHome: dir,
  });
  mcpHandles.push(hubMcp);

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-agy", version: "0.1.0" });
  mcpClients.push(client);

  await hubMcp.server.connect(serverTransport);
  await client.connect(clientTransport);

  const peerHttp = new HubHttpClient({ baseUrl: daemon.baseUrl, token: daemon.token });
  return { dir, workspace, daemon, hubMcp, client, peerHttp };
}

afterEach(async () => {
  while (mcpClients.length > 0) {
    const c = mcpClients.pop();
    if (c) await c.close();
  }
  while (mcpHandles.length > 0) {
    const h = mcpHandles.pop();
    if (h) await h.close();
  }
  while (daemons.length > 0) {
    const d = daemons.pop();
    if (d) await d.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("hub-mcp", () => {
  test("lists the 6 hub tools and executes list/send/reply/wait/blackboard/claim flows", async () => {
    const { workspace, client, peerHttp } = await setup();
    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name).sort()).toEqual([
      "hub_blackboard",
      "hub_claim",
      "hub_list_agents",
      "hub_rename",
      "hub_reply",
      "hub_send",
      "hub_wait",
    ]);

    // Check list_agents registers agy automatically
    const list1 = await client.callTool({ name: "hub_list_agents", arguments: {} });
    expect(list1.isError).toBeFalsy();
    const listText = (list1.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
    expect(listText).toContain("agy");

    // Sending to offline dsh returns isError true with TARGET_OFFLINE
    const offline = await client.callTool({
      name: "hub_send",
      arguments: {
        to: "dsh",
        summary: "Write tests",
        body: "Please write tests",
      },
    });
    expect(offline.isError).toBe(true);
    const offlineText = (offline.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
    expect(offlineText).toContain("TARGET_OFFLINE");

    // Register a peer dsh agent with a session title in the same workspace room
    const dsh = await peerHttp.registerAgent({
      room: workspace,
      harness: "dsh",
      name: "dsh",
      title: "排查 DeepLX 服务失效",
      deliveryMode: "pull",
    });

    // Rename self via hub_rename
    const renamed = await client.callTool({
      name: "hub_rename",
      arguments: { name: "planner", title: "Main planning session" },
    });
    expect(renamed.isError).toBeFalsy();
    const renamedText = (renamed.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
    expect(renamedText).toContain("planner");
    expect(renamedText).toContain("Main planning session");

    // Send task to dsh using harness:keyword title lookup
    const sent = await client.callTool({
      name: "hub_send",
      arguments: {
        to: "dsh:DeepLX",
        summary: "Review module",
        body: "Check error handling",
        files: ["src/index.ts"],
      },
    });
    expect(sent.isError).toBeFalsy();
    const sentJson = JSON.parse(
      (sent.content as Array<{ type: string; text: string }>)[0]?.text ?? "{}",
    ) as { threadId: string; messageId: string };
    expect(sentJson.threadId).toMatch(/^thr-/);

    // Peer receives and replies
    const dshInbox = await peerHttp.waitInbox(dsh.agentId, { waitMs: 1_000 });
    expect(dshInbox).toHaveLength(1);
    await peerHttp.ackMessage(dshInbox[0]!.messageId);
    await peerHttp.sendMessage({
      fromAgentId: dsh.agentId,
      to: "agy",
      threadId: sentJson.threadId,
      kind: "reply",
      summary: "Review complete",
      body: "All error paths look good.",
    });

    // Agy receives reply via hub_wait
    const waited = await client.callTool({
      name: "hub_wait",
      arguments: { thread_id: sentJson.threadId, wait_ms: 2_000 },
    });
    expect(waited.isError).toBeFalsy();
    const waitedText = (waited.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
    expect(waitedText).toContain("Review complete");

    // Blackboard patch + get
    const bbPatch = await client.callTool({
      name: "hub_blackboard",
      arguments: { action: "patch", goal: "Ship agy-dsh bridge", decisions: ["Use MCP + Cordis"] },
    });
    expect(bbPatch.isError).toBeFalsy();
    const bbGet = await client.callTool({
      name: "hub_blackboard",
      arguments: { action: "get" },
    });
    expect((bbGet.content as Array<{ type: string; text: string }>)[0]?.text ?? "").toContain(
      "Ship agy-dsh bridge",
    );

    // File claim + conflict + release
    const claimRes = await client.callTool({
      name: "hub_claim",
      arguments: { action: "claim", files: ["src/a.ts"], reason: "Editing" },
    });
    expect(claimRes.isError).toBeFalsy();

    let conflictErr: unknown;
    try {
      await peerHttp.claimFiles({
        room: workspace,
        agentId: dsh.agentId,
        files: ["src/a.ts"],
      });
    } catch (err) {
      conflictErr = err;
    }
    expect(conflictErr).toBeDefined();

    const releaseRes = await client.callTool({
      name: "hub_claim",
      arguments: { action: "release", files: ["src/a.ts"] },
    });
    expect(releaseRes.isError).toBeFalsy();
  });

  test("uses one shared WebSocket across workspace rooms in the MCP process", async () => {
    const { workspace, client, peerHttp } = await setup();
    const secondWorkspace = mkdtempSync(path.join(tmpdir(), "hub-mcp-ws2-"));
    tempDirs.push(secondWorkspace);
    const NativeWebSocket = globalThis.WebSocket;
    let sockets = 0;
    globalThis.WebSocket = class extends NativeWebSocket {
      constructor(...args: ConstructorParameters<typeof NativeWebSocket>) {
        super(...args);
        sockets += 1;
      }
    } as typeof WebSocket;
    try {
      const firstRes = await client.callTool({
        name: "hub_list_agents",
        arguments: { workspace },
      });
      expect(firstRes.isError).toBeFalsy();
      const secondRes = await client.callTool({
        name: "hub_list_agents",
        arguments: { workspace: secondWorkspace },
      });
      expect(secondRes.isError).toBeFalsy();
      expect(sockets).toBe(1);
      const firstAgents = await peerHttp.listAgents(workspace);
      const secondAgents = await peerHttp.listAgents(secondWorkspace);
      expect(firstAgents.some((a) => a.harness === "agy" && a.status !== "offline")).toBe(true);
      expect(secondAgents.some((a) => a.harness === "agy" && a.status !== "offline")).toBe(true);
    } finally {
      globalThis.WebSocket = NativeWebSocket;
    }
  });
});
