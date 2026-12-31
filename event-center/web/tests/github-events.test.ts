import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  addCustomTypes,
  buildGitHubFilter,
  buildGitHubPatchBody,
  buildGitHubPreviewRequest,
  defaultGitHubDraft,
  describePreviewReason,
  draftFromGitHubFilter,
  isLegacyScope,
  legacyAllowedTypes,
  removeTypeToken,
  serializeGitHubDraft,
  setSelectionMode,
  splitLegacyTokens,
  toggleExactType,
  toggleGroupWildcard,
  validateGitHubTypeToken,
} from "../src/lib/github-event-selection.ts";
import { GitHubFilterEditor } from "../src/components/subscriptions/github-filter-editor.tsx";
import { SubscriptionPreviewPanel } from "../src/components/subscriptions/subscription-preview.tsx";
import { SubscriptionForm } from "../src/components/subscriptions/subscription-form.tsx";

describe("GitHub event filter selection", () => {
  test("new GitHub subscriptions default to issue.opened and all future pull request actions", () => {
    const draft = defaultGitHubDraft();
    expect(draft).toEqual({ mode: "selected", types: ["github.issue.opened", "github.pull_request.*"] });
    expect(serializeGitHubDraft(draft)).toEqual({
      ok: true,
      types: ["github.issue.opened", "github.pull_request.*"],
    });
  });

  test("loaded filter round-trips wildcard, known and custom types without narrowing", () => {
    const stored = {
      types: [
        "github.pull_request.*",
        "github.issue.opened",
        "github.pull_request.future_action",
        "github.secret_scanning_alert.created",
        "github.security_advisory.*",
      ],
    };
    const draft = draftFromGitHubFilter(stored, "current");
    expect(draft).toEqual({ mode: "selected", types: stored.types });
    expect(serializeGitHubDraft(draft)).toEqual({ ok: true, types: stored.types });
  });

  test("multi-select toggles groups and exact actions without dropping other tokens", () => {
    let draft = defaultGitHubDraft();
    expect(draft.types).toContain("github.pull_request.*");
    draft = toggleExactType(draft, "github.pull_request.edited");
    draft = toggleExactType(draft, "github.issue.closed");
    draft = toggleExactType(draft, "github.release.published");
    expect(draft.types).toEqual([
      "github.issue.opened",
      "github.pull_request.*",
      "github.pull_request.edited",
      "github.issue.closed",
      "github.release.published",
    ]);
    draft = toggleGroupWildcard(draft, "pull_request_review");
    expect(draft.types).toContain("github.pull_request_review.*");
    draft = toggleGroupWildcard(draft, "pull_request");
    expect(draft.types).not.toContain("github.pull_request.*");
    // Removing the group wildcard keeps explicitly chosen exact actions.
    expect(draft.types).toContain("github.pull_request.edited");
    draft = toggleExactType(draft, "github.pull_request.edited");
    expect(draft.types).not.toContain("github.pull_request.edited");
  });

  test("explicit all-events mode serializes as all, while an empty selected filter refuses to become all", () => {
    const draft = draftFromGitHubFilter({ types: ["github.issue.opened"] }, "current");
    const cleared = removeTypeToken(draft, "github.issue.opened");
    expect(cleared).toEqual({ mode: "selected", types: [] });
    const result = serializeGitHubDraft(cleared);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("至少选择一个事件类型");
    const all = setSelectionMode(cleared, "all");
    expect(all).toEqual({ mode: "all", types: [] });
    expect(serializeGitHubDraft(all)).toEqual({ ok: true, types: [] });
  });

  test("stored all-events and wildcard-all filters load in explicit all mode", () => {
    expect(draftFromGitHubFilter({}, "current")).toEqual({ mode: "all", types: [] });
    expect(draftFromGitHubFilter({ types: [] }, "current")).toEqual({ mode: "all", types: [] });
    const star = draftFromGitHubFilter({ types: ["*"] }, "current");
    expect(star).toEqual({ mode: "all", types: ["*"] });
    expect(serializeGitHubDraft(star)).toEqual({ ok: true, types: ["*"] });
  });

  test("custom types accept unknown exact actions and valid terminal wildcards but reject malformed wildcards", () => {
    expect(validateGitHubTypeToken("github.pull_request.auto_merge_enabled")).toBeNull();
    expect(validateGitHubTypeToken("github.future_event.*")).toBeNull();
    expect(validateGitHubTypeToken("*")).toBeNull();
    expect(validateGitHubTypeToken("github.*")).not.toBeNull();
    expect(validateGitHubTypeToken("github.pull_request.*.extra")).not.toBeNull();
    expect(validateGitHubTypeToken("github.pull_request*")).not.toBeNull();
    expect(validateGitHubTypeToken("github.pull_request.OP EN")).not.toBeNull();
    const draft = defaultGitHubDraft();
    const added = addCustomTypes(
      draft,
      " github.pull_request.auto_merge_enabled, github.issue.opened , github.custom.* ",
    );
    expect(added.ok).toBe(true);
    if (added.ok) {
      expect(added.draft.types).toEqual([
        "github.issue.opened",
        "github.pull_request.*",
        "github.pull_request.auto_merge_enabled",
        "github.custom.*",
      ]);
    }
    const invalid = addCustomTypes(draft, "github.pull_request.*.extra");
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) expect(invalid.error).toContain("通配符格式不合法");
  });
});

