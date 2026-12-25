import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { HubHttpClient } from "@agent-hub/sdk";
import { startDaemon, type DaemonHandle } from "../../hub-daemon/src/index.ts";
import { handleHookEvent } from "../src/hook.ts";
import { watchInboxOnce } from "../src/watch.ts";

const tempDirs: string[] = [];
const daemons: DaemonHandle[] = [];

async function setupWithDaemon() {
  const hubHome = mkdtempSync(path.join(tmpdir(), "hub-agy-watch-"));
  const workspace = mkdtempSync(path.join(tmpdir(), "hub-agy-watch-ws-"));
  tempDirs.push(hubHome, workspace);

  const daemon = await startDaemon({ hubHome, writeMetadata: true });
  daemons.push(daemon);
  const http = new HubHttpClient({ baseUrl: daemon.baseUrl, token: daemon.token });

  const agy = await http.registerAgent({
    room: workspace,
    harness: "agy",
    name: "agy",
    deliveryMode: "pull",
  });
  const dsh = await http.registerAgent({
    room: workspace,
    harness: "dsh",
    name: "dsh",
    deliveryMode: "push",
  });

  return { hubHome, workspace, daemon, http, agy, dsh };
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

describe("ext-agy watchInboxOnce", () => {
  test("wakes up on live incoming message, acks it, and prevents duplicate hook injection", async () => {
    const { hubHome, workspace, http, agy, dsh } = await setupWithDaemon();

    const watchPromise = watchInboxOnce({
      workspace,
      agentId: agy.agentId,
      hubHome,
      pollIntervalMs: 5_000,
    });

    await new Promise((r) => setTimeout(r, 50));
    const sent = await http.sendMessage({
      fromAgentId: dsh.agentId,
      room: workspace,
      to: agy.agentId,
      summary: "Wake up agy",
      body: "Please inspect the failing test.",
      files: ["src/app.ts"],
    });

    const result = await watchPromise;
    expect(result.status).toBe("messages");
    if (result.status !== "messages") return;
    expect(result.messages).toHaveLength(1);
    expect(result.formatted).toContain("[agent-hub inbox]");
    expect(result.formatted).toContain("Wake up agy");
    expect(result.formatted).toContain(sent.threadId);
    expect(result.formatted).toContain("src/app.ts");

    const hookResult = await handleHookEvent(
      {
        hookEventName: "PreInvocation",
        invocationNum: 0,
        workspacePaths: [workspace],
        cwd: workspace,
      },
      { hubHome },
    );
    expect(hookResult).toEqual({});
  });

  test("returns immediately and acks pre-existing unread message", async () => {
    const { hubHome, workspace, http, agy, dsh } = await setupWithDaemon();
    await http.sendMessage({
      fromAgentId: dsh.agentId,
      room: workspace,
      to: agy.agentId,
      summary: "Already waiting",
      body: "Deliver right away.",
    });

    const result = await watchInboxOnce({
      workspace,
      agentId: agy.agentId,
      hubHome,
      pollIntervalMs: 5_000,
    });
    expect(result.status).toBe("messages");
    if (result.status !== "messages") return;
    expect(result.formatted).toContain("Already waiting");

    const remaining = await http.waitInbox(agy.agentId, { unackedOnly: true, waitMs: 0 });
    expect(remaining).toHaveLength(0);
  });

  test("auto-discovers the single online agy agent when agentId is omitted", async () => {
    const { hubHome, workspace, http, agy, dsh } = await setupWithDaemon();
    await http.sendMessage({
      fromAgentId: dsh.agentId,
      room: workspace,
      to: agy.agentId,
      summary: "Auto discovered",
      body: "Found agy in room.",
    });

    const result = await watchInboxOnce({
      workspace,
      hubHome,
      pollIntervalMs: 2_000,
    });
    expect(result.status).toBe("messages");
    if (result.status !== "messages") return;
    expect(result.formatted).toContain("Auto discovered");
  });

  test("returns disconnected when agentId is unknown", async () => {
    const { hubHome, workspace } = await setupWithDaemon();
    const result = await watchInboxOnce({
      workspace,
      agentId: "agy-does-not-exist",
      hubHome,
      pollIntervalMs: 1_000,
    });
    expect(result.status).toBe("disconnected");
    if (result.status !== "disconnected") return;
    expect(result.reason).toContain("agy-does-not-exist");
  });

  test("returns aborted when AbortSignal fires", async () => {
    const { hubHome, workspace, agy } = await setupWithDaemon();
    const controller = new AbortController();
    const promise = watchInboxOnce({
      workspace,
      agentId: agy.agentId,
      hubHome,
      pollIntervalMs: 5_000,
      signal: controller.signal,
    });
    await new Promise((r) => setTimeout(r, 40));
    controller.abort();

    const result = await promise;
    expect(result.status).toBe("aborted");
  });
});
