import { describe, expect, test } from "bun:test";
import {
  MAX_CONDITIONS,
  MAX_RULES,
  addRule,
  buildGitHubFilter,
  buildGitHubPatchBody,
  buildGitHubPreviewRequest,
  collapseRulesToSingleDraft,
  convertDraftToRules,
  defaultGitHubDraft,
  describePreviewReason,
  draftFromGitHubFilter,
  formatConditionSummary,
  newRuleDraft,
  parseSingleRuleType,
  removeRule,
  serializeGenericRules,
  serializeGitHubDraft,
  serializeGitHubRules,
  updateRuleConditions,
  updateRuleType,
  type ConditionDraft,
  type GitHubRuleDraft,
} from "../src/lib/github-event-selection.ts";
import { buildReplayPreviewRequest } from "../src/lib/github-history.ts";

const failures = ["failure", "startup_failure", "timed_out"];
const storedRules = [
  { type: "github.issue.opened" },
  { type: "github.pull_request.*" },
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

function failureConditions(): ConditionDraft[] {
  return [{ field: "conclusion", values: failures.map((raw) => ({ kind: "string" as const, raw })) }];
}

function storedRuleDrafts(): GitHubRuleDraft[] {
  return [
    { type: "github.issue.opened", conditions: [] },
    { type: "github.pull_request.*", conditions: [] },
    { type: "github.workflow_run.completed", conditions: failureConditions() },
    {
      type: "github.workflow_run.completed",
      conditions: [{ field: "conclusion", values: [{ kind: "string", raw: "success" }] }],
    },
    { type: "github.pull_request.opened", conditions: [] },
  ];
}

describe("single-type event rules draft and serialization", () => {
  test("default new subscriptions use rules with one event type per rule", () => {
    expect(defaultGitHubDraft()).toEqual({
      mode: "rules",
      rules: [
        { type: "github.issue.opened", conditions: [] },
        { type: "github.pull_request.*", conditions: [] },
      ],
    });
    expect(serializeGitHubDraft(defaultGitHubDraft())).toEqual({
      ok: true,
      rules: [{ type: "github.issue.opened" }, { type: "github.pull_request.*" }],
    });
    expect(buildGitHubFilter(defaultGitHubDraft(), ["dependabot[bot]"])).toEqual({
      ok: true,
      filter: {
        rules: [{ type: "github.issue.opened" }, { type: "github.pull_request.*" }],
        exclude_actors: ["dependabot[bot]"],
      },
    });
  });

  test("hydrates stored single-type rules including duplicate types, and keeps malformed rules fail-closed", () => {
    const stored = { rules: storedRules, exclude_actors: ["blocked"] };
    const draft = draftFromGitHubFilter(stored, "current");
    expect(draft).toEqual({ mode: "rules", rules: storedRuleDrafts() });
    expect(draftFromGitHubFilter({ rules: [] }, "current")).toEqual({ mode: "rules", rules: [] });
    expect(draftFromGitHubFilter({ rules: "bad" }, "current")).toEqual({ mode: "rules", rules: [] });

    // Old grouped {types: [...]} entries stay invalid and never turn into a valid or all-events draft.
    const oldGrouped = draftFromGitHubFilter(
      {
        rules: [
          {
            types: ["github.workflow_run.completed"],
            conditions: [{ field: "conclusion", operator: "in", values: ["failure"] }],
          },
        ],
      },
      "current",
    );
    expect(oldGrouped).toEqual({
      mode: "rules",
      rules: [
        {
          type: "",
          conditions: [{ field: "conclusion", values: [{ kind: "string", raw: "failure" }] }],
        },
      ],
    });
    if (oldGrouped.mode === "rules") {
      expect(serializeGitHubRules(oldGrouped.rules).ok).toBe(false);
    }

    // Old top-level filters remain readable in top-level mode.
    expect(
      draftFromGitHubFilter(
        { types: ["github.workflow_run.completed"], conditions: [{ field: "conclusion", operator: "in", values: ["failure"] }] },
        "current",
      ),
    ).toEqual({ mode: "selected", types: ["github.workflow_run.completed"] });
    expect(draftFromGitHubFilter({}, "current")).toEqual({ mode: "all", types: [] });
  });

  test("round-trips stored event rules exactly without top-level types or conditions", () => {
    const draft = draftFromGitHubFilter({ rules: storedRules, exclude_actors: ["blocked"] }, "current");
    const ignored = [{ field: "ignored", values: [{ kind: "string" as const, raw: "x" }] }];
    expect(buildGitHubFilter(draft, [" blocked "], ignored)).toEqual({
      ok: true,
      filter: { rules: storedRules, exclude_actors: ["blocked"] },
    });
    expect(serializeGitHubDraft(draft)).toEqual({ ok: true, rules: storedRules });
    expect(
      buildGitHubPatchBody({ draft, excludeActors: ["blocked"], scopeMode: "current", upgradeConfirmed: true }),
    ).toEqual({ ok: true, body: { filter: { rules: storedRules, exclude_actors: ["blocked"] } } });
    expect(
      buildGitHubPreviewRequest({
        sourceId: " src-1 ",
        draft,
        excludeActors: ["blocked"],
        scopeMode: "current",
        subscriptionId: "sub-1",
      }),
    ).toEqual({
      ok: true,
      body: {
        source_id: "src-1",
        filter: { rules: storedRules, exclude_actors: ["blocked"] },
        subscription_id: "sub-1",
      },
    });
  });

  test("keeps legacy scopes for event rules with explicit upgrade confirmation only", () => {
    const draft = draftFromGitHubFilter({ rules: storedRules }, "legacy_v2");
    const keep = buildGitHubPatchBody({
      draft,
      excludeActors: [],
      scopeMode: "legacy_v2",
      upgradeConfirmed: false,
    });
    expect(keep).toEqual({ ok: true, body: { filter: { rules: storedRules } } });
    if (keep.ok) expect("upgrade_scope" in keep.body).toBe(false);
    const upgrade = buildGitHubPatchBody({
      draft,
      excludeActors: [],
      scopeMode: "legacy_v2",
      upgradeConfirmed: true,
    });
    expect(upgrade).toEqual({ ok: true, body: { filter: { rules: storedRules }, upgrade_scope: true } });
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
      body: { source_id: "src-1", filter: { rules: storedRules }, subscription_id: "sub-1", upgrade_scope: true },
    });
  });

  test("rejects empty, oversized, empty-type, malformed and invalid-condition rules without widening", () => {
    const empty = serializeGitHubRules([]);
    expect(empty.ok).toBe(false);
    if (!empty.ok) {
      expect(empty.error).toContain("至少需要 1 条");
      expect(empty.error).not.toContain("组");
    }
    const tooMany = serializeGitHubRules(Array.from({ length: MAX_RULES + 1 }, () => ({ type: "github.push", conditions: [] })));
    expect(tooMany.ok).toBe(false);
    if (!tooMany.ok) expect(tooMany.error).toContain(String(MAX_RULES));
    expect(
      serializeGitHubRules(Array.from({ length: MAX_RULES }, () => ({ type: "github.push", conditions: [] }))).ok,
    ).toBe(true);

    const emptyType = serializeGitHubRules([{ type: "", conditions: [] }]);
    expect(emptyType.ok).toBe(false);
    if (!emptyType.ok) expect(emptyType.error).toContain("第 1 条规则");
    expect(serializeGitHubRules([{ type: "   ", conditions: [] }]).ok).toBe(false);
    expect(serializeGitHubRules([{ type: "github.*.foo", conditions: [] }]).ok).toBe(false);
    expect(serializeGitHubRules([{ type: "github.pull_request.*.extra", conditions: [] }]).ok).toBe(false);
    expect(serializeGitHubRules([{ type: "github.*", conditions: [] }]).ok).toBe(false);

    // Unknown actions, terminal wildcards and * stay valid.
    expect(
      serializeGitHubRules([
        { type: "github.pull_request.future_action", conditions: [] },
        { type: "github.custom.*", conditions: [] },
        { type: "*", conditions: [] },
      ]),
    ).toEqual({
      ok: true,
      rules: [
        { type: "github.pull_request.future_action" },
        { type: "github.custom.*" },
        { type: "*" },
      ],
    });

    const badCondition = serializeGitHubRules([
      { type: "github.push", conditions: [] },
      {
        type: "github.workflow_run.completed",
        conditions: [{ field: "a.b", values: [{ kind: "string", raw: "x" }] }],
      },
    ]);
    expect(badCondition.ok).toBe(false);
    if (!badCondition.ok) expect(badCondition.error).toContain("第 2 条规则");

    const fullConditions = Array.from({ length: MAX_CONDITIONS }, (_, i) => ({
      field: "f" + i,
      values: [{ kind: "string" as const, raw: "x" }],
    }));
    expect(serializeGitHubRules([{ type: "github.push", conditions: fullConditions }]).ok).toBe(true);
    expect(
      serializeGitHubRules([
        { type: "github.push", conditions: [...fullConditions, { field: "over", values: [{ kind: "string", raw: "x" }] }] },
      ]).ok,
    ).toBe(false);

    // A runtime object in the old grouped shape never serializes as a valid rule.
    expect(serializeGitHubRules([{ types: ["github.push"] } as unknown as GitHubRuleDraft]).ok).toBe(false);

    const invalidDraft = { mode: "rules" as const, rules: [{ type: "", conditions: [] }] };
    expect(buildGitHubFilter(invalidDraft, []).ok).toBe(false);
    expect(buildGitHubPatchBody({ draft: invalidDraft, excludeActors: [], scopeMode: "current", upgradeConfirmed: false }).ok).toBe(false);
    expect(buildGitHubPreviewRequest({ sourceId: "src-1", draft: invalidDraft, excludeActors: [], scopeMode: "current" }).ok).toBe(false);
  });

  test("generic event rules also accept single type per rule with optional conditions", () => {
    const rules: GitHubRuleDraft[] = [
      { type: " custom.event ", conditions: [] },
      { type: "custom.failed", conditions: failureConditions() },
    ];
    expect(serializeGenericRules(rules)).toEqual({
      ok: true,
      rules: [
        { type: "custom.event" },
        {
          type: "custom.failed",
          conditions: [{ field: "conclusion", operator: "in", values: failures }],
        },
      ],
    });
    expect(serializeGenericRules([]).ok).toBe(false);
    expect(serializeGenericRules(Array.from({ length: MAX_RULES + 1 }, () => ({ type: "x", conditions: [] }))).ok).toBe(false);
    expect(
      serializeGenericRules(Array.from({ length: MAX_RULES }, () => ({ type: "custom.event", conditions: [] }))).ok,
    ).toBe(true);
    const emptyType = serializeGenericRules([{ type: "  ", conditions: [] }]);
    expect(emptyType.ok).toBe(false);
    if (!emptyType.ok) expect(emptyType.error).toContain("第 1 条规则");
    expect(
      serializeGenericRules([{ type: "custom.bad", conditions: [{ field: "a.b", values: [{ kind: "string", raw: "x" }] }] }]).ok,
    ).toBe(false);
  });
});

