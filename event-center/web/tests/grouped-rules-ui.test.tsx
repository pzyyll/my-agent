import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { GitHubFilterEditor } from "../src/components/subscriptions/github-filter-editor.tsx";
import { SubscriptionFilterSummary } from "../src/components/subscriptions/subscription-filter-summary.tsx";
import { SubscriptionForm, buildSubscriptionFilterFromForm } from "../src/components/subscriptions/subscription-form.tsx";
import type { ConditionDraft, GitHubFilterDraft } from "../src/lib/github-event-selection.ts";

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
  { types: ["github.issue.opened", "github.pull_request.*"] },
  {
    types: ["github.workflow_run.completed"],
    conditions: [{ field: "conclusion", operator: "in" as const, values: failures }],
  },
  { types: ["github.pull_request.opened"] },
];

function inputTag(html: string, predicate: (tag: string) => boolean): string | undefined {
  return (html.match(/<input\b[^>]*>/g) ?? []).find(predicate);
}

function hasInput(html: string, value: string, opts: { name?: string; checked?: boolean } = {}): boolean {
  return inputTag(html, (tag) => {
    if (!tag.includes(`value="${value}"`)) return false;
    if (opts.name !== undefined && !tag.includes(`name="${opts.name}"`)) return false;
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

function groupedSubscription(overrides: Record<string, unknown> = {}) {
  return {
    id: "sub-grouped",
    consumer_id: "con-1",
    source_id: "src-gh",
    enabled: true,
    scope_mode: "current" as const,
    filter: { rules: storedRules, exclude_actors: ["blocked"] },
    created_at: "2026-12-29T00:00:00Z",
    updated_at: "2026-12-29T00:00:00Z",
    ...overrides,
  };
}

describe("grouped GitHub filter editor", () => {
  test("grouped edit form echoes every group, reuses per-group conditions and never calls it all events", () => {
    const html = renderToStaticMarkup(
      createElement(SubscriptionForm, {
        mode: "edit",
        consumers: [consumer],
        sources: [githubSource],
        editSource: githubSource,
        subscription: groupedSubscription(),
        onCancel: () => {},
        onSave: async () => {},
        onPreview: async () => emptyPreview,
      }),
    );
    expect(html).toContain("已选 3 组分组规则");
    expect(html).toContain("将保存 3 组分组规则");
    expect(html).toContain("3/16 组");
    expect(html).not.toContain("全部事件模式");
    expect(html).not.toContain("已选 0 条规则");
    expect(html).not.toContain("将保存：全部事件");
    expect(html).toContain('data-testid="rule-group-1"');
    expect(html).toContain('data-testid="rule-group-2"');
    expect(html).toContain('data-testid="rule-group-3"');
    expect(hasInput(html, "github.issue.opened", { name: "group-1-types", checked: true })).toBe(true);
    expect(hasInput(html, "github.pull_request.*", { name: "group-1-types", checked: true })).toBe(true);
    expect(hasInput(html, "github.workflow_run.completed", { name: "group-2-types", checked: true })).toBe(true);
    expect(hasInput(html, "github.pull_request.opened", { name: "group-3-types", checked: true })).toBe(true);
    expect(html).toContain('id="group-2-condition-field-0"');
    expect(html).toContain('aria-label="第 2 组 条件 1 字段"');
    expect(html).toContain('aria-label="第 2 组 条件 1 值 1"');
    expect(html).toContain('value="startup_failure"');
    expect(html).toContain('value="timed_out"');
    expect(html).not.toContain('id="group-1-condition-field-0"');
    expect(html).not.toContain('id="group-3-condition-field-0"');
    expect(html).toContain('value="blocked"');
    expect(html).toContain('data-testid="add-rule-group"');
    expect(html).toContain("预览匹配");
    expect(html).toContain("保存修改");
    const single = radioTag(html, "github-rule-mode", "single");
    const grouped = radioTag(html, "github-rule-mode", "grouped");
    expect(grouped).toContain('checked=""');
    expect(isDisabled(single)).toBe(true);
    expect(html).toContain('data-testid="rule-collapse-blocked"');
    expect(html).toContain("组内条件");
    expect(html).toContain("放宽");
  });

  test("old single rule stays single mode and can switch to grouped without losing types or conditions", () => {
    const html = renderToStaticMarkup(
      createElement(SubscriptionForm, {
        mode: "edit",
        consumers: [consumer],
        sources: [githubSource],
        editSource: githubSource,
        subscription: groupedSubscription({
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
    expect(html).not.toContain('data-testid="rule-group-1"');
    expect(html).toContain('id="condition-field-0"');
    expect(html).toContain("条件 1 字段");
    expect(radioTag(html, "github-rule-mode", "single")).toContain('checked=""');
    expect(isDisabled(radioTag(html, "github-rule-mode", "grouped"))).toBe(false);
  });

  test("grouped editor shows OR/AND semantics, disables last-group removal and uses prefixed condition controls", () => {
    const draft: GitHubFilterDraft = {
      mode: "rules",
      types: [],
      rules: [
        {
          types: ["github.workflow_run.completed"],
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
    expect(html).toContain("组间任一命中");
    expect(html).toContain("组内条件必须全部满足");
    expect(html).toContain("排除作者对所有组生效");
    expect(html).toContain("已选 1 组分组规则");
    expect(isDisabled(buttonTag(html, 'data-testid="remove-rule-group-1"'))).toBe(true);
    expect(html).toContain('id="group-1-condition-field-0"');
    expect(html).toContain('aria-label="第 1 组 条件 1 字段"');
    expect(html).toContain('aria-label="第 1 组 条件 1 值 1 类型"');
    expect(html).toContain('data-testid="group-1-add-condition"');
    expect(html).toContain('data-testid="group-1-failure-shortcut"');
    expect(html).toContain("第 1 组事件条件（可选）");
    expect(html).toContain("组内条件替代旧版全局条件");
    expect(html).not.toContain("选择事件类型");
    expect(html).not.toContain("全部事件（当前作用域内全部");
  });

  test("all-events mode cannot enter grouped mode while unconditional multi-group can collapse safely", () => {
    const allDraft: GitHubFilterDraft = { mode: "all", types: [] };
    const allHtml = renderToStaticMarkup(
      createElement(GitHubFilterEditor, {
        draft: allDraft,
        onChange: () => {},
        scopeMode: "current",
        upgradeConfirmed: false,
        onUpgradeChange: () => {},
      }),
    );
    expect(isDisabled(radioTag(allHtml, "github-rule-mode", "grouped"))).toBe(true);
    expect(allHtml).toContain("全部事件不能直接切换为分组规则");

    const mergeable: GitHubFilterDraft = {
      mode: "rules",
      types: [],
      rules: [
        { types: ["github.issue.opened"], conditions: [] },
        { types: ["github.pull_request.*"], conditions: [] },
      ],
    };
    const mergeHtml = renderToStaticMarkup(
      createElement(GitHubFilterEditor, {
        draft: mergeable,
        onChange: () => {},
        scopeMode: "current",
        upgradeConfirmed: false,
        onUpgradeChange: () => {},
      }),
    );
    expect(isDisabled(radioTag(mergeHtml, "github-rule-mode", "single"))).toBe(false);
    expect(mergeHtml).not.toContain('data-testid="rule-collapse-blocked"');
  });

  test("legacy scope keeps its exact-only warning and explicit upgrade for grouped rules", () => {
    const html = renderToStaticMarkup(
      createElement(GitHubFilterEditor, {
        draft: {
          mode: "rules",
          types: [],
          rules: [{ types: ["github.issue.opened", "github.pull_request.*"], conditions: [] }],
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
    expect(hasInput(html, "github.issue.opened", { name: "group-1-types", checked: true })).toBe(true);
    expect(html).toContain("已存通配符（旧作用域下不生效）");
    expect(html).toContain("github.pull_request.*");
  });
});

describe("grouped filter list display", () => {
  test("renders each group and its conditions instead of all types", () => {
    const html = renderToStaticMarkup(
      createElement(SubscriptionFilterSummary, {
        filter: { rules: storedRules, exclude_actors: ["blocked"] },
        scopeMode: "current",
      }),
    );
    expect(html).toContain("分组规则");
    expect(html).toContain("3 组");
    expect(html).toContain("第 1 组");
    expect(html).toContain("第 2 组");
    expect(html).toContain("第 3 组");
    expect(html).toContain("github.issue.opened");
    expect(html).toContain("github.pull_request.*");
    expect(html).toContain("github.workflow_run.completed");
    expect(html).toContain("github.pull_request.opened");
    expect(html).toContain("conclusion in failure, startup_failure, timed_out");
    expect(html).toContain('data-testid="subscription-rule-groups"');
    expect(html).toContain('data-testid="subscription-rule-group-1"');
    expect(html).toContain('data-testid="subscription-rule-group-2"');
    expect(html).toContain('data-testid="subscription-rule-group-3"');
    expect(html).toContain('data-testid="subscription-rule-group-2-condition-1"');
    expect(html).not.toContain("全部类型");
  });

  test("an empty or malformed grouped filter is never shown as all types while old rules keep their display", () => {
    const empty = renderToStaticMarkup(
      createElement(SubscriptionFilterSummary, { filter: { rules: [] }, scopeMode: "current" }),
    );
    expect(empty).toContain("分组规则");
    expect(empty).toContain("0 组");
    expect(empty).not.toContain("全部类型");
    const malformed = renderToStaticMarkup(
      createElement(SubscriptionFilterSummary, { filter: { rules: "bad" }, scopeMode: "current" }),
    );
    expect(malformed).toContain("分组规则");
    expect(malformed).not.toContain("全部类型");
    const all = renderToStaticMarkup(createElement(SubscriptionFilterSummary, { filter: {}, scopeMode: "current" }));
    expect(all).toContain("全部类型");
    const old = renderToStaticMarkup(
      createElement(SubscriptionFilterSummary, { filter: { types: ["github.push"] }, scopeMode: "legacy_v2" }),
    );
    expect(old).toContain("github.push");
    expect(old).toContain("legacy_v2");
    expect(old).not.toContain("分组规则");
  });
});

describe("generic source grouped rules preservation", () => {
  test("editing a generic subscription with stored rules renders grouped editor instead of plain empty all-types input", () => {
    const html = renderToStaticMarkup(
      createElement(SubscriptionForm, {
        mode: "edit",
        consumers: [consumer],
        sources: [genericSource],
        editSource: genericSource,
        subscription: groupedSubscription({
          id: "sub-gen-rules",
          source_id: "src-gen",
          filter: {
            rules: [
              { types: ["custom.event"] },
              {
                types: ["custom.failed"],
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
    expect(html).toContain('data-testid="generic-rule-group-1"');
    expect(html).toContain('data-testid="generic-rule-group-2"');
    expect(html).toContain('id="generic-group-1-types"');
    expect(html).toContain('value="custom.event"');
    expect(html).toContain('id="generic-group-2-condition-field-0"');
    expect(html).toContain('value="failure"');
    expect(html).toContain('value="bot"');
    expect(html).not.toContain("事件类型白名单（逗号分隔，留空匹配全部）");
    expect(radioTag(html, "generic-rule-mode", "grouped")).toContain('checked=""');
  });
});

describe("condition editor prefix reuse", () => {
  test("grouped condition editor keeps failure shortcut, OR note and removal controls reusable", () => {
    const conditions: ConditionDraft[] = [
      { field: "conclusion", values: [{ kind: "string", raw: "failure" }] },
      { field: "retries", values: [{ kind: "number", raw: "2" }] },
    ];
    const html = renderToStaticMarkup(
      createElement(SubscriptionForm, {
        mode: "edit",
        consumers: [consumer],
        sources: [githubSource],
        editSource: githubSource,
        subscription: groupedSubscription({
          filter: {
            rules: [
              { types: ["github.workflow_run.completed"], conditions: [{ field: "conclusion", operator: "in", values: ["failure"] }] },
            ],
          },
        }),
        onCancel: () => {},
        onSave: async () => {},
      }),
    );
    expect(html).toContain('id="group-1-condition-field-0"');
    expect(html).toContain('aria-label="删除第 1 组 条件 1"');
    expect(html).toContain('aria-label="移除第 1 组 条件 1 的第 1 个值"');
    expect(html).toContain('data-testid="group-1-add-condition"');
    expect(html).toContain('data-testid="group-1-add-condition-value-0"');
    expect(html).toContain("保留已选结果");
    void conditions;
  });
});

describe("generic grouped filter builder", () => {
  test("serializes generic rule groups with per-group conditions and global actors without top-level leakage", () => {
    const built = buildSubscriptionFilterFromForm({
      types: ["ignored"],
      excludeActors: [" bot "],
      conditions: [{ field: "ignored", values: [{ kind: "string", raw: "x" }] }],
      rules: [
        { types: [" custom.event "], conditions: [{ field: "conclusion", values: [{ kind: "string", raw: "failure" }] }] },
        { types: ["custom.other"], conditions: [] },
      ],
    });
    expect(built).toEqual({
      ok: true,
      filter: {
        rules: [
          { types: ["custom.event"], conditions: [{ field: "conclusion", operator: "in", values: ["failure"] }] },
          { types: ["custom.other"] },
        ],
        exclude_actors: ["bot"],
      },
    });
    if (built.ok) {
      expect(built.filter).not.toHaveProperty("types");
      expect(built.filter).not.toHaveProperty("conditions");
    }
    expect(
      buildSubscriptionFilterFromForm({ types: [], excludeActors: [], rules: [{ types: ["  "], conditions: [] }] }).ok,
    ).toBe(false);
    expect(buildSubscriptionFilterFromForm({ types: [], excludeActors: [], rules: [] }).ok).toBe(false);
  });
});