describe("legacy GitHub scope and request bodies", () => {
  test("legacy filters keep exact semantics and treat wildcards as inert tokens", () => {
    const draft = draftFromGitHubFilter(
      { types: ["github.pull_request.*", "github.issue.opened", "github.pull_request.edited"] },
      "legacy_v1",
    );
    expect(draft).toEqual({
      mode: "selected",
      types: ["github.pull_request.*", "github.issue.opened", "github.pull_request.edited"],
    });
    expect(serializeGitHubDraft(draft)).toEqual({
      ok: true,
      types: ["github.pull_request.*", "github.issue.opened", "github.pull_request.edited"],
    });
    expect(splitLegacyTokens("legacy_v1", draft.types)).toEqual({
      allowed: ["github.issue.opened"],
      otherExact: ["github.pull_request.edited"],
      wildcards: ["github.pull_request.*"],
    });
    const star = draftFromGitHubFilter({ types: ["*"] }, "legacy_v2");
    expect(star).toEqual({ mode: "selected", types: ["*"] });
    expect(serializeGitHubDraft(star)).toEqual({ ok: true, types: ["*"] });
    expect(legacyAllowedTypes("legacy_v1")).not.toContain("github.pull_request.edited");
    expect(legacyAllowedTypes("legacy_v2")).toContain("github.pull_request.edited");
    expect(isLegacyScope("legacy_v1")).toBe(true);
    expect(isLegacyScope("current")).toBe(false);
  });

  test("legacy PATCH omits upgrade_scope until explicitly confirmed and current never sends it", () => {
    const draft = defaultGitHubDraft();
    const keep = buildGitHubPatchBody({
      draft,
      excludeActors: ["dependabot[bot]"],
      scopeMode: "legacy_v2",
      upgradeConfirmed: false,
    });
    expect(keep).toEqual({
      ok: true,
      body: {
        filter: {
          types: ["github.issue.opened", "github.pull_request.*"],
          exclude_actors: ["dependabot[bot]"],
        },
      },
    });
    if (keep.ok) expect("upgrade_scope" in keep.body).toBe(false);
    const upgrade = buildGitHubPatchBody({ draft, excludeActors: [], scopeMode: "legacy_v2", upgradeConfirmed: true });
    expect(upgrade).toEqual({
      ok: true,
      body: { filter: { types: ["github.issue.opened", "github.pull_request.*"] }, upgrade_scope: true },
    });
    const current = buildGitHubPatchBody({ draft, excludeActors: [], scopeMode: "current", upgradeConfirmed: true });
    expect(current.ok).toBe(true);
    if (current.ok) expect("upgrade_scope" in current.body).toBe(false);
  });

  test("invalid draft never becomes an all-events filter or request", () => {
    let cleared = defaultGitHubDraft();
    cleared = removeTypeToken(cleared, "github.issue.opened");
    cleared = removeTypeToken(cleared, "github.pull_request.*");
    expect(buildGitHubFilter(cleared, []).ok).toBe(false);
    expect(
      buildGitHubPatchBody({ draft: cleared, excludeActors: [], scopeMode: "current", upgradeConfirmed: false }).ok,
    ).toBe(false);
    expect(
      buildGitHubPreviewRequest({ sourceId: "src-1", draft: cleared, excludeActors: [], scopeMode: "current" }).ok,
    ).toBe(false);
    const all = setSelectionMode(defaultGitHubDraft(), "all");
    expect(buildGitHubFilter(all, [])).toEqual({ ok: true, filter: { types: [] } });
    expect(
      buildGitHubPreviewRequest({
        sourceId: "src-1",
        draft: all,
        excludeActors: ["bot"],
        scopeMode: "current",
      }),
    ).toEqual({ ok: true, body: { source_id: "src-1", filter: { types: [], exclude_actors: ["bot"] } } });
  });

  test("preview request carries subscription and confirmed upgrade for edit, not create", () => {
    const draft = defaultGitHubDraft();
    expect(buildGitHubPreviewRequest({ sourceId: "src-1", draft, excludeActors: [], scopeMode: "current" })).toEqual({
      ok: true,
      body: { source_id: "src-1", filter: { types: ["github.issue.opened", "github.pull_request.*"] } },
    });
    expect(
      buildGitHubPreviewRequest({
        sourceId: "src-1",
        draft,
        excludeActors: ["bot"],
        scopeMode: "current",
        subscriptionId: "sub-1",
      }),
    ).toEqual({
      ok: true,
      body: {
        source_id: "src-1",
        filter: {
          types: ["github.issue.opened", "github.pull_request.*"],
          exclude_actors: ["bot"],
        },
        subscription_id: "sub-1",
      },
    });
    const legacy = buildGitHubPreviewRequest({
      sourceId: "src-1",
      draft,
      excludeActors: [],
      scopeMode: "legacy_v1",
      subscriptionId: "sub-1",
      upgradeConfirmed: false,
    });
    expect(legacy.ok).toBe(true);
    if (legacy.ok) expect("upgrade_scope" in legacy.body).toBe(false);
    expect(
      buildGitHubPreviewRequest({
        sourceId: "src-1",
        draft,
        excludeActors: [],
        scopeMode: "legacy_v1",
        subscriptionId: "sub-1",
        upgradeConfirmed: true,
      }),
    ).toEqual({
      ok: true,
      body: {
        source_id: "src-1",
        filter: { types: ["github.issue.opened", "github.pull_request.*"] },
        subscription_id: "sub-1",
        upgrade_scope: true,
      },
    });
    expect(buildGitHubPreviewRequest({ sourceId: "", draft, excludeActors: [], scopeMode: "current" }).ok).toBe(false);
  });

  test("preview reason codes map to explicit explanations", () => {
    expect(describePreviewReason("legacy_scope")).toContain("旧");
    expect(describePreviewReason("type")).toContain("类型");
    expect(describePreviewReason("actor")).toContain("作者");
    expect(describePreviewReason("future_reason")).toBe("future_reason");
  });
});

