import { describe, expect, test } from "bun:test";
import {
  DEFAULT_CLAIM_TTL_MS,
  DEFAULT_IDLE_TTL_MS,
  DEFAULT_LEASE_TTL_MS,
  DEFAULT_MAX_HOPS,
  HUB_PROTOCOL_VERSION,
  HubMetadataSchema,
  PatchBlackboardRequestSchema,
  RegisterAgentRequestSchema,
  SendMessageRequestSchema,
  UpdateAgentRequestSchema,
  WsClientFrameSchema,
  WsServerFrameSchema,
} from "../src/index.ts";

describe("protocol constants and schemas", () => {
  test("exports expected default constants", () => {
    expect(HUB_PROTOCOL_VERSION).toBe(1);
    expect(DEFAULT_MAX_HOPS).toBe(6);
    expect(DEFAULT_IDLE_TTL_MS).toBe(600_000);
    expect(DEFAULT_LEASE_TTL_MS).toBe(60_000);
    expect(DEFAULT_CLAIM_TTL_MS).toBe(300_000);
  });

  test("HubMetadataSchema validates valid metadata and rejects invalid port", () => {
    const valid = HubMetadataSchema.parse({
      pid: 1234,
      host: "127.0.0.1",
      port: 45678,
      token: "abc123",
      protocolVersion: 1,
      startedAt: "2026-12-25T08:00:00.000Z",
    });
    expect(valid.port).toBe(45678);

    expect(() =>
      HubMetadataSchema.parse({
        pid: 1234,
        host: "127.0.0.1",
        port: 0,
        token: "abc",
        protocolVersion: 1,
        startedAt: "2026-12-25T08:00:00.000Z",
      }),
    ).toThrow();
  });

  test("SendMessageRequestSchema defaults offlinePolicy to strict and kind to task", () => {
    const parsed = SendMessageRequestSchema.parse({
      fromAgentId: "agy-1",
      to: "dsh",
      summary: "Review parser",
      body: "Check edge cases in src/parser.ts",
    });
    expect(parsed.offlinePolicy).toBe("strict");
    expect(parsed.kind).toBe("task");
    expect(parsed.files).toEqual([]);
    expect(parsed.artifacts).toEqual([]);
  });

  test("RegisterAgentRequestSchema rejects unknown harness kind", () => {
    expect(() =>
      RegisterAgentRequestSchema.parse({
        room: "f:/repo",
        harness: "unknown-harness",
        deliveryMode: "push",
      }),
    ).toThrow();
  });

  test("PatchBlackboardRequestSchema accepts partial updates", () => {
    const parsed = PatchBlackboardRequestSchema.parse({
      room: "f:/repo",
      goal: "Connect agy and dsh",
      decisions: ["Use Option A detached daemon"],
    });
    expect(parsed.goal).toBe("Connect agy and dsh");
    expect(parsed.activeFiles).toBeUndefined();
  });

  test("WebSocket frame schemas parse client and server frames", () => {
    const auth = WsClientFrameSchema.parse({ type: "auth", token: "secret" });
    expect(auth.type).toBe("auth");

    const update = WsClientFrameSchema.parse({
      type: "update",
      payload: { name: "reviewer", title: "Fix parser bug" },
    });
    expect(update.type).toBe("update");

    const clearTitle = UpdateAgentRequestSchema.parse({ title: null });
    expect(clearTitle.title).toBeNull();

    const regWithTitle = RegisterAgentRequestSchema.parse({
      room: "f:/repo",
      harness: "dsh",
      deliveryMode: "push",
      title: "排查 DeepLX 服务失效",
    });
    expect(regWithTitle.title).toBe("排查 DeepLX 服务失效");

    const ping = WsServerFrameSchema.parse({ type: "pong", ts: 123 });
    expect(ping.type).toBe("pong");

    const updated = WsServerFrameSchema.parse({
      type: "agent.updated",
      agent: {
        agentId: "dsh-1",
        room: "f:/repo",
        name: "reviewer",
        title: "Fix parser bug",
        harness: "dsh",
        deliveryMode: "push",
        status: "idle",
        capabilities: [],
        lastSeenAt: "2026-12-25T08:00:00.000Z",
        registeredAt: "2026-12-25T08:00:00.000Z",
      },
    });
    expect(updated.type).toBe("agent.updated");
  });
});
