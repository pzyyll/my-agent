import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { GitHubFilterEditor } from "../src/components/subscriptions/github-filter-editor.tsx";
import { SubscriptionFilterSummary } from "../src/components/subscriptions/subscription-filter-summary.tsx";
import { SubscriptionForm, buildSubscriptionFilterFromForm } from "../src/components/subscriptions/subscription-form.tsx";
import { SubscriptionPreviewPanel } from "../src/components/subscriptions/subscription-preview.tsx";
import {
  describeGitHubRuleScope,
  duplicateRule,
  isWorkflowLikeGitHubType,
  MAX_RULES,
  type GitHubFilterDraft,
} from "../src/lib/github-event-selection.ts";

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

const failures = ["failure", "startup_failure", "timed_out"];
const storedRules = [
  { type: "github.issue.opened" },
  {
    type: "github.workflow_run.completed",
    conditions: [{ field: "conclusion", operator: "in" as const, values: failures }],
  },
  {
    type: "github.workflow_run.completed",
    conditions: [{ field: "conclusion", operator: "in" as const, values: ["success"] }],
  },
  { type: "github.pull_request.opened" },
];

function inputTags(html: string): string[] {
  return html.match(/<input\b[^>]*>/g) ?? [];
}

function inputTag(html: string, predicate: (tag: string) => boolean): string | undefined {
  return inputTags(html).find(predicate);
}

function hasInput(html: string, value: string, opts: { name?: string; checked?: boolean; type?: string } = {}): boolean {
  return inputTag(html, (tag) => {
    if (!tag.includes(`value="${value}"`)) return false;
    if (opts.name !== undefined && !tag.includes(`name="${opts.name}"`)) return false;
    if (opts.type !== undefined && !tag.includes(`type="${opts.type}"`)) return false;
    if (opts.checked !== undefined && tag.includes('checked=""') !== opts.checked) return false;
    return true;
  }) !== undefined;
}

function radioTag(html: string, name: string, value: string): string | undefined {
  return inputTag(html, (tag) => tag.includes(`name="${name}"`) && tag.includes(`value="${value}"`));
}

function buttonTag(html: string, marker: string): string | undefined {
  return (html.match(/<button\b[^>]*>[\s\S]*?<\/button>/g) ?? []).find((tag) => tag.includes(marker));
}

function isDisabled(tag: string | undefined): boolean {
  return tag !== undefined && /\bdisabled(="")?/.test(tag);
}

const emptyPreview = { sample_size: 0, matched_count: 0, items: [] };

function rulesSubscription(overrides: Record<string, unknown> = {}) {
  return {
    id: "sub-rules",
    consumer_id: "con-1",
    source_id: "src-gh",
    title: "Rules alerts",
    enabled: true,
    scope_mode: "current" as const,
    filter: { rules: storedRules, exclude_actors: ["blocked"] },
    created_at: "2026-12-29T00:00:00Z",
    updated_at: "2026-12-29T00:00:00Z",
    ...overrides,
  };
}

