import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import WebSocket from "ws";
import {
  HUB_PROTOCOL_VERSION,
  HubMetadataSchema,
  hubMetadataPath,
  type AgentEndpoint,
  type HubMessage,
  type WsServerFrame,
} from "@agent-hub/core";
import { startDaemon, type DaemonHandle } from "../src/server.ts";

const tempDirs: string[] = [];
const daemons: DaemonHandle[] = [];

async function makeDaemon(
  opts: { idleTtlMs?: number; leaseTtlMs?: number; writeMetadata?: boolean } = {},
) {
  const dir = mkdtempSync(path.join(tmpdir(), "hub-daemon-"));
  tempDirs.push(dir);
  const daemon = await startDaemon({
    hubHome: dir,
    idleTtlMs: opts.idleTtlMs ?? 60_000,
    leaseTtlMs: opts.leaseTtlMs ?? 60_000,
    writeMetadata: opts.writeMetadata ?? true,
  });
  daemons.push(daemon);
  return { dir, daemon };
}

function authHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };
}

async function registerPullAgent(
  daemon: DaemonHandle,
  payload: { room: string; harness: string; name?: string; agentId?: string },
): Promise<AgentEndpoint> {
  const res = await fetch(`${daemon.baseUrl}/v1/agents/register`, {
    method: "POST",
    headers: authHeaders(daemon.token),
    body: JSON.stringify({ ...payload, deliveryMode: "pull" }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { agent: AgentEndpoint };
  return body.agent;
}

function openWsClient(daemon: DaemonHandle): Promise<{
  ws: WebSocket;
  frames: WsServerFrame[];
  waitForFrame: (
    predicate: (f: WsServerFrame) => boolean,
    timeoutMs?: number,
  ) => Promise<WsServerFrame>;
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(daemon.wsUrl);
    const frames: WsServerFrame[] = [];
    const waiters: Array<{
      predicate: (f: WsServerFrame) => boolean;
      resolve: (f: WsServerFrame) => void;
    }> = [];

    ws.on("message", (data) => {
      const frame = JSON.parse(String(data)) as WsServerFrame;
      frames.push(frame);
      for (let i = waiters.length - 1; i >= 0; i--) {
        const w = waiters[i];
        if (w && w.predicate(frame)) {
          waiters.splice(i, 1);
          w.resolve(frame);
        }
      }
    });

    ws.once("open", () => {
      resolve({
        ws,
        frames,
        waitForFrame(predicate, timeoutMs = 3_000) {
          const existing = frames.find(predicate);
          if (existing) return Promise.resolve(existing);
          return new Promise((res, rej) => {
            const timer = setTimeout(
              () => rej(new Error("Timed out waiting for WS frame")),
              timeoutMs,
            );
            waiters.push({
              predicate,
              resolve: (f) => {
                clearTimeout(timer);
                res(f);
              },
            });
          });
        },
      });
    });
    ws.once("error", reject);
  });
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

describe("hub-daemon", () => {
  test("writes valid hub.json, authenticates /health, and cleans up metadata on close", async () => {
    const { dir, daemon } = await makeDaemon();
    const metaPath = hubMetadataPath(dir);
    expect(existsSync(metaPath)).toBe(true);
    const meta = HubMetadataSchema.parse(JSON.parse(readFileSync(metaPath, "utf8")));
    expect(meta.port).toBe(daemon.port);
    expect(meta.protocolVersion).toBe(HUB_PROTOCOL_VERSION);

    const unauth = await fetch(`${daemon.baseUrl}/health`);
    expect(unauth.status).toBe(401);

    const ok = await fetch(`${daemon.baseUrl}/health`, {
      headers: { Authorization: `Bearer ${daemon.token}` },
    });
    expect(ok.status).toBe(200);
    const health = (await ok.json()) as {
      ok: boolean;
      protocolVersion: number;
      onlineAgents: number;
    };
    expect(health.ok).toBe(true);
    expect(health.protocolVersion).toBe(HUB_PROTOCOL_VERSION);
    expect(health.onlineAgents).toBe(0);

    await daemon.close();
    daemons.pop();
    expect(existsSync(metaPath)).toBe(false);
  });

  test("enforces room isolation, auto-suffixes colliding names, and rejects offline/ambiguous targets", async () => {
    const { daemon } = await makeDaemon();
    const agy = await registerPullAgent(daemon, { room: "f:/repo-a", harness: "agy" });
    const dsh1 = await registerPullAgent(daemon, { room: "f:/repo-a", harness: "dsh" });
    const dsh2 = await registerPullAgent(daemon, { room: "f:/repo-a", harness: "dsh" });
    const other = await registerPullAgent(daemon, { room: "f:/repo-b", harness: "pi" });

    expect(dsh1.name).toBe("dsh");
    expect(dsh2.name).toBe("dsh-2");
    expect(other.room).toBe("f:/repo-b");

    // Cross-room target is offline in repo-a
    const offlineRes = await fetch(`${daemon.baseUrl}/v1/messages`, {
      method: "POST",
      headers: authHeaders(daemon.token),
      body: JSON.stringify({
        fromAgentId: agy.agentId,
        to: "pi",
        summary: "Hi",
        body: "Should fail",
      }),
    });
    expect(offlineRes.status).toBe(404);
    const offlineErr = (await offlineRes.json()) as { error: { code: string } };
    expect(offlineErr.error.code).toBe("TARGET_OFFLINE");

    // Two dsh agents online -> matching harness "dsh" vs exact name "dsh"
    // Exact name "dsh" matches uniquely to dsh1. Now unregister dsh1 and register two custom-named dsh instances.
    await fetch(`${daemon.baseUrl}/v1/agents/${encodeURIComponent(dsh1.agentId)}`, {
      method: "DELETE",
      headers: authHeaders(daemon.token),
    });
    await registerPullAgent(daemon, { room: "f:/repo-a", harness: "dsh", name: "coder" });
    await registerPullAgent(daemon, { room: "f:/repo-a", harness: "dsh", name: "reviewer" });

    const ambiguousRes = await fetch(`${daemon.baseUrl}/v1/messages`, {
      method: "POST",
      headers: authHeaders(daemon.token),
      body: JSON.stringify({
        fromAgentId: agy.agentId,
        to: "dsh",
        summary: "Ambiguous",
        body: "Which dsh?",
      }),
    });
    expect(ambiguousRes.status).toBe(409);
    const ambiguousErr = (await ambiguousRes.json()) as { error: { code: string } };
    expect(ambiguousErr.error.code).toBe("AMBIGUOUS_TARGET");
  });

  test("delivers messages via WebSocket push and wakes HTTP long-poll waiters", async () => {
    const { daemon } = await makeDaemon();
    const agy = await registerPullAgent(daemon, { room: "f:/repo", harness: "agy" });
    const dshClient = await openWsClient(daemon);
    try {
      dshClient.ws.send(JSON.stringify({ type: "auth", token: daemon.token }));
      await dshClient.waitForFrame((f) => f.type === "auth.ok");

      dshClient.ws.send(
        JSON.stringify({
          type: "register",
          payload: { room: "f:/repo", harness: "dsh", deliveryMode: "push", agentId: "dsh-ws-1" },
        }),
      );
      await dshClient.waitForFrame((f) => f.type === "registered");

      // Agy sends task to dsh via HTTP -> dsh receives via WS push
      const sendRes = await fetch(`${daemon.baseUrl}/v1/messages`, {
        method: "POST",
        headers: authHeaders(daemon.token),
        body: JSON.stringify({
          fromAgentId: agy.agentId,
          to: "dsh",
          summary: "Check types",
          body: "Inspect src/types.ts",
        }),
      });
      expect(sendRes.status).toBe(201);
      const sent = (await sendRes.json()) as { message: HubMessage };

      const delivered = await dshClient.waitForFrame(
        (f) => f.type === "message.deliver" && f.message.messageId === sent.message.messageId,
      );
      expect(delivered.type).toBe("message.deliver");

      // Acknowledge message from dsh
      dshClient.ws.send(JSON.stringify({ type: "ack", messageId: sent.message.messageId }));

      // Agy starts long-poll BEFORE dsh sends reply
      const waitPromise = fetch(
        `${daemon.baseUrl}/v1/agents/${encodeURIComponent(agy.agentId)}/inbox?thread_id=${encodeURIComponent(sent.message.threadId)}&wait_ms=5000`,
        { headers: { Authorization: `Bearer ${daemon.token}` } },
      );

      await new Promise((r) => setTimeout(r, 50));

      dshClient.ws.send(
        JSON.stringify({
          type: "send",
          requestId: "req-reply",
          payload: {
            fromAgentId: "dsh-ws-1",
            to: agy.agentId,
            threadId: sent.message.threadId,
            kind: "reply",
            summary: "Types look good",
            body: "No issues found.",
          },
        }),
      );

      const waitRes = await waitPromise;
      expect(waitRes.status).toBe(200);
      const waitBody = (await waitRes.json()) as { messages: HubMessage[] };
      expect(waitBody.messages).toHaveLength(1);
      expect(waitBody.messages[0]?.summary).toBe("Types look good");
    } finally {
      dshClient.ws.close();
    }
  });

  test("halts thread when hop limit is exceeded and notifies via WS", async () => {
    const { daemon } = await makeDaemon();
    const agy = await registerPullAgent(daemon, { room: "f:/repo", harness: "agy" });
    const dshClient = await openWsClient(daemon);
    try {
      dshClient.ws.send(JSON.stringify({ type: "auth", token: daemon.token }));
      await dshClient.waitForFrame((f) => f.type === "auth.ok");
      dshClient.ws.send(
        JSON.stringify({
          type: "register",
          payload: { room: "f:/repo", harness: "dsh", deliveryMode: "push", agentId: "dsh-hop" },
        }),
      );
      await dshClient.waitForFrame((f) => f.type === "registered");

      const first = await fetch(`${daemon.baseUrl}/v1/messages`, {
        method: "POST",
        headers: authHeaders(daemon.token),
        body: JSON.stringify({
          fromAgentId: agy.agentId,
          to: "dsh-hop",
          summary: "Start",
          body: "hop 0",
          maxHops: 2,
        }),
      });
      const firstBody = (await first.json()) as { message: HubMessage };
      const threadId = firstBody.message.threadId;

      const second = await fetch(`${daemon.baseUrl}/v1/messages`, {
        method: "POST",
        headers: authHeaders(daemon.token),
        body: JSON.stringify({
          fromAgentId: "dsh-hop",
          to: agy.agentId,
          threadId,
          kind: "reply",
          summary: "Reply 1",
          body: "hop 1",
        }),
      });
      expect(second.status).toBe(201);

      const third = await fetch(`${daemon.baseUrl}/v1/messages`, {
        method: "POST",
        headers: authHeaders(daemon.token),
        body: JSON.stringify({
          fromAgentId: agy.agentId,
          to: "dsh-hop",
          threadId,
          kind: "question",
          summary: "Too many hops",
          body: "hop 2",
        }),
      });
      expect(third.status).toBe(409);
      const err = (await third.json()) as { error: { code: string } };
      expect(err.error.code).toBe("THREAD_HALTED");

      const haltedFrame = await dshClient.waitForFrame(
        (f) => f.type === "thread.halted" && f.event.threadId === threadId,
      );
      expect(haltedFrame.type).toBe("thread.halted");
    } finally {
      dshClient.ws.close();
    }
  });

  test("supports blackboard patch/get and file claim conflicts", async () => {
    const { daemon } = await makeDaemon();
    const agy = await registerPullAgent(daemon, { room: "f:/repo", harness: "agy" });
    const dsh = await registerPullAgent(daemon, { room: "f:/repo", harness: "dsh" });

    const patchRes = await fetch(`${daemon.baseUrl}/v1/rooms/blackboard`, {
      method: "PATCH",
      headers: authHeaders(daemon.token),
      body: JSON.stringify({ room: "f:/repo", goal: "Ship MVP", updatedBy: "agy" }),
    });
    expect(patchRes.status).toBe(200);

    const getRes = await fetch(
      `${daemon.baseUrl}/v1/rooms/blackboard?room=${encodeURIComponent("f:/repo")}`,
      { headers: { Authorization: `Bearer ${daemon.token}` } },
    );
    expect(getRes.status).toBe(200);
    const bb = (await getRes.json()) as { blackboard: { goal?: string } };
    expect(bb.blackboard.goal).toBe("Ship MVP");

    const claim1 = await fetch(`${daemon.baseUrl}/v1/rooms/claims`, {
      method: "POST",
      headers: authHeaders(daemon.token),
      body: JSON.stringify({
        room: "f:/repo",
        agentId: agy.agentId,
        files: ["src/app.ts"],
        reason: "Refactoring",
      }),
    });
    expect(claim1.status).toBe(200);

    const claim2 = await fetch(`${daemon.baseUrl}/v1/rooms/claims`, {
      method: "POST",
      headers: authHeaders(daemon.token),
      body: JSON.stringify({
        room: "f:/repo",
        agentId: dsh.agentId,
        files: ["src/app.ts"],
      }),
    });
    expect(claim2.status).toBe(409);
    const conflict = (await claim2.json()) as { error: { code: string } };
    expect(conflict.error.code).toBe("FILE_CONFLICT");

    await fetch(`${daemon.baseUrl}/v1/rooms/claims`, {
      method: "DELETE",
      headers: authHeaders(daemon.token),
      body: JSON.stringify({ room: "f:/repo", agentId: agy.agentId, files: ["src/app.ts"] }),
    });

    const claim3 = await fetch(`${daemon.baseUrl}/v1/rooms/claims`, {
      method: "POST",
      headers: authHeaders(daemon.token),
      body: JSON.stringify({
        room: "f:/repo",
        agentId: dsh.agentId,
        files: ["src/app.ts"],
      }),
    });
    expect(claim3.status).toBe(200);
  });

  test("supports PATCH profile updates and resolves targets by title, substring, and harness prefix", async () => {
    const { daemon } = await makeDaemon();
    const agy = await registerPullAgent(daemon, { room: "f:/repo", harness: "agy" });
    const dsh1 = await registerPullAgent(daemon, {
      room: "f:/repo",
      harness: "dsh",
      name: "coder",
    });
    const dsh2 = await registerPullAgent(daemon, {
      room: "f:/repo",
      harness: "dsh",
      name: "fixer",
    });
    const pi1 = await registerPullAgent(daemon, {
      room: "f:/repo",
      harness: "pi",
      name: "helper",
    });

    // PATCH rename & set titles
    const patch1 = await fetch(`${daemon.baseUrl}/v1/agents/${encodeURIComponent(dsh1.agentId)}`, {
      method: "PATCH",
      headers: authHeaders(daemon.token),
      body: JSON.stringify({ name: "reviewer", title: "升级 nsh 至 v0.9.0" }),
    });
    expect(patch1.status).toBe(200);
    const patched1 = (await patch1.json()) as { agent: AgentEndpoint };
    expect(patched1.agent.name).toBe("reviewer");
    expect(patched1.agent.title).toBe("升级 nsh 至 v0.9.0");

    await fetch(`${daemon.baseUrl}/v1/agents/${encodeURIComponent(dsh2.agentId)}`, {
      method: "PATCH",
      headers: authHeaders(daemon.token),
      body: JSON.stringify({ title: "排查 DeepLX 服务失效" }),
    });
    await fetch(`${daemon.baseUrl}/v1/agents/${encodeURIComponent(pi1.agentId)}`, {
      method: "PATCH",
      headers: authHeaders(daemon.token),
      body: JSON.stringify({ title: "DeepLX 代理调研" }),
    });

    // 1. Exact title match
    const exactTitleRes = await fetch(`${daemon.baseUrl}/v1/messages`, {
      method: "POST",
      headers: authHeaders(daemon.token),
      body: JSON.stringify({
        fromAgentId: agy.agentId,
        to: "升级 nsh 至 v0.9.0",
        summary: "Check changelog",
        body: "Verify breaking changes.",
      }),
    });
    expect(exactTitleRes.status).toBe(201);
    const exactTitleBody = (await exactTitleRes.json()) as { message: HubMessage };
    expect(exactTitleBody.message.toAgentId).toBe(dsh1.agentId);

    // 2. Ambiguous substring across harnesses returns AMBIGUOUS_TARGET with titles
    const ambigSub = await fetch(`${daemon.baseUrl}/v1/messages`, {
      method: "POST",
      headers: authHeaders(daemon.token),
      body: JSON.stringify({
        fromAgentId: agy.agentId,
        to: "deeplx",
        summary: "Status?",
        body: "Which DeepLX session?",
      }),
    });
    expect(ambigSub.status).toBe(409);
    const ambigSubErr = (await ambigSub.json()) as {
      error: { code: string; details?: { candidates?: Array<{ title?: string }> } };
    };
    expect(ambigSubErr.error.code).toBe("AMBIGUOUS_TARGET");
    expect(ambigSubErr.error.details?.candidates?.map((c) => c.title).sort()).toEqual([
      "DeepLX 代理调研",
      "排查 DeepLX 服务失效",
    ]);

    // 3. harness:keyword disambiguates cleanly
    const prefixRes = await fetch(`${daemon.baseUrl}/v1/messages`, {
      method: "POST",
      headers: authHeaders(daemon.token),
      body: JSON.stringify({
        fromAgentId: agy.agentId,
        to: "dsh:deeplx",
        summary: "Fix it",
        body: "Check DNS.",
      }),
    });
    expect(prefixRes.status).toBe(201);
    const prefixBody = (await prefixRes.json()) as { message: HubMessage };
    expect(prefixBody.message.toAgentId).toBe(dsh2.agentId);

    // 4. Clearing title with null removes title match
    const clearRes = await fetch(
      `${daemon.baseUrl}/v1/agents/${encodeURIComponent(dsh2.agentId)}`,
      {
        method: "PATCH",
        headers: authHeaders(daemon.token),
        body: JSON.stringify({ title: null }),
      },
    );
    expect(clearRes.status).toBe(200);
    const cleared = (await clearRes.json()) as { agent: AgentEndpoint };
    expect(cleared.agent.title).toBeUndefined();

    // Now "deeplx" uniquely matches pi1
    const afterClearRes = await fetch(`${daemon.baseUrl}/v1/messages`, {
      method: "POST",
      headers: authHeaders(daemon.token),
      body: JSON.stringify({
        fromAgentId: agy.agentId,
        to: "DeepLX",
        summary: "Still there?",
        body: "Ping pi.",
      }),
    });
    expect(afterClearRes.status).toBe(201);
    const afterClearBody = (await afterClearRes.json()) as { message: HubMessage };
    expect(afterClearBody.message.toAgentId).toBe(pi1.agentId);
  });

  test("long-poll unacked_only=true excludes previously acked messages on wakeup", async () => {
    const { daemon } = await makeDaemon();
    const agy = await registerPullAgent(daemon, { room: "f:/repo", harness: "agy" });
    const dsh = await registerPullAgent(daemon, { room: "f:/repo", harness: "dsh" });

    const firstRes = await fetch(`${daemon.baseUrl}/v1/messages`, {
      method: "POST",
      headers: authHeaders(daemon.token),
      body: JSON.stringify({
        fromAgentId: dsh.agentId,
        to: agy.agentId,
        summary: "Old message",
        body: "Already acked.",
      }),
    });
    const first = (await firstRes.json()) as { message: HubMessage };
    await fetch(
      `${daemon.baseUrl}/v1/messages/${encodeURIComponent(first.message.messageId)}/ack`,
      {
        method: "POST",
        headers: authHeaders(daemon.token),
      },
    );

    const waitPromise = fetch(
      `${daemon.baseUrl}/v1/agents/${encodeURIComponent(agy.agentId)}/inbox?unacked_only=true&wait_ms=5000`,
      { headers: { Authorization: `Bearer ${daemon.token}` } },
    );

    await new Promise((r) => setTimeout(r, 40));

    const secondRes = await fetch(`${daemon.baseUrl}/v1/messages`, {
      method: "POST",
      headers: authHeaders(daemon.token),
      body: JSON.stringify({
        fromAgentId: dsh.agentId,
        to: agy.agentId,
        summary: "New message",
        body: "Only this should arrive.",
      }),
    });
    const second = (await secondRes.json()) as { message: HubMessage };

    const waitRes = await waitPromise;
    expect(waitRes.status).toBe(200);
    const waitBody = (await waitRes.json()) as { messages: HubMessage[] };
    expect(waitBody.messages).toHaveLength(1);
    expect(waitBody.messages[0]?.messageId).toBe(second.message.messageId);
  });

  test("auto-shuts down after idleTtlMs with no online agents", async () => {
    const { dir } = await makeDaemon({ idleTtlMs: 120 });
    const metaPath = hubMetadataPath(dir);
    expect(existsSync(metaPath)).toBe(true);

    await new Promise((r) => setTimeout(r, 450));
    expect(existsSync(metaPath)).toBe(false);
    daemons.pop();
  });

  test("multiplexes several logical agents over one WebSocket with routed delivery, status and unregister", async () => {
    const { daemon } = await makeDaemon();
    const client = await openWsClient(daemon);
    const agy = await registerPullAgent(daemon, { room: "f:/repo", harness: "agy" });
    const sendFrame = (frame: unknown) => client.ws.send(JSON.stringify(frame));
    try {
      sendFrame({ type: "auth", token: daemon.token, capabilities: ["multiplex"] });
      const auth = await client.waitForFrame((f) => f.type === "auth.ok");
      expect(auth.type === "auth.ok" ? auth.capabilities : undefined).toContain("multiplex");

      sendFrame({
        type: "register",
        requestId: "reg-a",
        payload: {
          agentId: "shared-a",
          room: "f:/repo",
          name: "alpha",
          harness: "dsh",
          deliveryMode: "push",
        },
      });
      const regA = await client.waitForFrame(
        (f) => f.type === "registered" && f.requestId === "reg-a",
      );
      expect(regA.type === "registered" ? regA.agent.agentId : undefined).toBe("shared-a");
      sendFrame({
        type: "register",
        requestId: "reg-b",
        payload: {
          agentId: "shared-b",
          room: "f:/repo",
          name: "beta",
          harness: "pi",
          deliveryMode: "push",
        },
      });
      await client.waitForFrame((f) => f.type === "registered" && f.requestId === "reg-b");

      let online = daemon.service.listRoomAgents("f:/repo").filter((a) => a.status !== "offline");
      expect(online.map((a) => a.agentId).sort()).toEqual(
        [agy.agentId, "shared-a", "shared-b"].sort(),
      );

      const sentA = await fetch(`${daemon.baseUrl}/v1/messages`, {
        method: "POST",
        headers: authHeaders(daemon.token),
        body: JSON.stringify({
          fromAgentId: agy.agentId,
          to: "shared-a",
          summary: "For alpha",
          body: "Only alpha gets this.",
        }),
      });
      expect(sentA.status).toBe(201);
      const bodyA = (await sentA.json()) as { message: HubMessage };
      const deliveredA = await client.waitForFrame(
        (f) => f.type === "message.deliver" && f.message.messageId === bodyA.message.messageId,
      );
      expect(deliveredA.type === "message.deliver" ? deliveredA.agentId : undefined).toBe(
        "shared-a",
      );

      const sentB = await fetch(`${daemon.baseUrl}/v1/messages`, {
        method: "POST",
        headers: authHeaders(daemon.token),
        body: JSON.stringify({
          fromAgentId: agy.agentId,
          to: "shared-b",
          summary: "For beta",
          body: "Only beta gets this.",
        }),
      });
      expect(sentB.status).toBe(201);
      const bodyB = (await sentB.json()) as { message: HubMessage };
      const deliveredB = await client.waitForFrame(
        (f) => f.type === "message.deliver" && f.message.messageId === bodyB.message.messageId,
      );
      expect(deliveredB.type === "message.deliver" ? deliveredB.agentId : undefined).toBe(
        "shared-b",
      );

      sendFrame({ type: "status", agentId: "shared-a", status: "busy" });
      sendFrame({
        type: "update",
        agentId: "shared-b",
        payload: { title: "Beta title" },
      });
      await client.waitForFrame(
        (f) => f.type === "agent.updated" && f.agent.agentId === "shared-b",
      );
      online = daemon.service.listRoomAgents("f:/repo").filter((a) => a.status !== "offline");
      expect(online.find((a) => a.agentId === "shared-a")?.status).toBe("busy");
      expect(online.find((a) => a.agentId === "shared-a")?.title).toBeUndefined();
      expect(online.find((a) => a.agentId === "shared-b")?.title).toBe("Beta title");
      expect(online.find((a) => a.agentId === "shared-b")?.status).toBe("idle");

      sendFrame({ type: "ack", agentId: "shared-a", messageId: bodyA.message.messageId });
      const deadline = Date.now() + 1_500;
      while (
        daemon.service
          .listInbox("shared-a", { unackedOnly: true })
          .some((m) => m.messageId === bodyA.message.messageId)
      ) {
        if (Date.now() > deadline) throw new Error("Timed out waiting for routed ack");
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(
        daemon.service
          .listInbox("shared-b", { unackedOnly: true })
          .some((m) => m.messageId === bodyB.message.messageId),
      ).toBe(true);

      sendFrame({ type: "unregister", agentId: "shared-a", requestId: "unreg-a" });
      await client.waitForFrame((f) => f.type === "unregistered" && f.requestId === "unreg-a");
      online = daemon.service.listRoomAgents("f:/repo").filter((a) => a.status !== "offline");
      expect(online.map((a) => a.agentId).sort()).toEqual([agy.agentId, "shared-b"].sort());

      sendFrame({ type: "update", agentId: "shared-a", payload: { title: "Not owned" } });
      await client.waitForFrame((f) => f.type === "message.error" && f.code === "AGENT_NOT_FOUND");

      const closed = new Promise<void>((resolve) => client.ws.once("close", () => resolve()));
      client.ws.close();
      await closed;
      await new Promise((r) => setTimeout(r, 30));
      online = daemon.service.listRoomAgents("f:/repo").filter((a) => a.status !== "offline");
      expect(online.map((a) => a.agentId)).toEqual([agy.agentId]);
    } finally {
      client.ws.close();
    }
  });
});