const githubSource = {
  id: "src-gh",
  name: "GitHub",
  kind: "webhook" as const,
  provider: "github" as const,
  status: "active" as const,
  created_at: "2026-12-29T00:00:00Z",
  updated_at: "2026-12-29T00:00:00Z",
};

const genericSource = {
  id: "src-gen",
  name: "Generic",
  kind: "webhook" as const,
  provider: "generic" as const,
  status: "active" as const,
  created_at: "2026-12-29T00:00:00Z",
  updated_at: "2026-12-29T00:00:00Z",
};

const consumer = {
  id: "con-1",
  name: "Agent",
  status: "active" as const,
  created_at: "2026-12-29T00:00:00Z",
  updated_at: "2026-12-29T00:00:00Z",
};

const emptyPreview = { sample_size: 0, matched_count: 0, items: [] };

function inputTagHas(html: string, attr: string, value: string, checked: boolean): boolean {
  const tags = html.match(/<input\b[^>]*>/g) ?? [];
  return tags.some(
    (tag) =>
      tag.includes(`${attr}="${value}"`) && tag.includes(`checked=""`) === checked,
  );
}

function hasCheckedValue(html: string, value: string): boolean {
  return inputTagHas(html, "value", value, true);
}

function hasCheckedName(html: string, name: string): boolean {
  return inputTagHas(html, "name", name, true);
}