describe("single-type event rules GitHub editor", () => {
  test("edit form echoes every stored rule, duplicate types and per-rule conditions without group wording", () => {
    const html = renderToStaticMarkup(
      createElement(SubscriptionForm, {
        mode: "edit",
        consumers: [consumer],
        sources: [githubSource],
        editSource: githubSource,
        subscription: rulesSubscription(),
        onCancel: () => {},
        onSave: async () => {},
        onPreview: async () => emptyPreview,
      }),
    );
    expect(html).toContain("已选 4 条事件规则");
    expect(html).toContain("将保存 4 条事件规则");
    expect(html).toContain("4/64 条");
    expect(html).not.toContain("全部事件模式");
    expect(html).not.toContain("已选 0 条规则");
    expect(html).not.toContain("将保存：全部事件");
    expect(html).not.toContain("分组");
    expect(html).not.toContain("组内");
    expect(html).not.toContain("组间");
    for (const index of [1, 2, 3, 4]) expect(html).toContain(`data-testid="rule-${index}"`);
    expect(hasInput(html, "github.issue.opened", { name: "rule-1-type", checked: true, type: "radio" })).toBe(true);
    expect(hasInput(html, "github.issue.opened", { name: "rule-2-type", checked: true })).toBe(false);
    expect(hasInput(html, "github.workflow_run.completed", { name: "rule-2-type", checked: true, type: "radio" })).toBe(true);
    expect(hasInput(html, "github.workflow_run.completed", { name: "rule-3-type", checked: true, type: "radio" })).toBe(true);
    expect(hasInput(html, "github.pull_request.opened", { name: "rule-4-type", checked: true, type: "radio" })).toBe(true);
    expect(html).not.toContain('name="rule-1-types"');
    expect(html).toContain('id="rule-2-condition-field-0"');
    expect(html).toContain('aria-label="第 2 条规则 条件 1 字段"');
    expect(html).toContain('aria-label="第 2 条规则 条件 1 值 1"');
    expect(html).toContain('value="startup_failure"');
    expect(html).toContain('value="timed_out"');
    expect(html).toContain('id="rule-3-condition-field-0"');
    expect(html).toContain('aria-label="第 3 条规则 条件 1 值 1"');
    expect(html).toContain('value="success"');
    expect(html).not.toContain('id="rule-1-condition-field-0"');
    expect(html).not.toContain('id="rule-4-condition-field-0"');
    expect(html).toContain('value="blocked"');
    expect(html).toContain('data-testid="add-rule"');
    expect(html).toContain("预览匹配");
    expect(html).toContain("保存修改");
    const single = radioTag(html, "github-rule-mode", "single");
    const rules = radioTag(html, "github-rule-mode", "rules");
    expect(rules).toContain('checked=""');
    expect(isDisabled(single)).toBe(true);
    expect(html).toContain('data-testid="rule-collapse-blocked"');
    expect(html).toContain("条件");
    expect(html).toContain("放宽");
    expect(html).not.toContain("组内条件");
  });

  test("old top-level filter stays in unified mode and can switch to event rules", () => {
    const html = renderToStaticMarkup(
      createElement(SubscriptionForm, {
        mode: "edit",
        consumers: [consumer],
        sources: [githubSource],
        editSource: githubSource,
        subscription: rulesSubscription({
          filter: {
            types: ["github.workflow_run.completed"],
            exclude_actors: ["blocked"],
            conditions: [{ field: "conclusion", operator: "in", values: failures }],
          },
        }),
        onCancel: () => {},
        onSave: async () => {},
        onPreview: async () => emptyPreview,
      }),
    );
    expect(html).toContain("已选 1 条规则");
    expect(html).toContain("将保存 1 条规则");
    expect(html).not.toContain('data-testid="rule-1"');
    expect(html).toContain('id="condition-field-0"');
    expect(html).toContain("条件 1 字段");
    expect(html).toContain("混合订阅中的 PR");
    expect(radioTag(html, "github-rule-mode", "single")).toContain('checked=""');
    expect(isDisabled(radioTag(html, "github-rule-mode", "rules"))).toBe(false);
    expect(html).toContain("事件规则（每条一个事件类型，可加条件）");
    expect(html).not.toContain("分组");
  });

  test("new GitHub subscriptions default to event rules with single-type radio controls and rule-scoped conditions", () => {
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
    expect(html).toContain("已选 2 条事件规则");
    expect(html).toContain("将保存 2 条事件规则");
    expect(html).toContain("2/64 条");
    expect(radioTag(html, "github-rule-mode", "rules")).toContain('checked=""');
    expect(isDisabled(radioTag(html, "github-rule-mode", "single"))).toBe(false);
    expect(html).toContain('data-testid="rule-1"');
    expect(html).toContain('data-testid="rule-2"');
    expect(hasInput(html, "github.issue.opened", { name: "rule-1-type", checked: true, type: "radio" })).toBe(true);
    expect(hasInput(html, "github.pull_request.*", { name: "rule-2-type", checked: true, type: "radio" })).toBe(true);
    expect(html).not.toContain('id="condition-field-0"');
    expect(html).not.toContain('id="rule-1-condition-field-0"');
    expect(html).not.toContain('id="rule-2-condition-field-0"');
    expect(html).toContain('data-testid="rule-1-add-condition"');
  });

  test("event rule editor shows single-select semantics, 64 rule limit and prefixed controls", () => {
    const draft: GitHubFilterDraft = {
      mode: "rules",
      rules: [
        {
          type: "github.workflow_run.completed",
          conditions: [{ field: "conclusion", values: failures.map((raw) => ({ kind: "string" as const, raw })) }],
        },
      ],
    };
    const html = renderToStaticMarkup(
      createElement(GitHubFilterEditor, {
        draft,
        onChange: () => {},
        scopeMode: "current",
        upgradeConfirmed: false,
        onUpgradeChange: () => {},
      }),
    );
    expect(html).toContain("每条规则选择一个事件类型");
    expect(html).toContain("多条规则任一命中");
    expect(html).toContain("同一条规则内所有条件必须全部满足");
    expect(html).toContain("排除作者对所有规则生效");
    expect(html).toContain("github.workflow_run.completed · 1 个条件");
    expect(html).toContain("已选 1 条事件规则");
    expect(html).toContain("1/64 条");
    expect(isDisabled(buttonTag(html, 'data-testid="remove-rule-1"'))).toBe(true);
    expect(isDisabled(radioTag(html, "github-rule-mode", "single"))).toBe(false);
    expect(html).toContain('id="rule-1-condition-field-0"');
    expect(html).toContain('aria-label="第 1 条规则 条件 1 字段"');
    expect(html).toContain('aria-label="第 1 条规则 条件 1 值 1 类型"');
    expect(html).toContain('data-testid="rule-1-add-condition"');
    expect(html).toContain('data-testid="rule-1-failure-shortcut"');
    expect(html).toContain("第 1 条规则条件（可选）");
    expect(html).toContain("只影响本条规则");
    expect(html).not.toContain("混合订阅中的 PR");
    expect(html).toContain('id="rule-1-type-search"');
    expect(html).toContain('data-testid="rule-1-add-custom-type"');
    expect(hasInput(html, "github.workflow_run.completed", { name: "rule-1-type", checked: true, type: "radio" })).toBe(true);
    expect(html).not.toContain('name="rule-1-types"');
    expect(html).not.toContain('name="github-selection-mode"');
    expect(html).not.toContain("全部事件（当前作用域内全部");
    expect(html).not.toContain("分组");
  });

  test("unified mode can convert to event rules while all-events mode stays blocked", () => {
    const allHtml = renderToStaticMarkup(
      createElement(GitHubFilterEditor, {
        draft: { mode: "all", types: [] },
        onChange: () => {},
        scopeMode: "current",
        upgradeConfirmed: false,
        onUpgradeChange: () => {},
      }),
    );
    expect(isDisabled(radioTag(allHtml, "github-rule-mode", "rules"))).toBe(true);
    expect(allHtml).toContain("全部事件不能直接转换为事件规则");
    expect(allHtml).not.toContain("分组");

    const unifiedHtml = renderToStaticMarkup(
      createElement(GitHubFilterEditor, {
        draft: { mode: "selected", types: ["github.workflow_run.completed"] },
        onChange: () => {},
        scopeMode: "current",
        upgradeConfirmed: false,
        onUpgradeChange: () => {},
        conditions: [{ field: "conclusion", values: [{ kind: "string", raw: "failure" }] }],
        onConditionsChange: () => {},
      }),
    );
    expect(isDisabled(radioTag(unifiedHtml, "github-rule-mode", "rules"))).toBe(false);
    expect(unifiedHtml).toContain("已选 1 条规则");
    expect(unifiedHtml).not.toContain('data-testid="rule-1"');
  });

  test("unconditional multi-rule filters can collapse safely into unified mode", () => {
    const mergeable: GitHubFilterDraft = {
      mode: "rules",
      rules: [
        { type: "github.issue.opened", conditions: [] },
        { type: "github.pull_request.*", conditions: [] },
      ],
    };
    const html = renderToStaticMarkup(
      createElement(GitHubFilterEditor, {
        draft: mergeable,
        onChange: () => {},
        scopeMode: "current",
        upgradeConfirmed: false,
        onUpgradeChange: () => {},
      }),
    );
    expect(isDisabled(radioTag(html, "github-rule-mode", "single"))).toBe(false);
    expect(html).not.toContain('data-testid="rule-collapse-blocked"');
    expect(hasInput(html, "github.issue.opened", { name: "rule-1-type", checked: true, type: "radio" })).toBe(true);
    expect(hasInput(html, "github.pull_request.*", { name: "rule-2-type", checked: true, type: "radio" })).toBe(true);
  });

  test("legacy scope keeps its exact-only warning and explicit upgrade for event rules", () => {
    const html = renderToStaticMarkup(
      createElement(GitHubFilterEditor, {
        draft: {
          mode: "rules",
          rules: [
            { type: "github.issue.opened", conditions: [] },
            { type: "github.pull_request.*", conditions: [] },
          ],
        },
        onChange: () => {},
        scopeMode: "legacy_v1",
        upgradeConfirmed: false,
        onUpgradeChange: () => {},
      }),
    );
    expect(html).toContain("legacy_v1");
    expect(html).toContain("仅精确匹配");
    expect(html).toContain("upgrade_scope");
    expect(html).toContain("我确认");
    expect(hasInput(html, "github.issue.opened", { name: "rule-1-type", checked: true, type: "radio" })).toBe(true);
    expect(hasInput(html, "github.pull_request.edited", { name: "rule-1-type" })).toBe(false);
    expect(html).toContain("旧作用域允许的精确类型（单选）");
    expect(html).toContain("已存通配符（旧作用域下不生效）");
    expect(html).toContain("github.pull_request.*");
    expect(hasInput(html, "github.pull_request.*", { name: "rule-2-type" })).toBe(false);
  });
});

