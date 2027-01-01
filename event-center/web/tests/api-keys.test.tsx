import { describe, expect, test } from "bun:test";
import type { ApiKeySummary } from "@event-center/sdk/generated";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ToastProvider } from "../src/components/ui/primitives.tsx";
import { ConsumersPage, consumerDeleteMessage } from "../src/routes/consumers.tsx";
import {
  ALL_SCOPES,
  ApiKeyCreateForm,
  ApiKeysPage,
} from "../src/routes/settings/api-keys.tsx";

function seededClient(key: string, data: unknown) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData([key], data);
  return client;
}

function renderWithProviders(client: QueryClient, page: React.ReactElement) {
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(ToastProvider, null, page),
    ),
  );
}

const sixScopes = [
  "sources:read",
  "events:read",
  "deliveries:consume",
  "keys:manage",
  "audit:read",
  "settings:read",
];

describe("scope-only API keys", () => {
  test("renders one API key list without key types and shows every scope", () => {
    const key: ApiKeySummary = {
      id: "key-1",
      name: "automation-agent",
      prefix: "ec_live_abcd",
      scopes: sixScopes,
      revoked: false,
      revoked_at: null,
      created_at: "2026-12-31T00:00:00Z",
      last_used_at: null,
    };
    const client = seededClient("api-keys", { items: [key] });
    const html = renderWithProviders(client, createElement(ApiKeysPage));

    expect(html).toContain("automation-agent");
    for (const scope of sixScopes) {
      expect(html).toContain(scope);
    }
    expect(html).not.toContain("类型");
    expect(html).not.toContain("Admin / Agent");
    expect(html).not.toContain("创建管理 / Agent");
    expect(html).not.toContain("全局消费权限");
    expect(html).not.toContain("ec-badge-outline-warning");
    expect(html).toContain("撤销 automation-agent");
    expect(html).not.toContain("删除 automation-agent");
  });

  test("shows delete only after an API key is revoked", () => {
    const key: ApiKeySummary = {
      id: "key-revoked",
      name: "retired-agent",
      prefix: "ec_live_rev",
      scopes: ["events:read"],
      revoked: true,
      revoked_at: "2026-12-31T01:00:00Z",
      created_at: "2026-12-31T00:00:00Z",
      last_used_at: null,
    };
    const html = renderWithProviders(seededClient("api-keys", { items: [key] }), createElement(ApiKeysPage));

    expect(html).toContain("retired-agent");
    expect(html).toContain("删除 retired-agent");
    expect(html).not.toContain("撤销 retired-agent");
    expect(html).not.toContain("disabled");
  });

  test("checks every scope including deliveries:consume by default", () => {
    const props = {
      name: "",
      onNameChange: () => {},
      scopes: ALL_SCOPES,
      onToggleScope: () => {},
      createError: null,
      onDismissError: () => {},
      onCancel: () => {},
      onSubmit: () => {},
    };
    const html = renderToStaticMarkup(createElement(ApiKeyCreateForm, props));
    expect(ALL_SCOPES).toContain("deliveries:consume");
    expect(html.match(/checked=""/g)?.length).toBe(ALL_SCOPES.length);
  });

  test("does not add a special warning for deliveries:consume", () => {
    const props = {
      name: "",
      onNameChange: () => {},
      scopes: ["events:read", "deliveries:consume"],
      onToggleScope: () => {},
      createError: null,
      onDismissError: () => {},
      onCancel: () => {},
      onSubmit: () => {},
    };
    const html = renderToStaticMarkup(createElement(ApiKeyCreateForm, props));
    expect(html).toContain("deliveries:consume");
    expect(html).not.toContain("全局消费权限");
    expect(html).not.toContain("关闭提示");
  });

  test("Consumers page has no key issuance and explains consumer_id selection", () => {
    const client = seededClient("consumers", {
      items: [
        {
          id: "con-1",
          name: "repo-inbox",
          status: "active",
          created_at: "2026-12-31T00:00:00Z",
          updated_at: "2026-12-31T00:00:00Z",
        },
      ],
    });
    const html = renderWithProviders(client, createElement(ConsumersPage));

    expect(html).toContain("repo-inbox");
    expect(html).toContain("con-1");
    expect(html).toContain("consumer_id");
    expect(html).toContain("复制");
    expect(html).not.toContain("签发 Key");
    expect(html).not.toContain("签发消费凭据");
    expect(html).not.toContain("Consumer API Key");
    expect(html).not.toContain("消费凭据");
    expect(html).toContain("consumer_id");
  });

  test("consumer deletion message does not claim API keys are deleted", () => {
    const message = consumerDeleteMessage("repo-inbox");
    expect(message).toContain("repo-inbox");
    expect(message).toContain("API Key 不受影响");
    expect(message).not.toContain("API Key 将一并删除");
  });
});
