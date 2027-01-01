import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  addConditionRow,
  addConditionValue,
  addCustomTypes,
  applyFailureConditionShortcut,
  buildGitHubFilter,
  buildGitHubPatchBody,
  buildGitHubPreviewRequest,
  defaultGitHubDraft,
  describePreviewReason,
  draftFromGitHubFilter,
  draftFromSubscriptionConditions,
  isLegacyScope,
  legacyAllowedTypes,
  removeConditionRow,
  removeConditionValue,
  removeTypeToken,
  serializeConditions,
  serializeGitHubDraft,
  setSelectionMode,
  splitLegacyTokens,
  toggleExactType,
  toggleGroupWildcard,
  updateConditionField,
  updateConditionValueKind,
  updateConditionValueRaw,
  validateGitHubTypeToken,
  type ConditionDraft,
  type GitHubFilterDraft,
} from "../src/lib/github-event-selection.ts";
import { GitHubFilterEditor } from "../src/components/subscriptions/github-filter-editor.tsx";
import { SubscriptionPreviewPanel } from "../src/components/subscriptions/subscription-preview.tsx";
import { SubscriptionForm } from "../src/components/subscriptions/subscription-form.tsx";

describe("GitHub event filter selection", () => {
  test("new GitHub subscriptions default to issue.opened and all future pull request actions as single-type rules", () => {
    const draft = defaultGitHubDraft();
    expect(draft).toEqual({
      mode: "rules",
      rules: [
        { type: "github.issue.opened", conditions: [] },
        { type: "github.pull_request.*", conditions: [] },
      ],
    });
    expect(serializeGitHubDraft(draft)).toEqual({
      ok: true,
      rules: [{ type: "github.issue.opened" }, { type: "github.pull_request.*" }],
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
    let draft: GitHubFilterDraft = { mode: "selected", types: ["github.issue.opened", "github.pull_request.*"] };
    if (draft.mode !== "selected") return;
    expect(draft.types).toContain("github.pull_request.*");
    draft = toggleExactType(draft, "github.pull_request.edited");
    draft = toggleExactType(draft, "github.issue.closed");
    draft = toggleExactType(draft, "github.release.published");
    if (draft.mode !== "selected") return;
    expect(draft.types).toEqual([
      "github.issue.opened",
      "github.pull_request.*",
      "github.pull_request.edited",
      "github.issue.closed",
      "github.release.published",
    ]);
    draft = toggleGroupWildcard(draft, "pull_request_review");
    if (draft.mode !== "selected") return;
    expect(draft.types).toContain("github.pull_request_review.*");
    draft = toggleGroupWildcard(draft, "pull_request");
    if (draft.mode !== "selected") return;
    expect(draft.types).not.toContain("github.pull_request.*");
    // Removing the group wildcard keeps explicitly chosen exact actions.
    expect(draft.types).toContain("github.pull_request.edited");
    draft = toggleExactType(draft, "github.pull_request.edited");
    if (draft.mode !== "selected") return;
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
    const draft: GitHubFilterDraft = { mode: "selected", types: ["github.issue.opened", "github.pull_request.*"] };
    const added = addCustomTypes(
      draft,
      " github.pull_request.auto_merge_enabled, github.issue.opened , github.custom.* ",
    );
    expect(added.ok).toBe(true);
    if (added.ok && added.draft.mode === "selected") {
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
    const draft: GitHubFilterDraft = { mode: "selected", types: ["github.issue.opened", "github.pull_request.*"] };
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
    let cleared: GitHubFilterDraft = { mode: "selected", types: ["github.issue.opened", "github.pull_request.*"] };
    cleared = removeTypeToken(cleared, "github.issue.opened");
    cleared = removeTypeToken(cleared, "github.pull_request.*");
    expect(buildGitHubFilter(cleared, []).ok).toBe(false);
    expect(
      buildGitHubPatchBody({ draft: cleared, excludeActors: [], scopeMode: "current", upgradeConfirmed: false }).ok,
    ).toBe(false);
    expect(
      buildGitHubPreviewRequest({ sourceId: "src-1", draft: cleared, excludeActors: [], scopeMode: "current" }).ok,
    ).toBe(false);
    const all = setSelectionMode(cleared, "all");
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
    const draft: GitHubFilterDraft = { mode: "selected", types: ["github.issue.opened", "github.pull_request.*"] };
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

  test("GitHub editor renders group wildcard and individual multi-select controls in unified mode", () => {
    const html = renderToStaticMarkup(
      createElement(GitHubFilterEditor, {
        draft: { mode: "selected", types: ["github.issue.opened", "github.pull_request.*"] },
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
    expect(html).toContain("已选 2 条规则");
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
    expect(html).toContain("已选 2 条事件规则");
    expect(html).toContain("将保存 2 条事件规则");
    expect(html).not.toContain(">github.pull_request.opened</code>");
    expect(html).toContain("预览");
    expect(html).toContain("dependabot[bot]");
  });

  test("subscription form defaults generic sources to single-type event rules without preview", () => {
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
    expect(html).toContain('data-testid="generic-rule-1"');
    expect(html).toContain('id="generic-rule-1-type"');
    expect(html).not.toContain("事件类型白名单（逗号分隔，留空匹配全部）");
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
          title: "Legacy GitHub alerts",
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
        draft: { mode: "selected", types: ["github.issue.opened", "github.pull_request.*"] },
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
    expect(footer).toContain("将保存 2 条事件规则");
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
    title: "GitHub alerts",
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
describe("subscription conditions", () => {
  const conditionDrafts = [
    { field: "conclusion", values: [{ kind: "string" as const, raw: "failure" }] },
    {
      field: "retries",
      values: [
        { kind: "number" as const, raw: "0" },
        { kind: "number" as const, raw: "-2" },
      ],
    },
    {
      field: "draft",
      values: [
        { kind: "boolean" as const, raw: "true" },
        { kind: "boolean" as const, raw: "false" },
      ],
    },
    {
      field: "mixed",
      values: [
        { kind: "string" as const, raw: "5" },
        { kind: "number" as const, raw: "5" },
        { kind: "string" as const, raw: "true" },
        { kind: "boolean" as const, raw: "true" },
      ],
    },
  ];
  const conditionPayload = [
    { field: "conclusion", operator: "in", values: ["failure"] },
    { field: "retries", operator: "in", values: [0, -2] },
    { field: "draft", operator: "in", values: [true, false] },
    { field: "mixed", operator: "in", values: ["5", 5, "true", true] },
  ];

  test("create, edit and preview bodies preserve typed conditions and actor exclusions", () => {
    const draft: GitHubFilterDraft = { mode: "selected", types: ["github.issue.opened", "github.pull_request.*"] };
    expect(buildGitHubFilter(draft, ["dependabot[bot]"], conditionDrafts)).toEqual({
      ok: true,
      filter: {
        types: ["github.issue.opened", "github.pull_request.*"],
        exclude_actors: ["dependabot[bot]"],
        conditions: conditionPayload,
      },
    });
    expect(
      buildGitHubPatchBody({
        draft,
        excludeActors: ["dependabot[bot]"],
        scopeMode: "current",
        upgradeConfirmed: false,
        conditions: conditionDrafts,
      }),
    ).toEqual({
      ok: true,
      body: {
        filter: {
          types: ["github.issue.opened", "github.pull_request.*"],
          exclude_actors: ["dependabot[bot]"],
          conditions: conditionPayload,
        },
      },
    });
    expect(
      buildGitHubPreviewRequest({
        sourceId: "src-1",
        draft,
        excludeActors: ["dependabot[bot]"],
        scopeMode: "current",
        subscriptionId: "sub-1",
        conditions: conditionDrafts,
      }),
    ).toEqual({
      ok: true,
      body: {
        source_id: "src-1",
        filter: {
          types: ["github.issue.opened", "github.pull_request.*"],
          exclude_actors: ["dependabot[bot]"],
          conditions: conditionPayload,
        },
        subscription_id: "sub-1",
      },
    });
  });

  test("condition reason has an explicit preview label", () => {
    expect(describePreviewReason("condition")).toBe("事件摘要字段不满足条件");
  });
});
describe("subscription condition drafts", () => {
  test("stored conditions round-trip typed values through draft and serialization", () => {
    const stored = {
      types: ["github.workflow_run.completed"],
      exclude_actors: ["dependabot[bot]"],
      conditions: [
        { field: "conclusion", operator: "in", values: ["failure"] },
        { field: "retries", operator: "in", values: [0, -2, 9007199254740991] },
        { field: "draft", operator: "in", values: [true, false] },
        { field: "mixed", operator: "in", values: ["5", 5, "true", true] },
      ],
    };
    const draft = draftFromSubscriptionConditions(stored);
    expect(draft).toEqual([
      { field: "conclusion", values: [{ kind: "string", raw: "failure" }] },
      {
        field: "retries",
        values: [
          { kind: "number", raw: "0" },
          { kind: "number", raw: "-2" },
          { kind: "number", raw: "9007199254740991" },
        ],
      },
      {
        field: "draft",
        values: [
          { kind: "boolean", raw: "true" },
          { kind: "boolean", raw: "false" },
        ],
      },
      {
        field: "mixed",
        values: [
          { kind: "string", raw: "5" },
          { kind: "number", raw: "5" },
          { kind: "string", raw: "true" },
          { kind: "boolean", raw: "true" },
        ],
      },
    ]);
    expect(serializeConditions(draft)).toEqual({ ok: true, conditions: stored.conditions });
  });

  test("clearing or omitting conditions does not restrict and omits conditions from the filter body", () => {
    expect(serializeConditions([])).toEqual({ ok: true, conditions: [] });
    const patch = buildGitHubPatchBody({
      draft: { mode: "selected", types: ["github.issue.opened", "github.pull_request.*"] },
      excludeActors: [],
      scopeMode: "current",
      upgradeConfirmed: false,
      conditions: [],
    });
    expect(patch).toEqual({
      ok: true,
      body: { filter: { types: ["github.issue.opened", "github.pull_request.*"] } },
    });
  });

  test("invalid condition drafts fail instead of dropping rows or coercing types", () => {
    const stringValue = (raw: string) => ({ kind: "string" as const, raw });
    const condition = (field: string, values: Array<{ kind: "string" | "number" | "boolean"; raw: string }> = [stringValue("failure")]) => ({
      field,
      values,
    });

    const valid = serializeConditions([condition("conclusion")]);
    expect(valid).toEqual({ ok: true, conditions: [{ field: "conclusion", operator: "in", values: ["failure"] }] });

    const fieldCases = ["", "   ", "a.b", "a-b", "a b", "字段", "a".repeat(65)];
    for (const field of fieldCases) {
      const result = serializeConditions([condition(field)]);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain("字段");
    }
    const okField = serializeConditions([condition("a".repeat(64))]);
    expect(okField.ok).toBe(true);
    expect(serializeConditions([condition("_under_score_9")]).ok).toBe(true);

    expect(serializeConditions([condition("conclusion", [])]).ok).toBe(false);
    const row64 = "x".repeat(64);
    const row65 = "x".repeat(65);
    const values32 = Array.from({ length: 32 }, (_, i) => stringValue("v" + i));
    const values33 = Array.from({ length: 33 }, (_, i) => stringValue("v" + i));
    expect(serializeConditions([condition("f", values32)]).ok).toBe(true);
    expect(serializeConditions([condition("f", values33)]).ok).toBe(false);
    expect(serializeConditions(Array.from({ length: 16 }, () => condition("conclusion"))).ok).toBe(true);
    expect(serializeConditions(Array.from({ length: 17 }, () => condition("conclusion"))).ok).toBe(false);

    const stringCases = ["", "x".repeat(257)];
    for (const raw of stringCases) {
      expect(serializeConditions([condition("f", [stringValue(raw)])]).ok).toBe(false);
    }
    expect(serializeConditions([condition("f", [stringValue("x".repeat(256))])]).ok).toBe(true);
    expect(serializeConditions([condition("f", [stringValue("x".repeat(256))])])).toEqual({
      ok: true,
      conditions: [{ field: "f", operator: "in", values: ["x".repeat(256)] }],
    });

    const badNumbers = ["", "1.5", "abc", "1e3", "5px", "9007199254740992", "-9007199254740992"];
    for (const raw of badNumbers) {
      expect(serializeConditions([condition("f", [{ kind: "number", raw }])]).ok).toBe(false);
    }
    expect(serializeConditions([condition("f", [{ kind: "number", raw: "9007199254740991" }, { kind: "number", raw: "-9007199254740991" }])])).toEqual({
      ok: true,
      conditions: [{ field: "f", operator: "in", values: [9007199254740991, -9007199254740991] }],
    });

    for (const raw of ["yes", "1", "TRUE", ""]) {
      expect(serializeConditions([condition("f", [{ kind: "boolean", raw }])]).ok).toBe(false);
    }

    const mixedRows = serializeConditions([condition("conclusion"), condition("bad.field")]);
    expect(mixedRows.ok).toBe(false);
    if (!mixedRows.ok) expect(mixedRows.error).toContain("第 2 个条件");

    const topLevelDraft: GitHubFilterDraft = {
      mode: "selected",
      types: ["github.issue.opened", "github.pull_request.*"],
    };
    const builder = buildGitHubFilter(topLevelDraft, ["bot"], [condition("bad.field")]);
    expect(builder.ok).toBe(false);
    const patch = buildGitHubPatchBody({
      draft: topLevelDraft,
      excludeActors: [],
      scopeMode: "current",
      upgradeConfirmed: false,
      conditions: [condition("conclusion", [stringValue("")])],
    });
    expect(patch.ok).toBe(false);
    const preview = buildGitHubPreviewRequest({
      sourceId: "src-1",
      draft: topLevelDraft,
      excludeActors: [],
      scopeMode: "current",
      conditions: [condition("conclusion", [{ kind: "boolean", raw: "yes" }])],
    });
    expect(preview.ok).toBe(false);
  });

  test("hydration keeps invalid rows and values so serialization can reject them", () => {
    const draft = draftFromSubscriptionConditions({
      conditions: [
        { field: "x", operator: "in", values: [null, { nested: true }] },
        { field: "y", values: "not-array" },
        null,
      ],
    });
    expect(draft).toHaveLength(3);
    expect(draft[0]?.values).toHaveLength(2);
    expect(draft[0]?.values.every((value) => value.kind === "invalid")).toBe(true);
    expect(draft[1]?.values).toEqual([]);
    expect(serializeConditions(draft).ok).toBe(false);
  });

  test("add, edit and remove condition rows and typed values keep siblings", () => {
    let draft: ConditionDraft[] = [];
    draft = addConditionRow(draft);
    expect(draft).toEqual([{ field: "", values: [{ kind: "string", raw: "" }] }]);
    draft = updateConditionField(draft, 0, "conclusion");
    draft = updateConditionValueRaw(draft, 0, 0, "failure");
    draft = addConditionValue(draft, 0);
    draft = updateConditionValueKind(draft, 0, 1, "number");
    draft = updateConditionValueRaw(draft, 0, 1, "42");
    expect(serializeConditions(draft)).toEqual({
      ok: true,
      conditions: [{ field: "conclusion", operator: "in", values: ["failure", 42] }],
    });
    draft = removeConditionValue(draft, 0, 0);
    expect(serializeConditions(draft)).toEqual({
      ok: true,
      conditions: [{ field: "conclusion", operator: "in", values: [42] }],
    });
    draft = addConditionRow(draft);
    draft = updateConditionField(draft, 1, "is_draft");
    draft = updateConditionValueKind(draft, 1, 0, "boolean");
    draft = updateConditionValueRaw(draft, 1, 0, "false");
    expect(draft).toHaveLength(2);
    expect(serializeConditions(draft)).toEqual({
      ok: true,
      conditions: [
        { field: "conclusion", operator: "in", values: [42] },
        { field: "is_draft", operator: "in", values: [false] },
      ],
    });
    draft = removeConditionRow(draft, 0);
    expect(draft).toEqual([{ field: "is_draft", values: [{ kind: "boolean", raw: "false" }] }]);
  });

  test("failure shortcut adds conclusion in failure once without dropping existing conditions", () => {
    const existing: ConditionDraft[] = [{ field: "retries", values: [{ kind: "number", raw: "3" }] }];
    const draft = applyFailureConditionShortcut(existing);
    expect(draft).toEqual([
      ...existing,
      { field: "conclusion", values: [{ kind: "string", raw: "failure" }] },
    ]);
    expect(serializeConditions(draft)).toEqual({
      ok: true,
      conditions: [
        { field: "retries", operator: "in", values: [3] },
        { field: "conclusion", operator: "in", values: ["failure"] },
      ],
    });
    expect(applyFailureConditionShortcut(draft)).toEqual(draft);
    const conclusion: ConditionDraft[] = [{ field: "conclusion", values: [{ kind: "string", raw: "cancelled" }] }];
    expect(applyFailureConditionShortcut(conclusion)).toEqual([
      { field: "conclusion", values: [{ kind: "string", raw: "cancelled" }, { kind: "string", raw: "failure" }] },
    ]);
    const full: ConditionDraft[] = Array.from({ length: 16 }, (_, i) => ({
      field: "f" + i,
      values: [{ kind: "string", raw: "x" }],
    }));
    expect(applyFailureConditionShortcut(full)).toEqual(full);

    const withSuccess: ConditionDraft[] = [{ field: "conclusion", values: [{ kind: "string", raw: "success" }] }];
    expect(applyFailureConditionShortcut(withSuccess)).toEqual([
      {
        field: "conclusion",
        values: [
          { kind: "string", raw: "success" },
          { kind: "string", raw: "failure" },
        ],
      },
    ]);
    const alreadyFailure: ConditionDraft[] = [
      {
        field: "conclusion",
        values: [
          { kind: "string", raw: "success" },
          { kind: "string", raw: "failure" },
        ],
      },
    ];
    expect(applyFailureConditionShortcut(alreadyFailure)).toEqual(alreadyFailure);

    const thirtyOne: ConditionDraft[] = [
      {
        field: "conclusion",
        values: Array.from({ length: 31 }, (_, i) => ({ kind: "string" as const, raw: "v" + i })),
      },
    ];
    const atLimit = applyFailureConditionShortcut(thirtyOne);
    expect(atLimit[0]?.values).toHaveLength(32);
    expect(atLimit[0]?.values[31]).toEqual({ kind: "string", raw: "failure" });
    expect(serializeConditions(atLimit).ok).toBe(true);

    const fullValues: ConditionDraft[] = [
      {
        field: "conclusion",
        values: Array.from({ length: 32 }, (_, i) => ({ kind: "string" as const, raw: "v" + i })),
      },
    ];
    expect(applyFailureConditionShortcut(fullValues)).toEqual(fullValues);
    expect(applyFailureConditionShortcut(fullValues)[0]?.values).toHaveLength(32);

    const sixteenWithConclusion: ConditionDraft[] = [
      { field: "conclusion", values: [{ kind: "string", raw: "success" }] },
      ...Array.from({ length: 15 }, (_, i) => ({
        field: "f" + i,
        values: [{ kind: "string" as const, raw: "x" }],
      })),
    ];
    expect(applyFailureConditionShortcut(sixteenWithConclusion)[0]?.values).toHaveLength(2);
  });
});
describe("subscription condition editor form", () => {
  const storedConditions = [
    { field: "conclusion", operator: "in", values: ["failure"] },
    { field: "retries", operator: "in", values: [0, -2] },
    { field: "draft", operator: "in", values: [true, false] },
    { field: "mixed", operator: "in", values: ["5", 5, "true", true] },
  ];
  const storedSubscription = {
    id: "sub-cond",
    consumer_id: "con-1",
    source_id: "src-gh",
    title: "Condition alerts",
    enabled: true,
    scope_mode: "current" as const,
    filter: {
      types: ["github.workflow_run.completed"],
      exclude_actors: ["dependabot[bot]"],
      conditions: storedConditions,
    },
    created_at: "2026-12-29T00:00:00Z",
    updated_at: "2026-12-29T00:00:00Z",
  };

  test("condition editor renders for GitHub and generic sources with failure shortcut, all-conditions rule and missing-field warning", () => {
    for (const source of [githubSource, genericSource]) {
      const html = renderToStaticMarkup(
        createElement(SubscriptionForm, {
          mode: "create",
          consumers: [consumer],
          sources: [source],
          onCancel: () => {},
          onSave: async () => {},
        }),
      );
      expect(html).toContain("事件条件");
      expect(html).toContain("加入失败结果（failure）");
      expect(html).not.toContain("失败快捷条件：conclusion = failure");
      expect(html).toContain("保留已选结果");
      expect(html).toContain("添加条件");
      expect(html).toContain("所有条件都必须满足");
      expect(html).toContain("缺失字段");
      expect(html).toContain("PR");
    }
  });

  function shortcutButton(html: string): string {
    const buttons = html.match(/<button\b[^>]*>[\s\S]*?<\/button>/g) ?? [];
    return buttons.find((button) => button.includes("加入失败结果（failure）")) ?? "";
  }

  test("failure shortcut states OR explicitly and disables when failure exists or values are full", () => {
    const renderEdit = (conditions: Array<{ field: string; operator: "in"; values: Array<string | number | boolean> }>) =>
      renderToStaticMarkup(
        createElement(SubscriptionForm, {
          mode: "edit",
          consumers: [consumer],
          sources: [githubSource],
          editSource: githubSource,
          subscription: {
            ...storedSubscription,
            filter: { ...storedSubscription.filter, conditions },
          },
          onCancel: () => {},
          onSave: async () => {},
        }),
      );
    const withSuccess = renderEdit([{ field: "conclusion", operator: "in", values: ["success"] }]);
    const enabledButton = shortcutButton(withSuccess);
    expect(enabledButton).toContain("加入失败结果（failure）");
    expect(enabledButton).not.toContain("disabled");
    expect(withSuccess).toContain("保留已选结果");

    const withFailure = renderEdit([{ field: "conclusion", operator: "in", values: ["success", "failure"] }]);
    expect(shortcutButton(withFailure)).toContain("disabled");

    const fullValues = Array.from({ length: 32 }, (_, i) => "v" + i);
    const withFullValues = renderEdit([{ field: "conclusion", operator: "in", values: fullValues }]);
    expect(shortcutButton(withFullValues)).toContain("disabled");

    const withRoom = renderEdit([{ field: "conclusion", operator: "in", values: fullValues.slice(0, 31) }]);
    expect(shortcutButton(withRoom)).not.toContain("disabled");
  });

  test("GitHub edit form echoes typed conditions and actor exclusions and exposes row controls", () => {
    const html = renderToStaticMarkup(
      createElement(SubscriptionForm, {
        mode: "edit",
        consumers: [consumer],
        sources: [githubSource],
        editSource: githubSource,
        subscription: storedSubscription,
        onCancel: () => {},
        onSave: async () => {},
        onPreview: async () => emptyPreview,
      }),
    );
    expect(html).toContain('value="dependabot[bot]"');
    expect(html).toContain('value="conclusion"');
    expect(html).toContain('value="retries"');
    expect(html).toContain('value="failure"');
    expect(html).toContain('value="draft"');
    expect(html).toContain('value="mixed"');
    expect(html).toContain('value="true"');
    expect(html).toContain('value="false"');
    expect(html).toContain('value="-2"');
    expect(html).toContain("删除条件");
    expect(html).toContain("添加值");
    expect(html).toContain("移除");
    expect(html).toContain("保存修改");
  });

  test("generic edit form echoes stored conditions and actor exclusions", () => {
    const html = renderToStaticMarkup(
      createElement(SubscriptionForm, {
        mode: "edit",
        consumers: [consumer],
        sources: [genericSource],
        editSource: genericSource,
        subscription: {
          ...storedSubscription,
          id: "sub-gen-cond",
          source_id: "src-gen",
          filter: {
            types: ["custom.event"],
            exclude_actors: ["bot"],
            conditions: storedConditions,
          },
        },
        onCancel: () => {},
        onSave: async () => {},
      }),
    );
    expect(html).toContain('value="bot"');
    expect(html).toContain('value="conclusion"');
    expect(html).toContain('value="failure"');
    expect(html).toContain('value="mixed"');
    expect(html).toContain("事件类型白名单（逗号分隔，留空匹配全部）");
  });

  test("preview panel labels condition exclusions explicitly", () => {
    const html = renderToStaticMarkup(
      createElement(SubscriptionPreviewPanel, {
        result: {
          sample_size: 1,
          matched_count: 0,
          items: [
            {
              event_id: "evt-c",
              type: "github.workflow_run.completed",
              matched: false,
              reasons: ["condition"],
            },
          ],
        },
      }),
    );
    expect(html).toContain("事件摘要字段不满足条件");
    expect(html).toContain("条件排除");
    expect(html).not.toContain("排除原因：condition");
  });

  test("generic filter builder preserves typed conditions and actor exclusions and rejects invalid drafts", async () => {
    const mod = await import("../src/components/subscriptions/subscription-form.tsx");
    const build = (mod as Record<string, unknown>).buildSubscriptionFilterFromForm as
      | ((input: {
          types: readonly string[];
          excludeActors: readonly string[];
          conditions: readonly ConditionDraft[];
        }) =>
          | { ok: true; filter: { types?: string[]; exclude_actors?: string[]; conditions?: unknown } }
          | { ok: false; error: string })
      | undefined;
    expect(typeof build).toBe("function");
    if (!build) return;
    const conditions: ConditionDraft[] = [
      { field: "conclusion", values: [{ kind: "string", raw: "failure" }] },
      {
        field: "retries",
        values: [
          { kind: "number", raw: "3" },
          { kind: "boolean", raw: "true" },
        ],
      },
    ];
    expect(build({ types: [" custom.event ", ""], excludeActors: [" bot "], conditions })).toEqual({
      ok: true,
      filter: {
        types: ["custom.event"],
        exclude_actors: ["bot"],
        conditions: [
          { field: "conclusion", operator: "in", values: ["failure"] },
          { field: "retries", operator: "in", values: [3, true] },
        ],
      },
    });
    expect(build({ types: [], excludeActors: [], conditions: [] })).toEqual({ ok: true, filter: {} });
    const invalid = build({
      types: [],
      excludeActors: [],
      conditions: [{ field: "a.b", values: [{ kind: "string", raw: "x" }] }],
    });
    expect(invalid.ok).toBe(false);
  });
});