describe("single-type event rules filter list display", () => {
  test("renders each rule with one type and its conditions instead of group wording", () => {
    const html = renderToStaticMarkup(
      createElement(SubscriptionFilterSummary, {
        filter: { rules: storedRules, exclude_actors: ["blocked"] },
        scopeMode: "current",
      }),
    );
    expect(html).toContain("事件规则");
    expect(html).not.toContain("分组");
    expect(html).not.toContain("组");
    expect(html).toContain("4 条");
    for (const index of [1, 2, 3, 4]) expect(html).toContain(`第 ${index} 条`);
    expect(html).toContain("github.issue.opened");
    expect(html).toContain("github.workflow_run.completed");
    expect(html).toContain("github.pull_request.opened");
    expect(html).toContain("conclusion in failure, startup_failure, timed_out");
    expect(html).toContain("conclusion in success");
    expect(html).toContain('data-testid="subscription-rules"');
    expect(html).toContain('data-testid="subscription-rules-badge"');
    expect(html).toContain('data-testid="subscription-rules-count"');
    expect(html).toContain('data-testid="subscription-rule-1"');
    expect(html).toContain('data-testid="subscription-rule-2"');
    expect(html).toContain('data-testid="subscription-rule-3"');
    expect(html).toContain('data-testid="subscription-rule-4"');
    expect(html).toContain('data-testid="subscription-rule-2-type"');
    expect(html).toContain('data-testid="subscription-rule-2-condition-1"');
    expect(html).not.toContain('data-testid="subscription-rules-invalid"');
    expect(html).not.toContain("全部类型");
  });

  test("empty, malformed and old grouped rules stay fail-closed while top-level filters keep their display", () => {
    const empty = renderToStaticMarkup(
      createElement(SubscriptionFilterSummary, { filter: { rules: [] }, scopeMode: "current" }),
    );
    expect(empty).toContain("事件规则");
    expect(empty).toContain("0 条");
    expect(empty).toContain('data-testid="subscription-rules-invalid"');
    expect(empty).not.toContain("全部类型");

    const malformed = renderToStaticMarkup(
      createElement(SubscriptionFilterSummary, { filter: { rules: "bad" }, scopeMode: "current" }),
    );
    expect(malformed).toContain("事件规则");
    expect(malformed).toContain("格式无效");
    expect(malformed).toContain('data-testid="subscription-rules-invalid"');
    expect(malformed).not.toContain("全部类型");

    const oldGrouped = renderToStaticMarkup(
      createElement(SubscriptionFilterSummary, {
        filter: { rules: [{ types: ["github.issue.opened", "github.pull_request.*"] }] },
        scopeMode: "current",
      }),
    );
    expect(oldGrouped).toContain("事件规则");
    expect(oldGrouped).toContain("格式无效");
    expect(oldGrouped).toContain('data-testid="subscription-rules-invalid"');
    expect(oldGrouped).toContain('data-testid="subscription-rule-1-invalid"');
    expect(oldGrouped).not.toContain("github.issue.opened");
    expect(oldGrouped).not.toContain("全部类型");
    expect(oldGrouped).not.toContain("分组");

    const all = renderToStaticMarkup(createElement(SubscriptionFilterSummary, { filter: {}, scopeMode: "current" }));
    expect(all).toContain("全部类型");
    const old = renderToStaticMarkup(
      createElement(SubscriptionFilterSummary, { filter: { types: ["github.push"] }, scopeMode: "legacy_v2" }),
    );
    expect(old).toContain("github.push");
    expect(old).toContain("legacy_v2");
    expect(old).not.toContain("事件规则");
  });
});

