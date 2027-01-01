import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { Consumer, Source } from "@event-center/sdk/generated";
import {
  SubscriptionForm,
  createSubscriptionBlock,
} from "../src/components/subscriptions/subscription-form.tsx";

const source: Source = {
  id: "src-1",
  name: "Test GitHub",
  kind: "webhook",
  provider: "github",
  status: "active",
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
};

const consumer: Consumer = {
  id: "con-1",
  name: "inbox",
  status: "active",
  online: false,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
};

describe("create subscription prerequisites", () => {
  test("stays on loading only while the catalogs have not returned", () => {
    expect(
      createSubscriptionBlock({ editing: false, catalogLoading: true, sourceCount: 0, consumerCount: 0 }),
    ).toEqual({ kind: "loading" });
    const html = renderToStaticMarkup(
      <SubscriptionForm
        mode="create"
        catalogLoading
        consumers={[]}
        sources={[]}
        onCancel={() => {}}
        onSave={async () => {}}
      />,
    );
    expect(html).toContain("正在加载 Consumer 与 Source…");
    expect(html).not.toContain("正在加载 Source…");
    expect(html).not.toContain("GitHub 事件筛选");
  });

  test("explains that both a source and a consumer are required when neither exists", () => {
    expect(
      createSubscriptionBlock({ editing: false, catalogLoading: false, sourceCount: 0, consumerCount: 0 }),
    ).toEqual({ kind: "missing", sources: true, consumers: true });
    const html = renderToStaticMarkup(
      <SubscriptionForm
        mode="create"
        consumers={[]}
        sources={[]}
        onCancel={() => {}}
        onGoToSources={() => {}}
        onGoToConsumers={() => {}}
        onSave={async () => {}}
      />,
    );
    expect(html).toContain("还不能创建订阅");
    expect(html).toContain("当前没有 Source，也没有 Consumer");
    expect(html).toContain("前往 Sources");
    expect(html).toContain("前往 Consumers");
    expect(html).not.toContain("正在加载");
  });

  test("does not open an empty consumer list when a source exists and no consumer does", () => {
    expect(
      createSubscriptionBlock({ editing: false, catalogLoading: false, sourceCount: 1, consumerCount: 0 }),
    ).toEqual({ kind: "missing", sources: false, consumers: true });
    const html = renderToStaticMarkup(
      <SubscriptionForm
        mode="create"
        consumers={[]}
        sources={[source]}
        onCancel={() => {}}
        onGoToConsumers={() => {}}
        onSave={async () => {}}
      />,
    );
    expect(html).toContain("还没有可用的 Consumer");
    expect(html).toContain("前往 Consumers");
    expect(html).not.toContain("GitHub 事件筛选");
    expect(html).not.toContain("请选择");
  });

  test("explains a missing source when consumers already exist", () => {
    expect(
      createSubscriptionBlock({ editing: false, catalogLoading: false, sourceCount: 0, consumerCount: 1 }),
    ).toEqual({ kind: "missing", sources: true, consumers: false });
    const html = renderToStaticMarkup(
      <SubscriptionForm
        mode="create"
        consumers={[consumer]}
        sources={[]}
        onCancel={() => {}}
        onGoToSources={() => {}}
        onSave={async () => {}}
      />,
    );
    expect(html).toContain("还没有可用的 Source");
    expect(html).toContain("前往 Sources");
    expect(html).not.toContain("正在加载 Source");
  });

  test("opens the filter form when both a source and a consumer exist", () => {
    expect(
      createSubscriptionBlock({ editing: false, catalogLoading: false, sourceCount: 1, consumerCount: 1 }),
    ).toEqual({ kind: "ready" });
    const html = renderToStaticMarkup(
      <SubscriptionForm
        mode="create"
        consumers={[consumer]}
        sources={[source]}
        onCancel={() => {}}
        onSave={async () => {}}
      />,
    );
    expect(html).toContain("GitHub 事件筛选");
    expect(html).toContain("创建订阅");
  });
});
