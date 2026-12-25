import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { HubMessage } from "@agent-hub/core";
import { startDaemon, type DaemonHandle } from "../../hub-daemon/src/index.ts";
import { HubClientError, HubHttpClient, HubMultiplexClient, HubWsClient } from "../src/index.ts";

const tempDirs: string[] = [];
const daemons: DaemonHandle[] = [];

async function makeDaemon() {
  const dir = mkdtempSync(path.join(tmpdir(), "hub-sdk-clients-"));
  tempDirs.push(dir);
  const daemon = await startDaemon({ hubHome: dir, writeMetadata: true });
  daemons.push(daemon);
  return { dir, daemon };
}

afterEach(async () => {
  while (daemons.length > 0) {
    const d = daemons.pop();
    if (d) await d.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("HubHttpClient and HubWsClient", () => {
  test("completes HTTP + WS message round-trip and surfaces structured HubClientError", async () => {
    const { dir, daemon } = await makeDaemon();
    const http = new HubHttpClient({ baseUrl: daemon.baseUrl, token: daemon.token });
    const agy = await http.registerAgent({
      room: "f:/repo",
      harness: "agy",
      deliveryMode: "pull",
    });

    const received: HubMessage[] = [];
    const ws = new HubWsClient({
      hubHome: dir,
      resolveHub: async () => ({
        baseUrl: daemon.baseUrl,
        wsUrl: daemon.wsUrl,
        metadata: {
          pid: process.pid,
          host: daemon.host,
          port: daemon.port,
          token: daemon.token,
          protocolVersion: 1,
          startedAt: new Date().toISOString(),
        },
      }),
      registration: {
        agentId: "dsh-sdk-1",
        room: "f:/repo",
        harness: "dsh",
        deliveryMode: "push",
      },
      onMessage: (msg) => {
        received.push(msg);
      },
    });

    try {
      await ws.connect();
      const online = await http.listAgents("f:/repo");
      expect(online.map((a) => a.name).sort()).toEqual(["agy", "dsh"]);

      const sent = await http.sendMessage({
        fromAgentId: agy.agentId,
        to: "dsh",
        summary: "Run review",
        body: "Review hub-sdk",
      });

      await new Promise((r) => setTimeout(r, 100));
      expect(received).toHaveLength(1);
      expect(received[0]?.messageId).toBe(sent.messageId);

      ws.ack(sent.messageId);
      const reply = await ws.sendMessage({
        fromAgentId: "dsh-sdk-1",
        to: agy.agentId,
        threadId: sent.threadId,
        kind: "reply",
        summary: "Reviewed",
        body: "Looks clean",
      });
      expect(reply.kind).toBe("reply");

      const inbox = await http.waitInbox(agy.agentId, { threadId: sent.threadId, waitMs: 1_000 });
      expect(inbox).toHaveLength(1);
      expect(inbox[0]?.summary).toBe("Reviewed");

      let caught: unknown;
      try {
        await http.sendMessage({
          fromAgentId: agy.agentId,
          to: "codex",
          summary: "Offline test",
          body: "Should fail",
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(HubClientError);
      expect((caught as HubClientError).code).toBe("TARGET_OFFLINE");
    } finally {
      await ws.close();
    }
  });

  test("multiplexes several logical agents over one client with routed delivery and independent unregister", async () => {
    const { dir, daemon } = await makeDaemon();
    const http = new HubHttpClient({ baseUrl: daemon.baseUrl, token: daemon.token });
    const sender = await http.registerAgent({
      room: "f:/repo",
      harness: "agy",
      name: "sender",
      deliveryMode: "pull",
    });
    const NativeWebSocket = globalThis.WebSocket;
    let sockets = 0;
    globalThis.WebSocket = class extends NativeWebSocket {
      constructor(...args: ConstructorParameters<typeof NativeWebSocket>) {
        super(...args);
        sockets += 1;
      }
    } as typeof WebSocket;
    const client = new HubMultiplexClient({ hubHome: dir });
    const received: Array<{ agentId: string; messageId: string }> = [];
    try {
      const first = await client.register({
        registration: {
          agentId: "shared-first",
          room: "f:/repo",
          name: "first",
          harness: "dsh",
          deliveryMode: "push",
        },
        onMessage: (message, agent) => {
          received.push({ agentId: agent.agentId ?? "", messageId: message.messageId });
          agent.ack(message.messageId);
        },
      });
      const second = await client.register({
        registration: {
          agentId: "shared-second",
          room: "f:/repo",
          name: "second",
          harness: "pi",
          deliveryMode: "push",
        },
        onMessage: (message, agent) => {
          received.push({ agentId: agent.agentId ?? "", messageId: message.messageId });
          agent.ack(message.messageId);
        },
      });
      expect(sockets).toBe(1);
      first.setStatus("busy");
      second.updateProfile({ title: "Second title" });
      const listed = await http.listAgents("f:/repo");
      expect(listed.find((a) => a.agentId === "shared-first")?.status).toBe("busy");
      expect(listed.find((a) => a.agentId === "shared-second")?.title).toBe("Second title");

      const toFirst = await http.sendMessage({
        fromAgentId: sender.agentId,
        to: "shared-first",
        summary: "For first",
        body: "First only.",
      });
      const toSecond = await http.sendMessage({
        fromAgentId: sender.agentId,
        to: "shared-second",
        summary: "For second",
        body: "Second only.",
      });
      const deadline = Date.now() + 2_000;
      while (received.length < 2 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(received).toEqual(
        expect.arrayContaining([
          { agentId: "shared-first", messageId: toFirst.messageId },
          { agentId: "shared-second", messageId: toSecond.messageId },
        ]),
      );

      await first.unregister();
      const afterUnregister = await http.listAgents("f:/repo");
      expect(afterUnregister.find((a) => a.agentId === "shared-first")?.status).toBe("offline");
      expect(afterUnregister.find((a) => a.agentId === "shared-second")?.status).not.toBe(
        "offline",
      );
      const third = await http.sendMessage({
        fromAgentId: sender.agentId,
        to: "shared-second",
        summary: "Still there",
        body: "Second remains reachable.",
      });
      const secondDeadline = Date.now() + 2_000;
      while (
        !received.some((entry) => entry.messageId === third.messageId) &&
        Date.now() < secondDeadline
      ) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(received.some((entry) => entry.messageId === third.messageId)).toBe(true);
    } finally {
      await client.close();
      globalThis.WebSocket = NativeWebSocket;
    }
    const afterClose = await http.listAgents("f:/repo");
    expect(afterClose.find((a) => a.agentId === "shared-second")?.status).toBe("offline");
  });
});