describe("generic source event rules", () => {
  test("new generic subscriptions default to event rules with single-type inputs and rule-scoped conditions", () => {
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
    expect(radioTag(html, "generic-rule-mode", "rules")).toContain('checked=""');
    expect(html).toContain('data-testid="generic-rule-1"');
    expect(html).toContain('id="generic-rule-1-type"');
    expect(html).toContain('data-testid="generic-add-rule"');
    expect(html).toContain("添加规则");
    expect(html).toContain("generic-rule-1-add-condition");
    expect(html).not.toContain("事件类型白名单（逗号分隔，留空匹配全部）");
    expect(html).not.toContain("分组");
    expect(html).not.toContain("组内");
    expect(html).not.toContain("组间");
  });

  test("editing old generic top-level filter stays compatible and can switch to event rules", () => {
    const html = renderToStaticMarkup(
      createElement(SubscriptionForm, {
        mode: "edit",
        consumers: [consumer],
        sources: [genericSource],
        editSource: genericSource,
        subscription: rulesSubscription({
          id: "sub-gen-top",
          source_id: "src-gen",
          filter: {
            types: ["custom.event"],
            exclude_actors: ["bot"],
            conditions: [{ field: "conclusion", operator: "in", values: ["failure"] }],
          },
        }),
        onCancel: () => {},
        onSave: async () => {},
      }),
    );
    expect(radioTag(html, "generic-rule-mode", "single")).toContain('checked=""');
    expect(isDisabled(radioTag(html, "generic-rule-mode", "rules"))).toBe(false);
    expect(html).toContain("事件类型白名单（逗号分隔，留空匹配全部）");
    expect(html).toContain('value="custom.event"');
    expect(html).toContain('id="condition-field-0"');
    expect(html).not.toContain('data-testid="generic-rule-1"');
    expect(html).not.toContain("分组");
  });

  test("editing generic event rules echoes single types and per-rule conditions", () => {
    const html = renderToStaticMarkup(
      createElement(SubscriptionForm, {
        mode: "edit",
        consumers: [consumer],
        sources: [genericSource],
        editSource: genericSource,
        subscription: rulesSubscription({
          id: "sub-gen-rules",
          source_id: "src-gen",
          filter: {
            rules: [
              { type: "custom.event" },
              {
                type: "custom.failed",
                conditions: [{ field: "conclusion", operator: "in", values: ["failure"] }],
              },
            ],
            exclude_actors: ["bot"],
          },
        }),
        onCancel: () => {},
        onSave: async () => {},
      }),
    );
    expect(radioTag(html, "generic-rule-mode", "rules")).toContain('checked=""');
    expect(html).toContain('data-testid="generic-rule-1"');
    expect(html).toContain('data-testid="generic-rule-2"');
    expect(html).toContain('id="generic-rule-1-type"');
    expect(html).toContain('value="custom.event"');
    expect(html).toContain('value="custom.failed"');
    expect(html).toContain('id="generic-rule-2-condition-field-0"');
    expect(html).toContain('aria-label="第 2 条规则 条件 1 字段"');
    expect(html).toContain('value="failure"');
    expect(html).toContain('value="bot"');
    expect(html).not.toContain("事件类型白名单（逗号分隔，留空匹配全部）");
    expect(html).not.toContain("generic-rule-group");
    expect(html).not.toContain("分组");
  });

  test("multiple generic rules with the same type but different conditions stay distinct", () => {
    const html = renderToStaticMarkup(
      createElement(SubscriptionForm, {
        mode: "edit",
        consumers: [consumer],
        sources: [genericSource],
        editSource: genericSource,
        subscription: rulesSubscription({
          id: "sub-gen-dup",
          source_id: "src-gen",
          filter: {
            rules: [
              {
                type: "custom.done",
                conditions: [{ field: "conclusion", operator: "in", values: ["failure"] }],
              },
              {
                type: "custom.done",
                conditions: [{ field: "conclusion", operator: "in", values: ["success"] }],
              },
            ],
            exclude_actors: [],
          },
        }),
        onCancel: () => {},
        onSave: async () => {},
      }),
    );
    expect(html).toContain('id="generic-rule-1-type"');
    expect(html).toContain('id="generic-rule-2-type"');
    expect(html).toContain('id="generic-rule-1-condition-field-0"');
    expect(html).toContain('id="generic-rule-2-condition-field-0"');
    expect(html).toContain('value="failure"');
    expect(html).toContain('value="success"');
    expect(isDisabled(radioTag(html, "generic-rule-mode", "single"))).toBe(true);
    expect(html).toContain('data-testid="generic-rule-collapse-blocked"');
    expect(html).not.toContain("分组");
  });

  test("buildSubscriptionFilterFromForm serializes generic event rules with per-rule conditions and global actors", () => {
    const built = buildSubscriptionFilterFromForm({
      types: ["ignored"],
      excludeActors: [" bot "],
      conditions: [{ field: "ignored", values: [{ kind: "string", raw: "x" }] }],
      rules: [
        { type: " custom.event ", conditions: [{ field: "conclusion", values: [{ kind: "string", raw: "failure" }] }] },
        { type: "custom.event", conditions: [{ field: "conclusion", values: [{ kind: "string", raw: "success" }] }] },
        { type: "custom.other", conditions: [] },
      ],
    });
    expect(built).toEqual({
      ok: true,
      filter: {
        rules: [
          { type: "custom.event", conditions: [{ field: "conclusion", operator: "in", values: ["failure"] }] },
          { type: "custom.event", conditions: [{ field: "conclusion", operator: "in", values: ["success"] }] },
          { type: "custom.other" },
        ],
        exclude_actors: ["bot"],
      },
    });
    if (built.ok) {
      expect(built.filter).not.toHaveProperty("types");
      expect(built.filter).not.toHaveProperty("conditions");
    }
    expect(
      buildSubscriptionFilterFromForm({ types: [], excludeActors: [], rules: [{ type: "  ", conditions: [] }] }).ok,
    ).toBe(false);
    expect(buildSubscriptionFilterFromForm({ types: [], excludeActors: [], rules: [] }).ok).toBe(false);
    // Old top-level builder still emits the unified filter shape when rules are omitted.
    expect(
      buildSubscriptionFilterFromForm({
        types: [" custom.event ", ""],
        excludeActors: [" bot "],
        conditions: [{ field: "conclusion", values: [{ kind: "string", raw: "failure" }] }],
      }),
    ).toEqual({
      ok: true,
      filter: {
        types: ["custom.event"],
        exclude_actors: ["bot"],
        conditions: [{ field: "conclusion", operator: "in", values: ["failure"] }],
      },
    });
  });
});

