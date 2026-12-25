import { describe, expect, test } from "bun:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { AgentEndpoint } from "@agent-hub/core";
import { handleHubSessionsRequest, registerHubSessionsApi } from "../src/sessions-api.ts";
import {
  formatHubSessionMention,
  HUB_SESSIONS_PATH,
  parseHubPeerSessions,
  selectHubPeerSessions,
} from "../src/sessions.ts";
import { createHubSessionSource, harnessDisplayName } from "../src/client/source.ts";
import { zh, type HubPickerLocaleKey } from "../src/client/locales.ts";

function endpoint(
  overrides: Partial<AgentEndpoint> & Pick<AgentEndpoint, "agentId">,
): AgentEndpoint {
  return {
    agentId: overrides.agentId,
    room: "F:/workspace/demo",
    name: overrides.name ?? overrides.agentId,
    harness: overrides.harness ?? "agy",
    deliveryMode: overrides.deliveryMode ?? "push",
    status: overrides.status ?? "idle",
    capabilities: overrides.capabilities ?? ["code"],
    lastSeenAt: overrides.lastSeenAt ?? "2026-12-25T00:00:00.000Z",
    registeredAt: overrides.registeredAt ?? "2026-12-25T00:00:00.000Z",
    ...(overrides.title !== undefined ? { title: overrides.title } : {}),
  };
}

const t = (key: HubPickerLocaleKey): string => zh[key];

describe("Hub peer session selection", () => {
  test("keeps online non-DSH sessions, trims titles, and drops duplicates", () => {
    const selected = selectHubPeerSessions([
      endpoint({ agentId: "agy-1", name: "agy", title: "  修复登录  ", harness: "agy" }),
      endpoint({ agentId: "dsh-1", name: "dsh", title: "本机会话", harness: "dsh" }),
      endpoint({ agentId: "codex-1", name: "codex", status: "busy", harness: "codex" }),
      endpoint({ agentId: "pi-1", name: "pi", status: "offline", harness: "pi" }),
      endpoint({ agentId: "agy-1", name: "duplicate", harness: "agy" }),
      endpoint({ agentId: "custom-1", name: "custom", title: "   ", harness: "custom" }),
    ]);
    expect(selected).toEqual([
      { agentId: "agy-1", name: "agy", title: "修复登录", harness: "agy", status: "idle" },
      { agentId: "codex-1", name: "codex", harness: "codex", status: "busy" },
      { agentId: "custom-1", name: "custom", harness: "custom", status: "idle" },
    ]);
  });

  test("validates the browser-facing payload", () => {
    expect(
      parseHubPeerSessions({
        sessions: [
          { agentId: "agy-1", name: " agy ", title: " 任务 ", harness: "agy", status: "idle" },
          { agentId: "codex-1", name: "codex", harness: "codex", status: "offline" },
          { agentId: "", name: "bad", harness: "agy", status: "idle" },
          null,
        ],
      }),
    ).toEqual([{ agentId: "agy-1", name: "agy", title: "任务", harness: "agy", status: "idle" }]);
    expect(parseHubPeerSessions("not an object")).toEqual([]);
    expect(parseHubPeerSessions({ nope: [] })).toEqual([]);
  });
});

describe("Hub session mentions", () => {
  test("encodes the agent id and escapes the label", () => {
    expect(formatHubSessionMention({ agentId: "agy-a1b2c3d4", label: "修复登录" })).toBe(
      "@[修复登录](agent-hub:agy-a1b2c3d4)",
    );
    expect(formatHubSessionMention({ agentId: "custom:team/a b", label: "a]b\\c\nd" })).toBe(
      "@[a\\]b\\\\c d](agent-hub:custom%3Ateam%2Fa%20b)",
    );
    expect(formatHubSessionMention({ agentId: "codex-1" })).toBe("@[codex-1](agent-hub:codex-1)");
    expect(() => formatHubSessionMention({ agentId: "   " })).toThrow();
  });
});