describe("GitHub subscription editor UI", () => {
  test("preview panel identifies its sample, separates stored receipts from simulated matches and explains exclusions", () => {
    const html = renderToStaticMarkup(
      createElement(SubscriptionPreviewPanel, {
        result: {
          sample_size: 4,
          matched_count: 1,
          items: [
            { event_id: "evt-1", type: "github.pull_request.opened", matched: true, reasons: [] },
            { event_id: "evt-2", type: "github.pull_request.edited", matched: false, reasons: ["legacy_scope", "type"] },
            { event_id: "evt-3", type: "github.issue.opened", matched: false, reasons: ["actor"] },
          ],
        },
      }),
    );
    expect(html).toContain("样本");
    expect(html).toContain("最近最多 50");
    expect(html).toContain("不代表历史");
    expect(html).toContain("重复");
    expect(html).toContain("返回成功但不新增事件");
    expect(html).not.toContain("被去重拒绝");
    expect(html).toContain("投递");
    expect(html).toContain("上游 Hook");
    expect(html).toContain("未知");
    expect(html).toContain("样本数 4");
    expect(html).toContain("命中 1");
    expect(html).toContain("evt-1");
    expect(html).toContain("github.pull_request.opened");
    expect(html).toContain("旧兼容作用域不允许");
    expect(html).toContain("事件类型未匹配");
    expect(html).toContain("作者在排除列表中");
    expect(html).toContain("命中");
  });

  test("preview panel shows loading, error and empty sample states distinctly", () => {
    const loading = renderToStaticMarkup(createElement(SubscriptionPreviewPanel, { loading: true }));
    expect(loading).toContain("正在预览");
    const empty = renderToStaticMarkup(
      createElement(SubscriptionPreviewPanel, { result: { sample_size: 0, matched_count: 0, items: [] } }),
    );
    expect(empty).toContain("样本为空");
    expect(empty).toContain("样本数 0");
    const error = renderToStaticMarkup(
      createElement(SubscriptionPreviewPanel, { error: new Error("boom") }),
    );
    expect(error).toContain("boom");
  });

  test("GitHub editor renders group wildcard and individual multi-select controls for the default selection", () => {
    const html = renderToStaticMarkup(
      createElement(GitHubFilterEditor, {
        draft: defaultGitHubDraft(),
        onChange: () => {},
        scopeMode: "current",
        upgradeConfirmed: false,
        onUpgradeChange: () => {},
      }),
    );
    expect(hasCheckedValue(html, "github.pull_request.*")).toBe(true);
    expect(hasCheckedValue(html, "github.issue.opened")).toBe(true);
    expect(html).toContain("含未来新增动作");
    expect(html).toContain("全部事件");
    expect(html).toContain("添加自定义类型");
  });

  test("GitHub editor surfaces unknown stored tokens and legacy exact-only semantics with explicit upgrade confirmation", () => {
    const draft = draftFromGitHubFilter(
      { types: ["github.pull_request.*", "github.issue.opened", "github.pull_request.future_action"] },
      "legacy_v1",
    );
    const props = {
      draft,
      onChange: () => {},
      scopeMode: "legacy_v1" as const,
      upgradeConfirmed: false,
      onUpgradeChange: () => {},
    };
    const html = renderToStaticMarkup(createElement(GitHubFilterEditor, props));
    expect(html).toContain("legacy_v1");
    expect(html).toContain("仅精确匹配");
    expect(html).toContain("通配符");
    expect(html).toContain("不生效");
    expect(html).toContain("github.pull_request.*");
    expect(html).toContain("github.pull_request.future_action");
    expect(html).toContain("upgrade_scope");
    expect(html).toContain("我确认");
    expect(hasCheckedName(html, "upgrade_scope")).toBe(false);
    const upgraded = renderToStaticMarkup(
      createElement(GitHubFilterEditor, { ...props, upgradeConfirmed: true }),
    );
    expect(upgraded).toContain("升级后");
    expect(hasCheckedName(upgraded, "upgrade_scope")).toBe(true);
  });

  test("subscription form defaults new GitHub subscriptions to issue.opened and pull_request wildcard and exposes preview", () => {
    const html = renderToStaticMarkup(
      createElement(SubscriptionForm, {
        mode: "create",
        consumers: [consumer],
        sources: [githubSource],
        initialConsumerId: "con-1",
        initialSourceId: "src-gh",
        onCancel: () => {},
        onSave: async () => {},
        onPreview: async () => emptyPreview,
      }),
    );
    expect(hasCheckedValue(html, "github.issue.opened")).toBe(true);
    expect(hasCheckedValue(html, "github.pull_request.*")).toBe(true);
    expect(html).toContain("将保存 2 条规则");
    expect(html).not.toContain(">github.pull_request.opened</code>");
    expect(html).toContain("预览");
    expect(html).toContain("dependabot[bot]");
  });

  test("subscription form keeps generic sources on the plain comma-separated filter input", () => {
    const html = renderToStaticMarkup(
      createElement(SubscriptionForm, {
        mode: "create",
        consumers: [consumer],
        sources: [genericSource],
        initialConsumerId: "con-1",
        initialSourceId: "src-gen",
        onCancel: () => {},
        onSave: async () => {},
      }),
    );
    expect(html).toContain("事件类型白名单（逗号分隔，留空匹配全部）");
    expect(html).toContain("github.issue.opened, github.pull_request.opened");
    expect(html).not.toContain("含未来新增动作");
    expect(html).not.toContain("预览匹配");
  });

  test("edit form echoes stored wildcard, custom rules and legacy scope without dropping them", () => {
    const html = renderToStaticMarkup(
      createElement(SubscriptionForm, {
        mode: "edit",
        consumers: [consumer],
        sources: [githubSource],
        editSource: githubSource,
        subscription: {
          id: "sub-1",
          consumer_id: "con-1",
          source_id: "src-gh",
          enabled: true,
          scope_mode: "legacy_v1",
          filter: {
            types: ["github.pull_request.*", "github.issue.opened", "github.pull_request.future_action"],
            exclude_actors: ["dependabot[bot]"],
          },
          created_at: "2026-12-29T00:00:00Z",
          updated_at: "2026-12-29T00:00:00Z",
        },
        onCancel: () => {},
        onSave: async () => {},
        onPreview: async () => emptyPreview,
      }),
    );
    expect(html).toContain("legacy_v1");
    expect(html).toContain("github.pull_request.future_action");
    expect(html).toContain('value="dependabot[bot]"');
    expect(html).toContain("保存修改");
  });

  test("master-detail picker renders search input, all 13 categories with counts, and push action-less guidance", () => {
    const html = renderToStaticMarkup(
      createElement(GitHubFilterEditor, {
        draft: defaultGitHubDraft(),
        onChange: () => {},
        scopeMode: "current",
        upgradeConfirmed: false,
        onUpgradeChange: () => {},
      }),
    );
    expect(html).toContain('placeholder="筛选事件类型，如 pull_request"');
    const tabMatches = html.match(/role="tab"/g) ?? [];
    expect(tabMatches.length).toBe(13);
    expect(html).toContain("1/17");
    expect(html).toContain("全部");
    expect(html).toContain("0/1");
    expect(html).toContain("此事件类型无子动作（action）");
    expect(html).toContain("已选 2 条规则");
  });

  test("sticky modal footer groups preview, rule summary, cancel and submit actions", () => {
    const html = renderToStaticMarkup(
      createElement(SubscriptionForm, {
        mode: "create",
        consumers: [consumer],
        sources: [githubSource],
        initialConsumerId: "con-1",
        initialSourceId: "src-gh",
        onCancel: () => {},
        onSave: async () => {},
        onPreview: async () => emptyPreview,
      }),
    );
    const footerMatch = html.match(/<footer\b[^>]*>([\s\S]*?)<\/footer>/);
    expect(footerMatch).not.toBeNull();
    const footer = footerMatch?.[1] ?? "";
    expect(footer).toContain("预览匹配");
    expect(footer).toContain("将保存 2 条规则");
    expect(footer).toContain("取消");
    expect(footer).toContain("创建订阅");
    const sourceTrigger = html.match(/<button\b[^>]*id="sub-src"[^>]*>[\s\S]*?<\/button>/)?.[0] ?? "";
    expect(sourceTrigger).toContain('role="combobox"');
    expect(sourceTrigger).toContain("GitHub");
    expect(sourceTrigger).toContain("font-mono-code");
  });
});

