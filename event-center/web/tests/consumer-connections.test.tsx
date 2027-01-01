import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ToastProvider } from "../src/components/ui/primitives.tsx";

type Consumer = {
  id: string;
  name: string;
  status: "active" | "disabled";
  online: boolean;
  last_seen_at?: string | null;
  created_at: string;
  updated_at: string;
};

type ConnectionStatus = "pending" | "active" | "expired" | "revoked";

type Connection = {
  id: string;
  consumer_id: string;
  status: ConnectionStatus;
  created_at: string;
  expires_at: string;
  paired_at?: string | null;
  revoked_at?: string | null;
};

type RecordedRequest = { method: string; path: string };

type ConsumersPageModule = typeof import("../src/routes/consumers.tsx");

const CONSUMER: Consumer = {
  id: "con-1",
  name: "repo-inbox",
  status: "active",
  online: false,
  created_at: "2026-12-31T00:00:00Z",
  updated_at: "2026-12-31T00:00:00Z",
};
const OTHER_CONSUMER: Consumer = {
  id: "con-2",
  name: "second-inbox",
  status: "active",
  online: false,
  created_at: "2026-12-31T00:00:00Z",
  updated_at: "2026-12-31T00:00:00Z",
};

const SECRET_CODE = "one-time-code-7f3a9c";
const CONNECTION_URL = `https://events.example.test/connect#${SECRET_CODE}`;
const EXPIRES_AT = "2027-01-01T00:10:00Z";

type StubState = {
  consumers: Consumer[];
  connections: Record<string, Connection[]>;
  requests: RecordedRequest[];
  createOverride?: () => Response;
  revokeOverride?: (consumerId: string, connectionId: string) => Response | undefined;
  listOverride?: (consumerId: string) => Response | undefined;
  clipboard?:
    | { mode: "ok"; copied: string[] }
    | { mode: "reject" };
  nextConnectionId: number;
};

let stub: StubState;
let sdkClient: { setConfig: (config: Record<string, unknown>) => unknown };
let pageModule: ConsumersPageModule;
let originalFetch: typeof fetch;

function json(status: number, body?: unknown): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
  });
}

function problem(status: number, title: string, detail: string): Response {
  return json(status, { title, detail, status });
}

function installFetch() {
  originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    const method = request.method.toUpperCase();
    stub.requests.push({ method, path: `${url.pathname}${url.search}` });

    if (method === "GET" && url.pathname === "/api/v1/consumers") {
      return json(200, { items: stub.consumers });
    }

    const connectionsPath = /^\/api\/v1\/consumers\/([^/]+)\/connections$/;
    const connectionItemPath = /^\/api\/v1\/consumers\/([^/]+)\/connections\/([^/]+)$/;

    const collection = connectionsPath.exec(url.pathname);
    if (collection) {
      const consumerId = decodeURIComponent(collection[1]);
      if (method === "GET") {
        const override = stub.listOverride?.(consumerId);
        if (override) return override;
        return json(200, { items: stub.connections[consumerId] ?? [] });
      }
      if (method === "POST") {
        if (stub.createOverride) return stub.createOverride();
        const connection: Connection = {
          id: `conn-new-${stub.nextConnectionId++}`,
          consumer_id: consumerId,
          status: "pending",
          created_at: "2027-01-01T00:00:00Z",
          expires_at: EXPIRES_AT,
        };
        stub.connections[consumerId] = [connection, ...(stub.connections[consumerId] ?? [])];
        return json(201, {
          id: connection.id,
          consumer_id: consumerId,
          connection_url: CONNECTION_URL,
          expires_at: EXPIRES_AT,
        });
      }
    }

    const item = connectionItemPath.exec(url.pathname);
    if (item && method === "DELETE") {
      const consumerId = decodeURIComponent(item[1]);
      const connectionId = decodeURIComponent(item[2]);
      const override = stub.revokeOverride?.(consumerId, connectionId);
      if (override) return override;
      const existing = (stub.connections[consumerId] ?? []).find((c) => c.id === connectionId);
      if (!existing) return problem(404, "Not Found", "connection not found");
      existing.status = "revoked";
      existing.revoked_at = "2027-01-01T00:05:00Z";
      return json(204);
    }

    return problem(404, "Not Found", `unexpected ${method} ${url.pathname}`);
  }) as typeof fetch;
}

function installClipboard(mode: "ok" | "reject") {
  const copied: string[] = [];
  const clipboard =
    mode === "ok"
      ? { writeText: async (text: string) => { copied.push(text); } }
      : { writeText: async () => { throw new Error("clipboard denied"); } };
  Object.defineProperty(window.navigator, "clipboard", { value: clipboard, configurable: true });
  stub.clipboard = mode === "ok" ? { mode, copied } : { mode };
}

