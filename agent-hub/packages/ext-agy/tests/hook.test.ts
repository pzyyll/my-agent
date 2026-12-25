import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { hubMetadataPath } from "@agent-hub/core";
import { HubHttpClient } from "@agent-hub/sdk";
import { startDaemon, type DaemonHandle } from "../../hub-daemon/src/index.ts";
import { handleHookEvent } from "../src/hook.ts";

const tempDirs: string[] = [];
const daemons: DaemonHandle[] = [];

async function setupWithDaemon() {
  const hubHome = mkdtempSync(path.join(tmpdir(), "hub-agy-hook-"));
  const workspace = mkdtempSync(path.join(tmpdir(), "hub-agy-ws-"));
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

describe("ext-agy inbox hook", () => {
  test("PreInvocation (invocationNum=0) injects unread inbox messages and acks them", async () => {
    const { hubHome, workspace, http, dsh } = await setupWithDaemon();
    await http.sendMessage({
      fromAgentId: dsh.agentId,
      room: workspace,
      to: "agy",
      kind: "reply",
      summary: "Parser review done",
      body: "All edge cases look good.",
      files: ["src/parser.ts"],
    });

    const first = await handleHookEvent(
      {
        hookEventName: "PreInvocation",
        invocationNum: 0,
        workspacePaths: [workspace],
        cwd: workspace,
      },
      { hubHome },
    );
    expect(first).toHaveProperty("injectSteps");
    const steps = first.injectSteps ?? [];
    expect(steps).toHaveLength(1);
    const text = steps[0]?.systemMessage?.systemMessage ?? "";
    expect(text).toContain("[agent-hub inbox]");
    expect(text).toContain("Parser review done");
    expect(text).toContain("src/parser.ts");
    expect(text).toContain("hub_reply");

    const second = await handleHookEvent(
      {
        hookEventName: "PreInvocation",
        invocationNum: 0,
        workspacePaths: [workspace],
        cwd: workspace,
      },
      { hubHome },
    );
    expect(second).toEqual({});
  });

  test("PreInvocation skips polling when invocationNum > 0", async () => {
    const { hubHome, workspace, http, dsh } = await setupWithDaemon();
    await http.sendMessage({
      fromAgentId: dsh.agentId,
      room: workspace,
      to: "agy",
      summary: "Should wait",
      body: "Do not inject mid-turn.",
    });

    const result = await handleHookEvent(
      {
        hookEventName: "PreInvocation",
        invocationNum: 2,
        workspacePaths: [workspace],
        cwd: workspace,
      },
      { hubHome },
    );
    expect(result).toEqual({});
  });

  test("Stop continues once when unread messages exist and acks them", async () => {
    const { hubHome, workspace, http, dsh } = await setupWithDaemon();
    await http.sendMessage({
      fromAgentId: dsh.agentId,
      room: workspace,
      to: "agy",
      kind: "reply",
      summary: "Tests passed",
      body: "26/26 green.",
    });

    const first = await handleHookEvent(
      {
        hookEventName: "Stop",
        terminationReason: "NO_TOOL_CALL",
        continuationActive: false,
        workspacePaths: [workspace],
        cwd: workspace,
      },
      { hubHome },
    );
    expect(first.decision).toBe("continue");
    expect(first.reason).toContain("[agent-hub inbox]");
    expect(first.reason).toContain("Tests passed");

    const second = await handleHookEvent(
      {
        hookEventName: "Stop",
        terminationReason: "NO_TOOL_CALL",
        continuationActive: false,
        workspacePaths: [workspace],
        cwd: workspace,
      },
      { hubHome },
    );
    expect(second).toEqual({});
  });

  test("Stop returns empty object when continuationActive is true or terminationReason is not NO_TOOL_CALL", async () => {
    const { hubHome, workspace, http, dsh } = await setupWithDaemon();
    await http.sendMessage({
      fromAgentId: dsh.agentId,
      room: workspace,
      to: "agy",
      summary: "Do not loop",
      body: "Leave in inbox.",
    });

    const active = await handleHookEvent(
      {
        hookEventName: "Stop",
        terminationReason: "NO_TOOL_CALL",
        continuationActive: true,
        workspacePaths: [workspace],
        cwd: workspace,
      },
      { hubHome },
    );
    expect(active).toEqual({});

    const errored = await handleHookEvent(
      {
        hookEventName: "Stop",
        terminationReason: "ERROR",
        continuationActive: false,
        workspacePaths: [workspace],
        cwd: workspace,
      },
      { hubHome },
    );
    expect(errored).toEqual({});
  });

  test("returns empty object quickly without spawning daemon when hub is not running", async () => {
    const hubHome = mkdtempSync(path.join(tmpdir(), "hub-agy-offline-"));
    const workspace = mkdtempSync(path.join(tmpdir(), "hub-agy-ws-offline-"));
    tempDirs.push(hubHome, workspace);

    const start = Date.now();
    const result = await handleHookEvent(
      {
        hookEventName: "PreInvocation",
        invocationNum: 0,
        workspacePaths: [workspace],
        cwd: workspace,
      },
      { hubHome },
    );
    expect(result).toEqual({});
    expect(Date.now() - start).toBeLessThan(1_000);
    expect(existsSync(hubMetadataPath(hubHome))).toBe(false);
  });
});
