import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { HubMessage } from "@agent-hub/core";
import { startDaemon, type DaemonHandle } from "../../hub-daemon/src/index.ts";
import { HubClientError, HubHttpClient, HubWsClient } from "../src/index.ts";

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
});