describe("single-type event rules editing helpers", () => {
  test("adds, edits and removes rules while replacing only the edited rule type", () => {
    let rules: GitHubRuleDraft[] = [];
    expect(newRuleDraft()).toEqual({ type: "", conditions: [] });
    rules = addRule(rules);
    expect(rules).toEqual([{ type: "", conditions: [] }]);
    rules = updateRuleType(rules, 0, "github.issue.opened");
    expect(rules).toEqual([{ type: "github.issue.opened", conditions: [] }]);
    // Selecting another event type replaces the single type instead of appending a second one.
    rules = updateRuleType(rules, 0, "github.pull_request.*");
    expect(rules).toEqual([{ type: "github.pull_request.*", conditions: [] }]);
    rules = updateRuleConditions(rules, 0, failureConditions());
    rules = addRule(rules);
    rules = updateRuleType(rules, 1, "github.push");
    expect(rules).toHaveLength(2);
    expect(rules[0]).toEqual({ type: "github.pull_request.*", conditions: failureConditions() });
    expect(rules[1]).toEqual({ type: "github.push", conditions: [] });
    rules = updateRuleType(rules, 1, "github.issue.closed");
    expect(rules[1]?.type).toBe("github.issue.closed");
    expect(rules[0]?.conditions).toEqual(failureConditions());
    rules = removeRule(rules, 0);
    expect(rules).toEqual([{ type: "github.issue.closed", conditions: [] }]);
  });

  test("custom single event type accepts one valid token and rejects multiple or malformed tokens", () => {
    expect(parseSingleRuleType(" github.pull_request.auto_merge_enabled ")).toEqual({
      ok: true,
      type: "github.pull_request.auto_merge_enabled",
    });
    expect(parseSingleRuleType("github.future_event.*")).toEqual({ ok: true, type: "github.future_event.*" });
    expect(parseSingleRuleType("*")).toEqual({ ok: true, type: "*" });
    const multiple = parseSingleRuleType("github.issue.opened, github.pull_request.*");
    expect(multiple.ok).toBe(false);
    if (!multiple.ok) expect(multiple.error).toContain("只能选择一个事件类型");
    expect(parseSingleRuleType("  ").ok).toBe(false);
    const invalid = parseSingleRuleType("github.pull_request.*.extra");
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) expect(invalid.error).toContain("通配符格式不合法");
  });
});