async function flush(ms = 0) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

async function waitFor<T>(probe: () => T | null | undefined | false, label = "condition", timeoutMs = 3000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}; html=${document.body.innerHTML.slice(-1500)}`);
    await flush(10);
  }
}

function buttons(root: ParentNode = document.body): HTMLButtonElement[] {
  return Array.from(root.querySelectorAll("button"));
}

function buttonWithText(text: string, root: ParentNode = document.body): HTMLButtonElement | undefined {
  return buttons(root).find((b) => (b.textContent ?? "").includes(text));
}

function buttonWithLabel(label: string, root: ParentNode = document.body): HTMLButtonElement | undefined {
  return buttons(root).find((b) => b.getAttribute("aria-label") === label);
}

async function click(el: Element | null | undefined) {
  if (!el) throw new Error("click target missing");
  await act(async () => {
    el.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true }));
  });
}

function bodyText(): string {
  return document.body.textContent ?? "";
}

function queryCacheDump(qc: QueryClient): string {
  return qc
    .getQueryCache()
    .getAll()
    .map((query) => JSON.stringify({ key: query.queryKey, data: query.state.data }))
    .join("\n");
}

type MountedPage = { qc: QueryClient; container: HTMLDivElement; root: Root };

async function mountPage(): Promise<MountedPage> {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const page: ReactElement = createElement(
    QueryClientProvider,
    { client: qc },
    createElement(ToastProvider, null, createElement(pageModule.ConsumersPage)),
  );
  await act(async () => {
    root.render(page);
  });
  await waitFor(() => bodyText().includes(CONSUMER.name), "consumer list");
  return { qc, container, root };
}

async function expandConnections(consumer: Consumer = CONSUMER) {
  const toggle = await waitFor(
    () => buttonWithLabel(`管理 ${consumer.name} 的订阅连接`),
    `connections toggle for ${consumer.name}`,
  );
  await click(toggle);
}

async function unmountPage(mounted: MountedPage | null) {
  if (!mounted) return;
  await act(async () => {
    mounted.root.unmount();
  });
  mounted.container.remove();
}

function assertNoSecretOutsideReveal(qc: QueryClient) {
  expect(queryCacheDump(qc)).not.toContain(SECRET_CODE);
  expect(queryCacheDump(qc)).not.toContain("connect#");
  expect(queryCacheDump(qc)).not.toContain(CONNECTION_URL);
  expect(window.location.href).toBe("http://localhost/consumers");
  expect(window.location.hash).toBe("");
  expect(window.location.search).toBe("");
  expect(window.localStorage.length).toBe(0);
  expect(window.sessionStorage.length).toBe(0);
  expect(document.cookie).toBe("");
}

beforeAll(async () => {
  const sdk = await import("@event-center/sdk/generated/client");
  sdkClient = sdk.client as unknown as { setConfig: (config: Record<string, unknown>) => unknown };
  pageModule = await import("../src/routes/consumers.tsx");
  installFetch();
});

afterAll(() => {
  globalThis.fetch = originalFetch;
  sdkClient.setConfig({ baseUrl: "/" });
});

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  window.history.replaceState(null, "", "/consumers");
  stub = {
    consumers: [CONSUMER],
    connections: { [CONSUMER.id]: [] },
    requests: [],
    nextConnectionId: 1,
  };
  installClipboard("ok");
  sdkClient.setConfig({ baseUrl: "http://localhost" });
});

let mounted: MountedPage | null = null;

afterEach(async () => {
  await unmountPage(mounted);
  mounted = null;
});

describe("consumer client presence", () => {
  test("separates connected, dropped and never-seen clients from the enabled state", async () => {
    stub.consumers = [
      { ...CONSUMER, online: true, last_seen_at: "2027-01-01T00:00:00Z" },
      { ...OTHER_CONSUMER, last_seen_at: "2026-12-30T08:00:00Z" },
      { ...OTHER_CONSUMER, id: "con-3", name: "third-inbox", status: "disabled", last_seen_at: null },
    ];
    mounted = await mountPage();
    const rows = Array.from(document.body.querySelectorAll("[data-consumer-presence]"));
    expect(rows.map((row) => row.getAttribute("data-consumer-presence"))).toEqual(["online", "offline", "offline"]);
    expect(rows[0].textContent).toContain("客户端已连接");
    expect(rows[0].textContent).toContain("最近在线 2027-01-01 00:00:00 UTC");
    expect(rows[1].textContent).toContain("无客户端连接");
    expect(rows[1].textContent).toContain("最近在线 2026-12-30 08:00:00 UTC");
    expect(rows[1].querySelector(".ec-badge-outline-warning")).toBeTruthy();
    expect(rows[2].textContent).toContain("暂无连接记录");
    expect(rows[2].querySelector(".ec-badge-soft")).toBeTruthy();
  });
});

describe("consumer connection issuance", () => {
  test("issues a link once, copies once, clears it and never caches or persists the link", async () => {
    mounted = await mountPage();
    const { qc } = mounted;

    const pageCopy = await bodyText();
    expect(pageCopy).toContain("自动绑定");
    expect(pageCopy).not.toContain("消费请求通过 consumer_id 选择目标");

    await expandConnections();
    const issue = await waitFor(
      () => buttonWithLabel(`为 ${CONSUMER.name} 签发连接`),
      "issue connection button",
    );
    expect(issue.textContent).toContain("签发连接");

    await click(issue);
    const linkNode = await waitFor(
      () => document.body.querySelector("[data-connection-link]"),
      "one-time link reveal",
    );
    expect(linkNode.textContent).toBe(CONNECTION_URL);
    expect(bodyText()).toContain("兑换截止");
    expect(bodyText()).toContain("2027-01-01 00:10:00 UTC");
    expect(bodyText()).toContain("10 分钟内有效");
    expect(bodyText()).toContain("仅可兑换一次");

    const posted = stub.requests.filter((r) => r.method === "POST");
    expect(posted.length).toBe(1);
    expect(posted[0].path).toBe("/api/v1/consumers/con-1/connections");

    // The list query gets metadata only; the secret never enters React Query or browser storage.
    await waitFor(
      () => (stub.connections[CONSUMER.id] ?? []).some((c) => c.id === "conn-new-1") && bodyText().includes("conn-new-1"),
      "connection list refresh",
    );
    const listCache = qc.getQueryCache().getAll().find((q) => JSON.stringify(q.queryKey) === JSON.stringify(["consumer-connections", "con-1"]));
    expect(listCache).toBeTruthy();
    expect(JSON.stringify(listCache?.state.data)).toContain("conn-new-1");
    expect(JSON.stringify(listCache?.state.data)).not.toContain(SECRET_CODE);
    expect(qc.getMutationCache().getAll().length).toBe(0);
    assertNoSecretOutsideReveal(qc);

    const copy = buttonWithText("复制链接");
    expect(copy).toBeTruthy();
    expect(copy?.disabled).toBe(false);
    await click(copy);

    await waitFor(() => document.body.querySelector("[data-connection-link]") === null, "modal close after copy");
    expect(stub.clipboard?.mode === "ok" ? stub.clipboard.copied : []).toEqual([CONNECTION_URL]);
    expect(stub.requests.every((r) => r.path.startsWith("/api/v1/consumers"))).toBe(true);
    expect(bodyText()).not.toContain(SECRET_CODE);
    expect(bodyText()).not.toContain("connect#");
    expect(bodyText()).toContain("已复制");
    expect(bodyText()).not.toContain(CONNECTION_URL);
    assertNoSecretOutsideReveal(qc);

    // There is no cached copy button left to press a second time.
    expect(buttonWithText("复制链接")).toBeUndefined();
    expect(buttonWithLabel(`为 ${CONSUMER.name} 签发连接`)?.disabled).toBe(false);
  });

  test("closing the reveal, clearing on page hide, and clipboard failure never keep the link", async () => {
    mounted = await mountPage();
    const { qc } = mounted;

    await expandConnections();
    await click(await waitFor(() => buttonWithLabel(`为 ${CONSUMER.name} 签发连接`), "issue button"));
    await waitFor(() => document.body.querySelector("[data-connection-link]"), "first reveal");
    await click(buttonWithLabel("关闭"));
    await waitFor(() => document.body.querySelector("[data-connection-link]") === null, "close clears reveal");
    expect(bodyText()).not.toContain(SECRET_CODE);
    assertNoSecretOutsideReveal(qc);

    // Issuing again creates a fresh connection instead of re-showing the previous link.
    await click(await waitFor(() => buttonWithLabel(`为 ${CONSUMER.name} 签发连接`), "issue button again"));
    await waitFor(() => document.body.querySelector("[data-connection-link]"), "second reveal");
    expect(stub.requests.filter((r) => r.method === "POST").length).toBe(2);

    await act(async () => {
      window.dispatchEvent(new window.Event("pagehide"));
    });
    await waitFor(() => document.body.querySelector("[data-connection-link]") === null, "pagehide clears reveal");
    expect(bodyText()).not.toContain(SECRET_CODE);
    assertNoSecretOutsideReveal(qc);

    // Clipboard failure keeps the reveal open for manual selection; closing clears it.
    installClipboard("reject");
    await click(await waitFor(() => buttonWithLabel(`为 ${CONSUMER.name} 签发连接`), "issue button for copy failure"));
    await waitFor(() => document.body.querySelector("[data-connection-link]"), "third reveal");
    await click(buttonWithText("复制链接"));
    await waitFor(() => bodyText().includes("复制失败"), "copy failure hint");
    expect(document.body.querySelector("[data-connection-link]")?.textContent).toBe(CONNECTION_URL);
    await click(buttonWithText("关闭"));
    await waitFor(() => document.body.querySelector("[data-connection-link]") === null, "manual close clears reveal");
    expect(bodyText()).not.toContain(SECRET_CODE);
  });

  test("shows issuance failures as an alert without revealing or caching any link", async () => {
    stub.createOverride = () => problem(409, "Conflict", "Consumer 已禁用，无法签发连接");
    mounted = await mountPage();
    const { qc } = mounted;

    await expandConnections();
    await click(await waitFor(() => buttonWithLabel(`为 ${CONSUMER.name} 签发连接`), "issue button"));
    const alert = await waitFor(() => document.body.querySelector('[role="alert"]'), "issue failure alert");
    expect(alert.textContent).toContain("Consumer 已禁用，无法签发连接");
    expect(alert.textContent).not.toContain(SECRET_CODE);
    expect(document.body.querySelector("[data-connection-link]")).toBeNull();
    expect(bodyText()).not.toContain("connect#");
    assertNoSecretOutsideReveal(qc);

    const issue = buttonWithLabel(`为 ${CONSUMER.name} 签发连接`);
    expect(issue?.disabled).toBe(false);
    expect(stub.requests.filter((r) => r.method === "POST").length).toBe(1);
  });
});

describe("consumer connection status and revocation", () => {
  const seededConnections: Connection[] = [
    {
      id: "conn-pending",
      consumer_id: CONSUMER.id,
      status: "pending",
      created_at: "2026-12-31T23:55:00Z",
      expires_at: EXPIRES_AT,
    },
    {
      id: "conn-active",
      consumer_id: CONSUMER.id,
      status: "active",
      created_at: "2026-12-31T22:00:00Z",
      expires_at: "2026-12-31T22:10:00Z",
      paired_at: "2026-12-31T22:02:00Z",
    },
    {
      id: "conn-expired",
      consumer_id: CONSUMER.id,
      status: "expired",
      created_at: "2026-12-31T20:00:00Z",
      expires_at: "2026-12-31T20:10:00Z",
    },
    {
      id: "conn-revoked",
      consumer_id: CONSUMER.id,
      status: "revoked",
      created_at: "2026-12-31T18:00:00Z",
      expires_at: "2026-12-31T18:10:00Z",
      revoked_at: "2026-12-31T18:05:00Z",
    },
  ];

  test("lists statuses and metadata, limits revoke buttons, confirms, and revokes", async () => {
    stub.connections[CONSUMER.id] = seededConnections.map((c) => ({ ...c }));
    mounted = await mountPage();

    await expandConnections();
    await waitFor(() => bodyText().includes("conn-revoked"), "connection status list");
    const list = document.body.querySelector("[data-consumer-connections]");
    expect(list).toBeTruthy();
    expect(list?.textContent).toContain("pending");
    expect(list?.textContent).toContain("active");
    expect(list?.textContent).toContain("expired");
    expect(list?.textContent).toContain("revoked");
    expect(list?.textContent).toContain("配对于 2026-12-31 22:02:00 UTC");
    expect(list?.textContent).toContain("撤销于 2026-12-31 18:05:00 UTC");
    expect(list?.textContent).toContain("兑换截止");

    const revokeButtons = buttons().filter((b) => (b.getAttribute("aria-label") ?? "").startsWith("撤销连接 "));
    expect(revokeButtons.map((b) => b.getAttribute("aria-label")).sort()).toEqual([
      "撤销连接 conn-active",
      "撤销连接 conn-pending",
    ]);

    // Cancelling the confirmation must not revoke anything.
    await click(buttonWithLabel("撤销连接 conn-active"));
    const dialog = await waitFor(() => document.body.querySelector('[role="alertdialog"]'), "revoke confirm dialog");
    expect(dialog.textContent).toContain("已配对连接");
    expect(dialog.textContent).toContain("订阅和投递记录不会删除");
    await click(buttonWithText("取消", dialog));
    await waitFor(() => document.body.querySelector('[role="alertdialog"]') === null, "confirm dialog closed");
    expect(stub.requests.filter((r) => r.method === "DELETE").length).toBe(0);

    // Confirming sends the scoped DELETE and refreshes the list.
    await click(buttonWithLabel("撤销连接 conn-active"));
    const confirmDialog = await waitFor(() => document.body.querySelector('[role="alertdialog"]'), "revoke confirm dialog again");
    const confirm = buttonWithText("确认撤销", confirmDialog);
    expect(confirm).toBeTruthy();
    await click(confirm);

    await waitFor(() => stub.requests.some((r) => r.method === "DELETE"), "DELETE request");
    const deleteRequest = stub.requests.find((r) => r.method === "DELETE");
    expect(deleteRequest?.path).toBe("/api/v1/consumers/con-1/connections/conn-active");
    await waitFor(() => {
      const item = document.body.querySelector('[data-connection-id="conn-active"]');
      return item?.textContent?.includes("revoked") && buttonWithLabel("撤销连接 conn-active") === undefined;
    }, "revoked active connection refreshes");
    expect(buttonWithLabel("撤销连接 conn-pending")).toBeTruthy();
    expect(bodyText()).toContain("连接已撤销");
  });

  test("shows a revoke failure without dropping the connection or subscription", async () => {
    stub.connections[CONSUMER.id] = seededConnections.map((c) => ({ ...c }));
    stub.revokeOverride = () => problem(500, "Internal Server Error", "撤销连接失败，请重试");
    mounted = await mountPage();
    const { qc } = mounted;

    await expandConnections();
    await waitFor(() => bodyText().includes("conn-active"), "connection status list");
    await click(buttonWithLabel("撤销连接 conn-active"));
    const dialog = await waitFor(() => document.body.querySelector('[role="alertdialog"]'), "revoke confirm dialog");
    await click(buttonWithText("确认撤销", dialog));

    const alert = await waitFor(() => document.body.querySelector('[role="alert"]'), "revoke failure alert");
    expect(alert.textContent).toContain("撤销连接失败，请重试");
    expect(alert.textContent).not.toContain(SECRET_CODE);
    expect(document.body.querySelector('[data-connection-id="conn-active"]')?.textContent).toContain("active");
    expect(buttonWithLabel("撤销连接 conn-active")).toBeTruthy();
    expect(stub.requests.filter((r) => r.method === "DELETE").length).toBe(1);
    const listCache = qc
      .getQueryCache()
      .getAll()
      .find((q) => JSON.stringify(q.queryKey) === JSON.stringify(["consumer-connections", "con-1"]));
    expect(JSON.stringify(listCache?.state.data)).toContain("conn-active");
    expect(JSON.stringify(listCache?.state.data)).not.toContain(SECRET_CODE);
  });

  test("loads connections only for expanded consumer cards", async () => {
    stub.consumers = [CONSUMER, OTHER_CONSUMER];
    stub.connections[OTHER_CONSUMER.id] = [];
    mounted = await mountPage();
    const { qc } = mounted;

    await waitFor(() => bodyText().includes(OTHER_CONSUMER.name), "second consumer card");
    await flush(60);
    expect(stub.requests.filter((r) => r.path.includes("/connections")).length).toBe(0);
    expect(queryCacheDump(qc)).not.toContain("consumer-connections");

    await expandConnections(CONSUMER);
    await waitFor(
      () => stub.requests.some((r) => r.path === "/api/v1/consumers/con-1/connections"),
      "expanded connections request",
    );
    await waitFor(() => bodyText().includes("暂无连接"), "expanded empty state");
    await flush(60);

    const connectionRequests = stub.requests.filter((r) => r.path.includes("/connections"));
    expect(connectionRequests.length).toBe(1);
    expect(connectionRequests[0].path).toBe("/api/v1/consumers/con-1/connections");
    expect(stub.requests.some((r) => r.path.includes(OTHER_CONSUMER.id) && r.path.includes("/connections"))).toBe(false);
  });

  test("explains pending and active revoke effects without promising to delete subscriptions", () => {
    const pending = pageModule.revokeConnectionMessage("pending");
    expect(pending).toContain("待兑换");
    expect(pending).toContain("一次性链接将立即失效");
    expect(pending).not.toContain("删除订阅");
    const active = pageModule.revokeConnectionMessage("active");
    expect(active).toContain("已配对连接");
    expect(active).toContain("失去接收权限");
    expect(active).toContain("已接收消息不受影响");
    expect(active).not.toContain("删除订阅");
  });
});
