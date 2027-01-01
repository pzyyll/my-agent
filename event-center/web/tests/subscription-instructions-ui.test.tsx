import { afterEach, describe, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import type { Consumer, Source } from "@event-center/sdk/generated";
import { ToastProvider } from "../src/components/ui/primitives.tsx";
import { SubscriptionForm, type SaveSubscriptionPayload } from "../src/components/subscriptions/subscription-form.tsx";
import { ApiProblemError } from "../src/lib/api.ts";
import { SubscriptionsPage } from "../src/routes/subscriptions.tsx";

const consumer: Consumer = {
  id: "con-1",
  name: "Agent Inbox",
  status: "active",
  online: false,
  created_at: "2027-01-01T00:00:00Z",
  updated_at: "2027-01-01T00:00:00Z",
};

const githubSource: Source = {
  id: "src-gh",
  name: "GitHub Source",
  kind: "webhook",
  provider: "github",
  status: "active",
  created_at: "2027-01-01T00:00:00Z",
  updated_at: "2027-01-01T00:00:00Z",
};

const genericSource: Source = {
  id: "src-1",
  name: "Generic Source",
  kind: "webhook",
  provider: "generic",
  status: "active",
  created_at: "2027-01-01T00:00:00Z",
  updated_at: "2027-01-01T00:00:00Z",
};

function subscriptionFixture(overrides: Record<string, unknown> = {}) {
  return {
    id: "sub-1",
    consumer_id: "con-1",
    source_id: "src-1",
    title: "Ops alerts",
    enabled: true,
    scope_mode: "current" as const,
    filter: { types: ["github.issue.opened"] },
    created_at: "2027-01-01T00:00:00Z",
    updated_at: "2027-01-01T00:00:00Z",
    instructions: "stored **Markdown**\nsecond line",
    instructions_revision: 3,
    instructions_updated_at: "2027-01-01T12:34:56Z",
    instructions_updated_by: "management",
    ...overrides,
  };
}

let mounted: { root: Root; container: HTMLDivElement } | null = null;

function mount(node: ReactElement) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted = { root, container };
  return { container, root };
}