describe("lossless rule mode switching and widening guards", () => {
  test("old unified types with conditions convert into one rule per type without dropping conditions", () => {
    const conditions: ConditionDraft[] = [{ field: "conclusion", values: [{ kind: "string", raw: "failure" }] }];
    const draft = { mode: "selected" as const, types: ["github.issue.opened", "github.pull_request.*"] };
    const converted = convertDraftToRules(draft, conditions);
    expect(converted.ok).toBe(true);
    if (!converted.ok) return;
    expect(converted.draft).toEqual({
      mode: "rules",
      rules: [
        {
          type: "github.issue.opened",
          conditions: [{ field: "conclusion", values: [{ kind: "string", raw: "failure" }] }],
        },
        {
          type: "github.pull_request.*",
          conditions: [{ field: "conclusion", values: [{ kind: "string", raw: "failure" }] }],
        },
      ],
    });
    if (converted.draft.mode !== "rules") return;
    expect(converted.draft.rules[0]?.conditions).not.toBe(converted.draft.rules[1]?.conditions);
    expect(buildGitHubFilter(converted.draft, ["bot"], conditions)).toEqual({
      ok: true,
      filter: {
        rules: [
          {
            type: "github.issue.opened",
            conditions: [{ field: "conclusion", operator: "in", values: ["failure"] }],
          },
          {
            type: "github.pull_request.*",
            conditions: [{ field: "conclusion", operator: "in", values: ["failure"] }],
          },
        ],
        exclude_actors: ["bot"],
      },
    });
  });

  test("old single type with conditions converts losslessly into one rule", () => {
    const conditions: ConditionDraft[] = failureConditions();
    const converted = convertDraftToRules({ mode: "selected", types: ["github.workflow_run.completed"] }, conditions);
    expect(converted.ok).toBe(true);
    if (!converted.ok || converted.draft.mode !== "rules") return;
    expect(converted.draft.rules).toEqual([
      { type: "github.workflow_run.completed", conditions: failureConditions() },
    ]);
  });

  test("all-events and empty unified modes cannot be converted into event rules", () => {
    const allEmpty = { mode: "all" as const, types: [] };
    const allStar = { mode: "all" as const, types: ["*"] };
    for (const draft of [allEmpty, allStar]) {
      const result = convertDraftToRules(draft, []);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toContain("全部事件");
        expect(result.error).toContain("事件规则");
        expect(result.error).not.toContain("分组");
      }
    }
    const emptySelected = convertDraftToRules({ mode: "selected", types: [] }, []);
    expect(emptySelected.ok).toBe(false);
    if (!emptySelected.ok) expect(emptySelected.error).toContain("空选择");
  });

  test("event rules collapse back to unified mode only when conditions and types stay equivalent", () => {
    const single: GitHubRuleDraft[] = [
      { type: "github.workflow_run.completed", conditions: failureConditions() },
    ];
    const collapsed = collapseRulesToSingleDraft(single);
    expect(collapsed.ok).toBe(true);
    if (!collapsed.ok) return;
    expect(collapsed.draft).toEqual({ mode: "selected", types: ["github.workflow_run.completed"] });
    expect(collapsed.conditions).toEqual(failureConditions());

    const unconditional: GitHubRuleDraft[] = [
      { type: "github.issue.opened", conditions: [] },
      { type: "github.pull_request.*", conditions: [] },
      { type: "github.pull_request.*", conditions: [] },
    ];
    const merged = collapseRulesToSingleDraft(unconditional);
    expect(merged.ok).toBe(true);
    if (!merged.ok) return;
    expect(merged.draft).toEqual({
      mode: "selected",
      types: ["github.issue.opened", "github.pull_request.*"],
    });
    expect(merged.conditions).toEqual([]);

    // Multiple rules that share the same conditions are equivalent to one unified filter with those conditions.
    const sameConditions: GitHubRuleDraft[] = [
      { type: "github.workflow_run.completed", conditions: failureConditions() },
      { type: "github.workflow_run.requested", conditions: failureConditions() },
    ];
    const shared = collapseRulesToSingleDraft(sameConditions);
    expect(shared.ok).toBe(true);
    if (!shared.ok) return;
    expect(shared.draft).toEqual({
      mode: "selected",
      types: ["github.workflow_run.completed", "github.workflow_run.requested"],
    });
    expect(shared.conditions).toEqual(failureConditions());
    const built = buildGitHubFilter(shared.draft, [], shared.conditions);
    expect(built).toEqual({
      ok: true,
      filter: {
        types: ["github.workflow_run.completed", "github.workflow_run.requested"],
        conditions: [{ field: "conclusion", operator: "in", values: failures }],
      },
    });

    // Duplicate type with identical conditions dedupes without losing the condition.
    const duplicateSame = collapseRulesToSingleDraft([
      { type: "github.workflow_run.completed", conditions: failureConditions() },
      { type: "github.workflow_run.completed", conditions: failureConditions() },
    ]);
    expect(duplicateSame.ok).toBe(true);
    if (duplicateSame.ok) {
      expect(duplicateSame.draft).toEqual({ mode: "selected", types: ["github.workflow_run.completed"] });
      expect(duplicateSame.conditions).toEqual(failureConditions());
    }

    const differingConditions: GitHubRuleDraft[] = [
      { type: "github.workflow_run.completed", conditions: failureConditions() },
      {
        type: "github.workflow_run.completed",
        conditions: [{ field: "conclusion", values: [{ kind: "string", raw: "success" }] }],
      },
    ];
    const mixed = collapseRulesToSingleDraft(differingConditions);
    expect(mixed.ok).toBe(false);
    if (!mixed.ok) {
      expect(mixed.error).toContain("条件");
      expect(mixed.error).toContain("放宽");
      expect(mixed.error).not.toContain("组内");
    }

    const missingType = collapseRulesToSingleDraft([
      { type: "github.push", conditions: [] },
      { type: "", conditions: [] },
    ]);
    expect(missingType.ok).toBe(false);
    if (!missingType.ok) expect(missingType.error).toContain("缺少事件类型");

    const invalidCondition = collapseRulesToSingleDraft([
      { type: "github.push", conditions: [] },
      { type: "github.issue.opened", conditions: [{ field: "a.b", values: [{ kind: "string", raw: "x" }] }] },
    ]);
    expect(invalidCondition.ok).toBe(false);
    if (!invalidCondition.ok) {
      expect(invalidCondition.error).toContain("条件");
      expect(invalidCondition.error).toContain("放宽");
    }

    const emptyCollapse = collapseRulesToSingleDraft([]);
    expect(emptyCollapse.ok).toBe(false);
    if (!emptyCollapse.ok) expect(emptyCollapse.error).toContain("至少需要 1 条");
  });
});