describe("edit source resolution safeguards", () => {
  const storedGitHubSub = {
    id: "sub-gh",
    consumer_id: "con-1",
    source_id: "src-gh-not-in-list",
    enabled: true,
    scope_mode: "current" as const,
    filter: {
      types: ["github.pull_request.*", "github.issue.opened", "github.secret_scanning_alert.created"],
      exclude_actors: ["dependabot[bot]"],
    },
    created_at: "2026-12-29T00:00:00Z",
    updated_at: "2026-12-29T00:00:00Z",
  };

  test("edit echoes stored GitHub filter from editSource even when source list is empty and has no generic fallback", () => {
    const html = renderToStaticMarkup(
      createElement(SubscriptionForm, {
        mode: "edit",
        consumers: [consumer],
        sources: [],
        editSource: githubSource,
        subscription: storedGitHubSub,
        onCancel: () => {},
        onSave: async () => {},
        onPreview: async () => emptyPreview,
      }),
    );
    expect(hasCheckedValue(html, "github.pull_request.*")).toBe(true);
    expect(hasCheckedValue(html, "github.issue.opened")).toBe(true);
    expect(html).toContain("github.secret_scanning_alert.created");
    expect(html).toContain("保存修改");
    expect(html).toContain("将保存 3 条规则");
    expect(html).not.toContain("事件类型白名单（逗号分隔，留空匹配全部）");
  });

  test("editing without a resolved source waits instead of falling back to generic or submitting", () => {
    const html = renderToStaticMarkup(
      createElement(SubscriptionForm, {
        mode: "edit",
        consumers: [consumer],
        sources: [genericSource],
        subscription: storedGitHubSub,
        onCancel: () => {},
        onSave: async () => {},
        onPreview: async () => emptyPreview,
      }),
    );
    expect(html).toContain("正在加载实际订阅的 Source");
    expect(html).not.toContain("事件类型白名单（逗号分隔，留空匹配全部）");
    expect(html).not.toContain("保存修改");
    expect(html).not.toContain("创建订阅");
  });

  test("editing a generic source resolved by ID still uses the plain filter input", () => {
    const html = renderToStaticMarkup(
      createElement(SubscriptionForm, {
        mode: "edit",
        consumers: [consumer],
        sources: [],
        editSource: genericSource,
        subscription: {
          ...storedGitHubSub,
          id: "sub-gen",
          source_id: "src-gen-not-in-list",
          filter: { types: ["custom.event"], exclude_actors: [] },
        },
        onCancel: () => {},
        onSave: async () => {},
      }),
    );
    expect(html).toContain("事件类型白名单（逗号分隔，留空匹配全部）");
    expect(html).toContain('value="custom.event"');
    expect(html).not.toContain("含未来新增动作");
    expect(html).toContain("保存修改");
  });
});