async function render(node: ReactElement) {
  const m = mount(node);
  await act(async () => {
    m.root.render(node);
  });
  return m;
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
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${label}; html=${document.body.innerHTML.slice(-2500)}`);
    }
    await flush(10);
  }
}

async function click(el: Element | null | undefined) {
  if (!el) throw new Error("click target missing");
  await act(async () => {
    el.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true }));
  });
}

async function setTextarea(el: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set;
  if (!setter) throw new Error("textarea value setter missing");
  await act(async () => {
    setter.call(el, value);
    el.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}

async function setTextInput(el: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
  if (!setter) throw new Error("input value setter missing");
  await act(async () => {
    setter.call(el, value);
    el.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}

async function submitForm(form: HTMLFormElement) {
  await act(async () => {
    form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
  });
}

afterEach(async () => {
  if (mounted) {
    await act(async () => {
      mounted?.root.unmount();
    });
    mounted.container.remove();
    mounted = null;
  }
  document.body.innerHTML = "";
});

describe("subscription instructions form rendering", () => {
  test("edit form reads stored instructions as escaped plain text and shows revision, update time and source", () => {
    const raw = 'stored **Markdown**\n<script>alert("x")</script> and <img src=x onerror=alert(1)>';
    const html = renderToStaticMarkup(
      createElement(SubscriptionForm, {
        mode: "edit",
        consumers: [consumer],
        sources: [genericSource],
        editSource: genericSource,
        subscription: subscriptionFixture({ instructions: raw, instructions_revision: 7, instructions_updated_by: "mcp" }),
        onCancel: () => {},
        onSave: async () => {},
      }),
    );
    expect(html).toContain("<textarea");
    expect(html).toContain('data-testid="subscription-instructions"');
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("&lt;img src=x");
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("stored **Markdown**");
    expect(html).toContain("订阅指令");
    expect(html).toContain("版本");
    expect(html).toContain("7");
    expect(html).toContain("2027-01-01 12:34:56 UTC");
    expect(html).toContain("mcp");
    expect(html).toContain("清空");
  });

  test("create form provides a multiline instructions field and counter, while old responses default to empty", () => {
    const createHtml = renderToStaticMarkup(
      createElement(SubscriptionForm, {
        mode: "create",
        consumers: [consumer],
        sources: [githubSource],
        initialConsumerId: "con-1",
        initialSourceId: "src-gh",
        onCancel: () => {},
        onSave: async () => {},
      }),
    );
    expect(createHtml).toContain('data-testid="subscription-instructions"');
    expect(createHtml).toContain("16000");
    expect(createHtml).toContain('data-testid="instructions-count"');
    expect(createHtml).toMatch(/<textarea[^>]*><\/textarea>|<textarea[^>]*><\/textarea>/);

    const oldHtml = renderToStaticMarkup(
      createElement(SubscriptionForm, {
        mode: "edit",
        consumers: [consumer],
        sources: [genericSource],
        editSource: genericSource,
        subscription: {
          id: "sub-old",
          consumer_id: "con-1",
          source_id: "src-1",
          title: "Legacy alerts",
          enabled: true,
          scope_mode: "current",
          filter: { types: ["github.issue.opened"] },
          created_at: "2027-01-01T00:00:00Z",
          updated_at: "2027-01-01T00:00:00Z",
        },
        onCancel: () => {},
        onSave: async () => {},
      }),
    );
    expect(oldHtml).toContain("<textarea");
    expect(oldHtml).toContain("版本");
    expect(oldHtml).toContain("0");
  });
});

describe("subscription instructions form interaction", () => {
  test("create submits multiline instructions and omits the field when left empty", async () => {
    const saves: SaveSubscriptionPayload[] = [];
    const { container } = await render(
      createElement(SubscriptionForm, {
        mode: "create",
        consumers: [consumer],
        sources: [githubSource],
        initialConsumerId: "con-1",
        initialSourceId: "src-gh",
        onCancel: () => {},
        onSave: async (payload) => {
          saves.push(payload);
        },
      }),
    );
    const titleInput = await waitFor(
      () => container.querySelector<HTMLInputElement>('[data-testid="subscription-title"]'),
      "create title input",
    );
    await setTextInput(titleInput, "New alerts");
    const textarea = await waitFor(
      () => container.querySelector<HTMLTextAreaElement>('[data-testid="subscription-instructions"]'),
      "create textarea",
    );
    expect(textarea.value).toBe("");
    await setTextarea(textarea, "first line\n- keep **raw**");
    await submitForm(container.querySelector("form")!);
    await waitFor(() => saves.length === 1, "create save");
    expect(saves[0]!.kind).toBe("create");
    if (saves[0]!.kind === "create") {
      expect(saves[0]!.body.title).toBe("New alerts");
      expect(saves[0]!.body.instructions).toBe("first line\n- keep **raw**");
      expect(saves[0]!.body.consumer_id).toBe("con-1");
      expect(saves[0]!.body.source_id).toBe("src-gh");
    }
  });

  test("edit sends only instructions and expected_revision when instructions change, and supports clear and cancel", async () => {
    const saves: SaveSubscriptionPayload[] = [];
    let cancelled = 0;
    const { container } = await render(
      createElement(SubscriptionForm, {
        mode: "edit",
        consumers: [consumer],
        sources: [genericSource],
        editSource: genericSource,
        subscription: subscriptionFixture(),
        onCancel: () => {
          cancelled += 1;
        },
        onSave: async (payload) => {
          saves.push(payload);
        },
      }),
    );
    const textarea = await waitFor(
      () => container.querySelector<HTMLTextAreaElement>('[data-testid="subscription-instructions"]'),
      "edit textarea",
    );
    expect(textarea.value).toBe("stored **Markdown**\nsecond line");
    expect(container.textContent).toContain("事件触发时，会话会按这段说明处理。支持 Markdown，最多 16000 个字符。");
    expect(container.textContent).toContain("修改只对之后收到的事件生效。");
    await setTextarea(textarea, "edited line 1\nedited line 2");
    await submitForm(container.querySelector("form")!);
    await waitFor(() => saves.length === 1, "instructions-only save");
    expect(saves[0]).toEqual({
      kind: "patch",
      id: "sub-1",
      body: { instructions: "edited line 1\nedited line 2", expected_revision: 3 },
    });

    await click(container.querySelector('[data-testid="clear-instructions"]'));
    expect(textarea.value).toBe("");
    await submitForm(container.querySelector("form")!);
    await waitFor(() => saves.length === 2, "cleared instructions save");
    expect(saves[1]).toEqual({
      kind: "patch",
      id: "sub-1",
      body: { instructions: "", expected_revision: 3 },
    });

    await click(container.querySelector('[data-testid="cancel-subscription"]'));
    expect(cancelled).toBe(1);
    expect(saves).toHaveLength(2);
  });

  test("filter-only edit keeps instructions and revision out of the PATCH body", async () => {
    const saves: SaveSubscriptionPayload[] = [];
    const { container } = await render(
      createElement(SubscriptionForm, {
        mode: "edit",
        consumers: [consumer],
        sources: [genericSource],
        editSource: genericSource,
        subscription: subscriptionFixture(),
        onCancel: () => {},
        onSave: async (payload) => {
          saves.push(payload);
        },
      }),
    );
    const exclude = await waitFor(
      () => container.querySelector<HTMLInputElement>("#sub-ex"),
      "exclude input",
    );
    await setTextInput(exclude, "bot");
    await submitForm(container.querySelector("form")!);
    await waitFor(() => saves.length === 1, "filter-only save");
    expect(saves[0]).toEqual({
      kind: "patch",
      id: "sub-1",
      body: { filter: { types: ["github.issue.opened"], exclude_actors: ["bot"] } },
    });
    expect(JSON.stringify(saves[0])).not.toContain("instructions");
    expect(JSON.stringify(saves[0])).not.toContain("expected_revision");
  });

  test("combined filter and instructions edit sends both with the current revision", async () => {
    const saves: SaveSubscriptionPayload[] = [];
    const { container } = await render(
      createElement(SubscriptionForm, {
        mode: "edit",
        consumers: [consumer],
        sources: [genericSource],
        editSource: genericSource,
        subscription: subscriptionFixture(),
        onCancel: () => {},
        onSave: async (payload) => {
          saves.push(payload);
        },
      }),
    );
    const exclude = await waitFor(() => container.querySelector<HTMLInputElement>("#sub-ex"), "exclude input");
    const textarea = await waitFor(
      () => container.querySelector<HTMLTextAreaElement>('[data-testid="subscription-instructions"]'),
      "edit textarea",
    );
    await setTextInput(exclude, "bot");
    await setTextarea(textarea, "combined");
    await submitForm(container.querySelector("form")!);
    await waitFor(() => saves.length === 1, "combined save");
    expect(saves[0]).toEqual({
      kind: "patch",
      id: "sub-1",
      body: {
        filter: { types: ["github.issue.opened"], exclude_actors: ["bot"] },
        instructions: "combined",
        expected_revision: 3,
      },
    });
  });

  test("version conflict keeps the draft, refreshes latest metadata and retries with the refreshed revision", async () => {
    const saves: SaveSubscriptionPayload[] = [];
    const refreshIds: string[] = [];
    const fresh = subscriptionFixture({
      instructions: "server updated\nlatest",
      instructions_revision: 4,
      instructions_updated_at: "2027-01-02T03:04:05Z",
      instructions_updated_by: "mcp",
    });
    const { container } = await render(
      createElement(SubscriptionForm, {
        mode: "edit",
        consumers: [consumer],
        sources: [genericSource],
        editSource: genericSource,
        subscription: subscriptionFixture({
          instructions: "server original",
          instructions_revision: 3,
          instructions_updated_at: "2027-01-01T00:00:00Z",
          instructions_updated_by: "management",
        }),
        onCancel: () => {},
        onRefreshSubscription: async (id: string) => {
          refreshIds.push(id);
          return fresh as never;
        },
        onSave: async (payload) => {
          saves.push(payload);
          if (saves.length === 1) {
            throw new ApiProblemError(409, {
              type: "about:blank#instructions_conflict",
              title: "Instructions conflict",
              status: 409,
              detail: "stale instructions_revision",
            });
          }
        },
      }),
    );
    const textarea = await waitFor(
      () => container.querySelector<HTMLTextAreaElement>('[data-testid="subscription-instructions"]'),
      "edit textarea",
    );
    await setTextarea(textarea, "my preserved draft\nline 2");
    await submitForm(container.querySelector("form")!);
    await waitFor(() => refreshIds.length === 1, "refresh after conflict");
    const notice = await waitFor(
      () => container.querySelector('[data-testid="instructions-conflict"]'),
      "conflict notice",
    );
    expect(notice.textContent).toContain("版本冲突");
    expect(notice.textContent).toContain("草稿");
    expect(notice.textContent).toContain("刷新");
    const latest = container.querySelector('[data-testid="instructions-latest"]');
    expect(latest?.textContent).toBe("server updated\nlatest");
    expect(latest?.tagName).toBe("PRE");
    expect(latest?.getAttribute("data-readonly")).toBe("true");
    expect(textarea.value).toBe("my preserved draft\nline 2");
    const meta = container.querySelector('[data-testid="instructions-meta"]');
    expect(meta?.textContent).toContain("4");
    expect(meta?.textContent).toContain("2027-01-02 03:04:05 UTC");
    expect(meta?.textContent).toContain("mcp");
    expect(container.querySelector('[data-testid="save-subscription"]')).toBeTruthy();

    await submitForm(container.querySelector("form")!);
    await waitFor(() => saves.length === 2, "retry save");
    expect(saves[0]).toEqual({
      kind: "patch",
      id: "sub-1",
      body: { instructions: "my preserved draft\nline 2", expected_revision: 3 },
    });
    expect(saves[1]).toEqual({
      kind: "patch",
      id: "sub-1",
      body: { instructions: "my preserved draft\nline 2", expected_revision: 4 },
    });
  });

  test("conflict displays the refreshed server body as read-only plain text for merging", async () => {
    const { container } = await render(
      createElement(SubscriptionForm, {
        mode: "edit",
        consumers: [consumer],
        sources: [genericSource],
        editSource: genericSource,
        subscription: subscriptionFixture({ instructions: "local base" }),
        onCancel: () => {},
        onRefreshSubscription: async () =>
          subscriptionFixture({
            instructions: 'server <b>latest</b> & <script>alert("x")</script>\nsecond line',
            instructions_revision: 8,
            instructions_updated_by: "receiver",
          }) as never,
        onSave: async () => {
          throw new ApiProblemError(409, {
            type: "about:blank#instructions_conflict",
            title: "Conflict",
            status: 409,
          });
        },
      }),
    );
    const textarea = await waitFor(
      () => container.querySelector<HTMLTextAreaElement>('[data-testid="subscription-instructions"]'),
      "edit textarea",
    );
    await setTextarea(textarea, "my draft to merge");
    await submitForm(container.querySelector("form")!);
    const latest = await waitFor(
      () => container.querySelector('[data-testid="instructions-latest"]'),
      "read-only latest instructions",
    );
    expect(latest.tagName).toBe("PRE");
    expect(latest.textContent).toBe('server <b>latest</b> & <script>alert("x")</script>\nsecond line');
    expect(latest.children).toHaveLength(0);
    expect(latest.getAttribute("data-readonly")).toBe("true");
    expect(container.querySelector("b")).toBeNull();
    expect(container.querySelector("script")).toBeNull();
    expect(textarea.value).toBe("my draft to merge");
    expect(container.querySelector('[data-testid="instructions-latest-panel"]')?.textContent).toContain("只读");
  });

  test("conflict displays an explicit empty state when the refreshed server body is empty", async () => {
    const { container } = await render(
      createElement(SubscriptionForm, {
        mode: "edit",
        consumers: [consumer],
        sources: [genericSource],
        editSource: genericSource,
        subscription: subscriptionFixture({ instructions: "old server text" }),
        onCancel: () => {},
        onRefreshSubscription: async () =>
          subscriptionFixture({
            instructions: "",
            instructions_revision: 5,
            instructions_updated_by: "mcp",
          }) as never,
        onSave: async () => {
          throw new ApiProblemError(409, {
            type: "about:blank#instructions_conflict",
            title: "Conflict",
            status: 409,
          });
        },
      }),
    );
    const textarea = await waitFor(
      () => container.querySelector<HTMLTextAreaElement>('[data-testid="subscription-instructions"]'),
      "edit textarea",
    );
    await setTextarea(textarea, "keep my draft while server is empty");
    await submitForm(container.querySelector("form")!);
    const latest = await waitFor(
      () => container.querySelector('[data-testid="instructions-latest"]'),
      "empty read-only latest instructions",
    );
    expect(latest.tagName).toBe("PRE");
    expect(latest.textContent).toBe("");
    const panel = container.querySelector('[data-testid="instructions-latest-panel"]');
    expect(panel?.textContent).toContain("只读");
    expect(panel?.textContent).toContain("为空");
    expect(textarea.value).toBe("keep my draft while server is empty");
  });

  test("conflict refresh failure still preserves the draft and explains that refresh failed", async () => {
    const saves: SaveSubscriptionPayload[] = [];
    const { container } = await render(
      createElement(SubscriptionForm, {
        mode: "edit",
        consumers: [consumer],
        sources: [genericSource],
        editSource: genericSource,
        subscription: subscriptionFixture({ instructions: "base" }),
        onCancel: () => {},
        onRefreshSubscription: async () => {
          throw new Error("refresh offline");
        },
        onSave: async (payload) => {
          saves.push(payload);
          throw new ApiProblemError(409, {
            type: "about:blank#instructions_conflict",
            title: "Conflict",
            status: 409,
          });
        },
      }),
    );
    const textarea = await waitFor(
      () => container.querySelector<HTMLTextAreaElement>('[data-testid="subscription-instructions"]'),
      "edit textarea",
    );
    await setTextarea(textarea, "draft survives offline refresh");
    await submitForm(container.querySelector("form")!);
    const notice = await waitFor(
      () => container.querySelector('[data-testid="instructions-conflict"]'),
      "conflict notice",
    );
    expect(notice.textContent).toContain("草稿");
    expect(notice.textContent).toContain("refresh offline");
    expect(textarea.value).toBe("draft survives offline refresh");
  });
});

function json(status: number, body?: unknown, contentType = "application/json"): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: body === undefined ? {} : { "Content-Type": contentType },
  });
}

describe("subscriptions route conflict refresh UI", () => {
  test("edit modal refreshes latest subscription on 409, keeps draft, and retries with the new revision", async () => {
    const originalFetch = globalThis.fetch;
    const requests: Array<{ method: string; path: string; body?: unknown }> = [];
    const refreshSub = subscriptionFixture({
      instructions: "server route refreshed",
      instructions_revision: 4,
      instructions_updated_at: "2027-01-03T04:05:06Z",
      instructions_updated_by: "receiver",
    });
    const updatedSub = subscriptionFixture({
      instructions: "route draft",
      instructions_revision: 5,
      instructions_updated_at: "2027-01-03T05:00:00Z",
      instructions_updated_by: "management",
    });
    let currentSub = subscriptionFixture({
      instructions: "server route initial",
      instructions_revision: 3,
      instructions_updated_at: "2027-01-01T00:00:00Z",
      instructions_updated_by: "management",
    });
    let conflictOnce = true;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);
      const method = request.method.toUpperCase();
      let body: unknown;
      if (method !== "GET" && method !== "DELETE") {
        const text = await request.clone().text().catch(() => "");
        if (text) body = JSON.parse(text);
      }
      requests.push({ method, path: url.pathname, ...(body !== undefined ? { body } : {}) });
      if (method === "GET" && url.pathname === "/api/v1/consumers") return json(200, { items: [consumer] });
      if (method === "GET" && url.pathname === "/api/v1/sources") {
        return json(200, { items: [{ source: genericSource }] });
      }
      if (method === "GET" && url.pathname === "/api/v1/sources/src-1") {
        return json(200, { source: genericSource });
      }
      if (method === "GET" && url.pathname === "/api/v1/subscriptions") {
        return json(200, { items: [currentSub] });
      }
      if (method === "GET" && url.pathname === "/api/v1/subscriptions/sub-1") {
        currentSub = refreshSub;
        return json(200, refreshSub);
      }
      if (method === "PATCH" && url.pathname === "/api/v1/subscriptions/sub-1") {
        if (conflictOnce) {
          conflictOnce = false;
          return json(
            409,
            {
              type: "about:blank#instructions_conflict",
              title: "Instructions conflict",
              status: 409,
              detail: "instructions_revision is stale",
            },
            "application/problem+json",
          );
        }
        currentSub = updatedSub;
        return json(200, updatedSub);
      }
      return json(404, { title: "Not Found", detail: `unexpected ${method} ${url.pathname}`, status: 404 });
    }) as typeof fetch;

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    const rootRoute = createRootRoute({ component: () => createElement(Outlet) });
    const subscriptionsRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/subscriptions",
      component: SubscriptionsPage,
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([subscriptionsRoute]),
      history: createMemoryHistory({ initialEntries: ["/subscriptions"] }),
    });
    const originalScrollTo = (globalThis as { scrollTo?: unknown }).scrollTo;
    (globalThis as { scrollTo?: unknown }).scrollTo = () => {};
    const sdk = await import("@event-center/sdk/generated/client");
    const sdkClient = sdk.client as unknown as { setConfig: (config: Record<string, unknown>) => unknown };
    sdkClient.setConfig({ baseUrl: "http://localhost" });
    try {
      await act(async () => {
        await router.load();
      });
      await render(
        createElement(
          QueryClientProvider,
          { client: qc },
          createElement(ToastProvider, null, createElement(RouterProvider, { router })),
        ),
      );
      const editButton = await waitFor(
        () => document.body.querySelector('button[aria-label="编辑订阅"]'),
        "subscription row edit button",
      );
      expect(document.body.textContent).toContain("server route initial");
      expect(document.body.textContent).toContain("management");
      expect(document.body.textContent).toContain("Ops alerts");
      expect(document.body.textContent).toContain("Generic Source");
      expect(document.body.querySelector('[data-testid="subscription-title-cell"]')?.textContent).toBe("Ops alerts");
      const headers = Array.from(document.body.querySelectorAll("thead th")).map((th) => th.textContent);
      expect(headers).toContain("标题");
      expect(headers).toContain("Source");
      await click(editButton);
      const textarea = await waitFor(
        () => document.body.querySelector<HTMLTextAreaElement>('[data-testid="subscription-instructions"]'),
        "route edit textarea",
      );
      expect(textarea.value).toBe("server route initial");
      await setTextarea(textarea, "route draft");
      const saveButton = await waitFor(
        () => document.body.querySelector<HTMLButtonElement>('[data-testid="save-subscription"]'),
        "route save button",
      );
      await click(saveButton);
      await waitFor(
        () => requests.filter((r) => r.method === "GET" && r.path === "/api/v1/subscriptions/sub-1").length === 1,
        "route refresh request",
      );
      const notice = await waitFor(
        () => document.body.querySelector('[data-testid="instructions-conflict"]'),
        "route conflict notice",
      );
      expect(notice.textContent).toContain("草稿");
      expect(textarea.value).toBe("route draft");
      expect(document.body.querySelector('[data-testid="instructions-latest"]')?.textContent).toBe(
        "server route refreshed",
      );
      expect(document.body.textContent).not.toContain("保存只更新筛选");
      expect(document.body.textContent).toContain("保存会更新筛选规则与订阅指令");
      const meta = document.body.querySelector('[data-testid="instructions-meta"]');
      expect(meta?.textContent).toContain("4");
      expect(meta?.textContent).toContain("receiver");
      expect(meta?.textContent).toContain("2027-01-03 04:05:06 UTC");
      expect(document.body.querySelector('[data-testid="save-subscription"]')).toBeTruthy();

      await click(document.body.querySelector('[data-testid="save-subscription"]'));
      await waitFor(
        () => requests.filter((r) => r.method === "PATCH").length === 2,
        "route second patch",
      );
      const patches = requests.filter((r) => r.method === "PATCH");
      expect(patches[0]!.body).toEqual({ instructions: "route draft", expected_revision: 3 });
      expect(patches[1]!.body).toEqual({ instructions: "route draft", expected_revision: 4 });
      await waitFor(
        () => document.body.querySelector('[data-testid="save-subscription"]') === null,
        "dialog closes after successful retry",
      );
      await waitFor(
        () => (document.body.textContent ?? "").includes("route draft"),
        "refreshed list row shows saved instructions",
      );
      const cell = document.body.querySelector('[data-testid="subscription-instructions-cell"]');
      expect(cell?.textContent).toContain("route draft");
      expect(cell?.textContent).toContain("management");
      expect(cell?.textContent).toContain("2027-01-03 05:00:00 UTC");
      expect(cell?.textContent).toContain("v5");
    } finally {
      globalThis.fetch = originalFetch;
      (globalThis as { scrollTo?: unknown }).scrollTo = originalScrollTo;
      sdkClient.setConfig({ baseUrl: "/" });
    }
  });
});