describe("event rules display, preview and replay helpers", () => {
  test("formats rule conditions for list display without dropping types", () => {
    expect(formatConditionSummary({ field: "conclusion", operator: "in", values: failures })).toBe(
      "conclusion in failure, startup_failure, timed_out",
    );
    expect(formatConditionSummary({ field: "retries", operator: "in", values: [0, true, "5"] })).toBe(
      "retries in 0, true, 5",
    );
  });

  test("replay preview request copies single-type event rules without mutating stored subscription", () => {
    const filter = { rules: storedRules, exclude_actors: ["blocked"] };
    const activeSub = { id: "sub-rules", filter };
    const request = buildReplayPreviewRequest({ sourceId: "src-1", eventId: "evt-1", subscription: activeSub });
    expect(request.filter).toEqual({ rules: storedRules, exclude_actors: ["blocked"] });
    expect(request.filter.rules).not.toBe(filter.rules);
    expect(request.filter.rules?.[2]).not.toBe(filter.rules[2]);
    expect(request.filter.rules?.[2]?.conditions).not.toBe(filter.rules[2]?.conditions);
    expect(request.filter.rules?.[2]?.conditions?.[0]?.values).not.toBe(filter.rules[2]?.conditions?.[0]?.values);
    request.filter.rules?.[2]?.conditions?.[0]?.values.push("cancelled");
    expect(filter.rules[2]?.conditions?.[0]?.values).toEqual(failures);
    expect(request.filter).not.toHaveProperty("types");
    expect(request.filter).not.toHaveProperty("conditions");
  });

  test("replay preview keeps malformed stored rules fail-closed instead of dropping them", () => {
    const assertRejected = (rules: unknown, expected: unknown) => {
      const request = buildReplayPreviewRequest({
        sourceId: "src-1",
        eventId: "evt-1",
        subscription: { id: "sub-bad", filter: { rules } },
      });
      expect(request.filter).toEqual({ rules: expected });
    };
    assertRejected([{ types: ["github.issue.opened"] }], [{ type: "" }]);
    assertRejected([null], [{ type: "" }]);
    assertRejected([{ type: "github.push", conditions: "bad" }], [
      { type: "github.push", conditions: [{ field: "", operator: "in", values: [] }] },
    ]);
    assertRejected("bad", []);
    assertRejected(null, []);
    assertRejected([], []);
  });

  test("replay preview keeps unified conditions after event rules collapse to one rule", () => {
    const rulesFilter = {
      rules: [
        {
          type: "github.workflow_run.completed",
          conditions: [
            { field: "conclusion", operator: "in" as const, values: failures },
            { field: "run_number", operator: "in" as const, values: [7, "7"] },
          ],
        },
      ],
      exclude_actors: ["blocked"],
    };
    const rulesDraft = draftFromGitHubFilter(rulesFilter, "current");
    expect(rulesDraft.mode).toBe("rules");
    if (rulesDraft.mode !== "rules") return;
    const collapsed = collapseRulesToSingleDraft(rulesDraft.rules);
    expect(collapsed.ok).toBe(true);
    if (!collapsed.ok) return;
    const built = buildGitHubFilter(collapsed.draft, rulesFilter.exclude_actors, collapsed.conditions);
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const stored = { id: "sub-unified", filter: built.filter };
    const request = buildReplayPreviewRequest({ sourceId: "src-1", eventId: "evt-1", subscription: stored });
    expect(request.filter).toEqual({
      types: ["github.workflow_run.completed"],
      exclude_actors: ["blocked"],
      conditions: [
        { field: "conclusion", operator: "in", values: failures },
        { field: "run_number", operator: "in", values: [7, "7"] },
      ],
    });
    expect(request.filter.conditions).not.toBe(built.filter.conditions);
    expect(request.filter.conditions?.[0]).not.toBe(built.filter.conditions?.[0]);
    expect(request.filter.conditions?.[0]?.values).not.toBe(built.filter.conditions?.[0]?.values);
    request.filter.conditions?.[0]?.values.push("success");
    request.filter.conditions?.[1]?.values.push(8);
    expect(built.filter.conditions?.[0]?.values).toEqual(failures);
    expect(built.filter.conditions?.[1]?.values).toEqual([7, "7"]);
    expect(request.filter).not.toHaveProperty("rules");
    expect(stored.filter.rules).toBeUndefined();
  });

  test("preview reasons distinguish type misses from condition misses", () => {
    expect(describePreviewReason("type")).toContain("事件类型");
    expect(describePreviewReason("condition")).toBe("事件摘要字段不满足条件");
    expect(describePreviewReason("actor")).toContain("作者");
    expect(describePreviewReason("legacy_scope")).toContain("旧");
    expect(describePreviewReason("future_reason")).toBe("future_reason");
  });
});