describe("preview and condition notes for multiple event rules", () => {
  test("condition editor distinguishes rule-scoped conditions from unified subscription conditions", () => {
    const rulesHtml = renderToStaticMarkup(
      createElement(SubscriptionForm, {
        mode: "edit",
        consumers: [consumer],
        sources: [githubSource],
        editSource: githubSource,
        subscription: rulesSubscription({
          filter: {
            rules: [
              {
                type: "github.workflow_run.completed",
                conditions: [{ field: "conclusion", operator: "in", values: ["failure"] }],
              },
            ],
          },
        }),
        onCancel: () => {},
        onSave: async () => {},
      }),
    );
    expect(rulesHtml).toContain("只影响本条规则");
    expect(rulesHtml).toContain("当前该规则已包含 conclusion 条件");
    expect(rulesHtml).not.toContain("混合订阅中的 PR");

    const unifiedHtml = renderToStaticMarkup(
      createElement(SubscriptionForm, {
        mode: "edit",
        consumers: [consumer],
        sources: [githubSource],
        editSource: githubSource,
        subscription: rulesSubscription({
          filter: {
            types: ["github.workflow_run.completed"],
            conditions: [{ field: "conclusion", operator: "in", values: ["failure"] }],
          },
        }),
        onCancel: () => {},
        onSave: async () => {},
      }),
    );
    expect(unifiedHtml).toContain("混合订阅中的 PR");
    expect(unifiedHtml).not.toContain("只影响本条规则");
  });

  test("preview panel explains type, condition and actor exclusions for multiple event rules", () => {
    const html = renderToStaticMarkup(
      createElement(SubscriptionPreviewPanel, {
        result: {
          sample_size: 3,
          matched_count: 0,
          items: [
            { event_id: "evt-type", type: "github.push", matched: false, reasons: ["type"] },
            {
              event_id: "evt-cond",
              type: "github.workflow_run.completed",
              matched: false,
              reasons: ["condition"],
            },
            { event_id: "evt-actor", type: "github.workflow_run.completed", matched: false, reasons: ["actor"] },
          ],
        },
      }),
    );
    expect(html).toContain("事件类型未匹配任何规则");
    expect(html).toContain("事件摘要字段不满足条件");
    expect(html).toContain("作者在排除列表中");
    expect(html).toContain("多条规则");
    expect(html).not.toContain("分组");
  });
});