describe("Hub @ picker source", () => {
  const peers = [
    { agentId: "agy-a1", name: "agy", title: "修复登录", harness: "agy", status: "idle" as const },
    { agentId: "codex-b2", name: "codex", harness: "codex", status: "busy" as const },
  ];

  async function candidates(query: string) {
    const source = createHubSessionSource({ t, loadSessions: async () => peers });
    return source.candidates(
      { sessionId: "session-1" },
      { query, signal: new AbortController().signal },
    );
  }

  test("maps peers into grouped session rows and filters by title, alias, harness, or id", async () => {
    expect(await candidates("")).toEqual([
      {
        name: "agy",
        label: "修复登录",
        value: "agy-a1",
        icon: "session",
        section: "其他 Harness 会话",
        description: "Antigravity · 在线",
      },
      {
        name: "codex",
        label: "codex",
        value: "codex-b2",
        icon: "session",
        section: "其他 Harness 会话",
        description: "Codex · 忙碌",
      },
    ]);
    expect((await candidates("Codex")).map((row) => row.value)).toEqual(["codex-b2"]);
    expect((await candidates("登录")).map((row) => row.value)).toEqual(["agy-a1"]);
    expect((await candidates("antigravity")).map((row) => row.value)).toEqual(["agy-a1"]);
    expect((await candidates("codex-b2")).map((row) => row.value)).toEqual(["codex-b2"]);
    expect(await candidates("missing")).toEqual([]);
    expect(harnessDisplayName("claude-code")).toBe("Claude Code");
    expect(harnessDisplayName("mystery")).toBe("mystery");
  });

  test("picks an atomic mention chip and serializes it unchanged", async () => {
    const [row] = await candidates("登录");
    expect(row).toBeDefined();
    const source = createHubSessionSource({ t, loadSessions: async () => peers });
    const outcome = source.onPick({
      candidate: row!,
      session: { sessionId: "session-1" },
      action: "pick",
    });
    const mention = "@[修复登录](agent-hub:agy-a1)";
    expect(outcome).toEqual({
      insert: {
        source: "agent-hub",
        ref: mention,
        label: "修复登录",
        appearance: "session",
        clipboardText: mention,
      },
    });
    expect(source.codec.clipboardText(mention)).toBe(mention);
    expect(await source.codec.serialize(mention, new AbortController().signal)).toBe(mention);
    const aborted = new AbortController();
    aborted.abort();
    await expect(source.codec.serialize(mention, aborted.signal)).rejects.toBeDefined();
  });
});

function fakeRequest(method: string, url: string): IncomingMessage {
  return { method, url } as unknown as IncomingMessage;
}

function fakeResponse() {
  let status = 0;
  let body = "";
  const response = {
    writableEnded: false,
    destroyed: false,
    writeHead(code: number) {
      status = code;
      return this;
    },
    end(chunk?: string) {
      if (chunk !== undefined) body = chunk;
      this.writableEnded = true;
      return this;
    },
    once() {
      return this;
    },
  };
  return {
    response: response as unknown as ServerResponse,
    result: () => ({ status, body: body ? (JSON.parse(body) as unknown) : undefined }),
  };
}

describe("Hub sessions route", () => {
  const agent = { id: "agent-1" } as unknown as Agent;

  test("lists peers for a known session and rejects malformed requests", async () => {
    const deps = {
      resolveAgent: (id: string) => (id === "session-1" ? agent : undefined),
      listPeers: async () => [
        { agentId: "agy-1", name: "agy", harness: "agy", status: "idle" as const },
      ],
    };
    let fake = fakeResponse();
    await handleHubSessionsRequest(
      fakeRequest("GET", `${HUB_SESSIONS_PATH}?session=session-1`),
      fake.response,
      deps,
    );
    expect(fake.result()).toEqual({
      status: 200,
      body: { sessions: [{ agentId: "agy-1", name: "agy", harness: "agy", status: "idle" }] },
    });

    fake = fakeResponse();
    await handleHubSessionsRequest(fakeRequest("GET", HUB_SESSIONS_PATH), fake.response, deps);
    expect(fake.result().status).toBe(400);

    fake = fakeResponse();
    await handleHubSessionsRequest(
      fakeRequest("GET", `${HUB_SESSIONS_PATH}?session=unknown`),
      fake.response,
      deps,
    );
    expect(fake.result().status).toBe(404);

    fake = fakeResponse();
    await handleHubSessionsRequest(
      fakeRequest("POST", `${HUB_SESSIONS_PATH}?session=session-1`),
      fake.response,
      deps,
    );
    expect(fake.result().status).toBe(405);
  });

  test("registers an authenticated owner-only exact route and disposes it with the scope", () => {
    const routes: Array<{
      kind: string;
      path: string;
      auth: string;
      handler: (request: IncomingMessage, response: ServerResponse, peer?: unknown) => unknown;
    }> = [];
    const cleanups: Array<() => void> = [];
    const scope = {
      get: (name: string) =>
        name === "webServer"
          ? {
              register: (route: (typeof routes)[number]) => {
                routes.push(route);
                return () => {
                  const index = routes.indexOf(route);
                  if (index >= 0) routes.splice(index, 1);
                };
              },
            }
          : undefined,
      effect: (callback: () => unknown) => {
        const dispose = callback();
        if (typeof dispose === "function") cleanups.push(dispose as () => void);
      },
    };
    const ctx = {
      inject: (_names: string[], callback: (scope: unknown) => void) => callback(scope),
    } as unknown as Context;
    registerHubSessionsApi(ctx, {
      resolveAgent: () => agent,
      listPeers: async () => [],
    });
    expect(routes).toHaveLength(1);
    expect(routes[0]?.kind).toBe("exact");
    expect(routes[0]?.path).toBe(HUB_SESSIONS_PATH);
    expect(routes[0]?.auth).toBe("required");
    const fake = fakeResponse();
    routes[0]?.handler(
      fakeRequest("GET", `${HUB_SESSIONS_PATH}?session=session-1`),
      fake.response,
      { principal: { kind: "guest" } },
    );
    expect(fake.result().status).toBe(403);
    for (const cleanup of cleanups) cleanup();
    expect(routes).toHaveLength(0);
  });
});