describe("Option A accordion rule cards and helpers", () => {
  test("duplicateRule clones type and conditions after the source rule and enforces MAX_RULES", () => {
    const initial = [
      { type: "github.issue.opened", conditions: [] },
      {
        type: "github.workflow_run.completed",
        conditions: [{ field: "conclusion", values: [{ kind: "string" as const, raw: "failure" }] }],
      },
    ];
    const duplicated = duplicateRule(initial, 1);
    expect(duplicated).toHaveLength(3);
    expect(duplicated[2]).toEqual(initial[1]);
    // Deep clone: mutating the duplicate's condition values must not affect the source rule.
    duplicated[2]!.conditions[0]!.values[0]!.raw = "timed_out";
    expect(initial[1]!.conditions[0]!.values[0]!.raw).toBe("failure");

    const full = Array.from({ length: MAX_RULES }, (_, idx) => ({
      type: `github.issue.action_${idx}`,
      conditions: [],
    }));
    expect(duplicateRule(full, 0)).toHaveLength(MAX_RULES);
  });

  test("describeGitHubRuleScope and isWorkflowLikeGitHubType classify catalog, custom and empty tokens", () => {
    expect(describeGitHubRuleScope("github.issue.*")).toEqual({
      categoryEvent: "issue",
      label: "Issue",
      actionLabel: "全部动作",
    });
    expect(describeGitHubRuleScope("github.workflow_run.completed")).toEqual({
      categoryEvent: "workflow_run",
      label: "Workflow Run",
      actionLabel: "completed",
    });
    expect(describeGitHubRuleScope("github.push")).toEqual({
      categoryEvent: "push",
      label: "Push（无 action）",
      actionLabel: "单事件",
    });
    expect(describeGitHubRuleScope("github.custom.foo")).toEqual({
      categoryEvent: null,
      label: "自定义",
      actionLabel: "精确/通配",
    });
    expect(describeGitHubRuleScope("")).toEqual({
      categoryEvent: null,
      label: "未选择",
      actionLabel: "—",
    });
    expect(isWorkflowLikeGitHubType("github.workflow_run.completed")).toBe(true);
    expect(isWorkflowLikeGitHubType("github.check_run.*")).toBe(true);
    expect(isWorkflowLikeGitHubType("github.pull_request.*")).toBe(false);
    expect(isWorkflowLikeGitHubType("github.issue.opened")).toBe(false);
  });

  test("accordion rules show consistent #N numbering, OR dividers, duplicate actions and one expanded rule body", () => {
    const html = renderToStaticMarkup(
      createElement(SubscriptionForm, {
        mode: "edit",
        consumers: [consumer],
        sources: [githubSource],
        editSource: githubSource,
        subscription: rulesSubscription(),
        onCancel: () => {},
        onSave: async () => {},
        onPreview: async () => emptyPreview,
      }),
    );
    expect(html).toContain("#1");
    expect(html).toContain("#2");
    expect(html).toContain("#3");
    expect(html).toContain("#4");
    expect(html).toContain('data-testid="rule-or-divider-1"');
    expect(html).toContain('data-testid="duplicate-rule-1"');
    // Collapsed conditional rule surfaces its condition summary right in the header.
    expect(html).toContain("conclusion in failure, startup_failure, timed_out");
    expect(html).toContain("全局生效");
    // Only the last rule (#4) starts expanded while #1-#3 collapse their bodies with hidden.
    const expandedMatches = html.match(/aria-expanded="true"/g) ?? [];
    expect(expandedMatches.length).toBe(1);
    expect(html).toContain('data-testid="rule-1-body" hidden=""');
    expect(html).toContain('data-testid="rule-4-body"');
    expect(html).not.toContain('data-testid="rule-4-body" hidden=""');
  });

  test("single-selection rule picker uses flat category pills and collapses verbose warnings inside disclosure", () => {
    const html = renderToStaticMarkup(
      createElement(GitHubFilterEditor, {
        draft: {
          mode: "rules",
          rules: [
            {
              type: "github.pull_request.opened",
              conditions: [{ field: "conclusion", values: [{ kind: "string", raw: "failure" }] }],
            },
          ],
        },
        onChange: () => {},
        scopeMode: "current",
        upgradeConfirmed: false,
        onUpgradeChange: () => {},
      }),
    );
    expect(html).not.toContain("max-h-[216px]");
    expect(html).toContain('data-testid="rule-1-toggle-custom-type"');
    expect(html).toContain("<details");
    // Non-workflow rule with conclusion condition surfaces a direct contextual warning.
    expect(html).toContain('data-testid="rule-1-conclusion-warning"');
    expect(html).toContain("conclusion");
  });
});
