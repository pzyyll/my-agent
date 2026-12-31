import { describe, expect, test } from "bun:test";
import {
  MAX_RULE_GROUPS,
  MAX_RULE_TYPES,
  addCustomRuleTypes,
  addRuleGroup,
  buildGitHubFilter,
  buildGitHubPatchBody,
  buildGitHubPreviewRequest,
  collapseRulesToSingleDraft,
  convertDraftToRules,
  defaultGitHubDraft,
  draftFromGitHubFilter,
  formatConditionSummary,
  newRuleDraft,
  removeRuleGroup,
  removeRuleType,
  serializeGitHubDraft,
  serializeGitHubRules,
  toggleRuleExactType,
  toggleRuleGroupWildcard,
  updateRuleConditions,
  updateRuleTypes,
  type ConditionDraft,
  type GitHubRuleDraft,
} from "../src/lib/github-event-selection.ts";
import { buildReplayPreviewRequest } from "../src/lib/github-history.ts";

const failures = ["failure", "startup_failure", "timed_out"];
const storedRules = [
  { types: ["github.issue.opened", "github.pull_request.*"] },
  {
    types: ["github.workflow_run.completed"],
    conditions: [{ field: "conclusion", operator: "in" as const, values: failures }],
  },
  { types: ["github.pull_request.opened"] },
];

function failureConditions(): ConditionDraft[] {
  return [{ field: "conclusion", values: failures.map((raw) => ({ kind: "string" as const, raw })) }];
}

function failureRuleDraft(): GitHubRuleDraft[] {
  return [
    { types: ["github.issue.opened", "github.pull_request.*"], conditions: [] },
    { types: ["github.workflow_run.completed"], conditions: failureConditions() },
    { types: ["github.pull_request.opened"], conditions: [] },
  ];
}

describe("grouped subscription rules draft and serialization", () => {
  test("hydrates stored rules as grouped mode instead of all events", () => {
    const stored = { rules: storedRules, exclude_actors: ["blocked"] };
    const draft = draftFromGitHubFilter(stored, "current");
    expect(draft.mode).toBe("rules");
    if (draft.mode !== "rules") return;
    expect(draft.rules).toEqual([
      { types: ["github.issue.opened", "github.pull_request.*"], conditions: [] },
      {
        types: ["github.workflow_run.completed"],
        conditions: [{ field: "conclusion", values: failures.map((raw) => ({ kind: "string", raw })) }],
      },
      { types: ["github.pull_request.opened"], conditions: [] },
    ]);
    // Invalid/empty stored groups stay grouped and must never degrade into all events.
    expect(draftFromGitHubFilter({ rules: [] }, "current")).toEqual({ mode: "rules", types: [], rules: [] });
    expect(draftFromGitHubFilter({ rules: "bad" }, "current")).toEqual({ mode: "rules", types: [], rules: [] });
  });

  test("round-trips stored grouped filter exactly without top-level types or conditions", () => {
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

  test("keeps legacy scopes for grouped rules with explicit upgrade confirmation only", () => {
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

  test("rejects empty, oversized, empty-type, malformed and invalid-condition groups without widening", () => {
    expect(serializeGitHubRules([]).ok).toBe(false);
    expect(serializeGitHubRules(Array.from({ length: MAX_RULE_GROUPS + 1 }, () => newRuleDraft())).ok).toBe(false);
    expect(serializeGitHubRules(Array.from({ length: MAX_RULE_GROUPS }, () => ({ types: ["github.push"], conditions: [] }))).ok).toBe(true);

    const emptyTypes = serializeGitHubRules([{ types: [], conditions: [] }]);
    expect(emptyTypes.ok).toBe(false);
    if (!emptyTypes.ok) expect(emptyTypes.error).toContain("第 1 组");
    expect(serializeGitHubRules([{ types: [""], conditions: [] }]).ok).toBe(false);
    expect(serializeGitHubRules([{ types: ["   "], conditions: [] }]).ok).toBe(false);
    expect(serializeGitHubRules([{ types: ["github.*.foo"], conditions: [] }]).ok).toBe(false);
    expect(serializeGitHubRules([{ types: ["github.pull_request.*.extra"], conditions: [] }]).ok).toBe(false);

    const ok64 = Array.from({ length: MAX_RULE_TYPES }, (_, i) => `github.pull_request.a${i}`);
    expect(serializeGitHubRules([{ types: ok64, conditions: [] }]).ok).toBe(true);
    expect(serializeGitHubRules([{ types: [...ok64, "github.pull_request.extra"], conditions: [] }]).ok).toBe(false);

    const badCondition = serializeGitHubRules([
      { types: ["github.push"], conditions: [] },
      { types: ["github.workflow_run.completed"], conditions: [{ field: "a.b", values: [{ kind: "string", raw: "x" }] }] },
    ]);
    expect(badCondition.ok).toBe(false);
    if (!badCondition.ok) expect(badCondition.error).toContain("第 2 组");

    const invalidDraft = { mode: "rules" as const, types: [], rules: [{ types: [], conditions: [] }] };
    expect(buildGitHubFilter(invalidDraft, []).ok).toBe(false);
    expect(buildGitHubPatchBody({ draft: invalidDraft, excludeActors: [], scopeMode: "current", upgradeConfirmed: false }).ok).toBe(false);
    expect(buildGitHubPreviewRequest({ sourceId: "src-1", draft: invalidDraft, excludeActors: [], scopeMode: "current" }).ok).toBe(false);
  });

  test("omits empty conditions in a group but keeps valid ones in order", () => {
    const rules: GitHubRuleDraft[] = [
      { types: ["github.issue.opened"], conditions: [] },
      { types: ["github.workflow_run.completed"], conditions: failureConditions() },
    ];
    expect(serializeGitHubRules(rules)).toEqual({
      ok: true,
      rules: [
        { types: ["github.issue.opened"] },
        {
          types: ["github.workflow_run.completed"],
          conditions: [{ field: "conclusion", operator: "in", values: failures }],
        },
      ],
    });
  });
});

describe("grouped rules editing helpers", () => {
  test("adds, edits and removes groups while keeping sibling groups intact", () => {
    let rules: GitHubRuleDraft[] = [];
    expect(newRuleDraft()).toEqual({ types: [], conditions: [] });
    rules = addRuleGroup(rules);
    expect(rules).toEqual([{ types: [], conditions: [] }]);
    rules = updateRuleTypes(rules, 0, ["github.issue.opened"]);
    const addedCustom = addCustomRuleTypes(rules, 0, " github.pull_request.*, github.issue.opened ");
    expect(addedCustom.ok).toBe(true);
    if (addedCustom.ok) rules = addedCustom.rules;
    expect(rules[0]?.types).toEqual(["github.issue.opened", "github.pull_request.*"]);
    const added = addCustomRuleTypes(rules, 0, "github.*.bad");
    expect(added.ok).toBe(false);
    const addedOk = addCustomRuleTypes(rules, 0, "github.push");
    expect(addedOk.ok).toBe(true);
    if (addedOk.ok) rules = addedOk.rules;
    expect(rules[0]?.types).toContain("github.push");

    rules = toggleRuleExactType(rules, 0, "github.push");
    expect(rules[0]?.types).not.toContain("github.push");
    rules = toggleRuleGroupWildcard(rules, 0, "pull_request");
    expect(rules[0]?.types).not.toContain("github.pull_request.*");
    rules = toggleRuleGroupWildcard(rules, 0, "pull_request");
    expect(rules[0]?.types).toContain("github.pull_request.*");
    rules = removeRuleType(rules, 0, "github.issue.opened");
    expect(rules[0]?.types).toEqual(["github.pull_request.*"]);

    rules = updateRuleConditions(rules, 0, failureConditions());
    rules = addRuleGroup(rules);
    rules = updateRuleTypes(rules, 1, ["github.push"]);
    expect(rules).toHaveLength(2);
    expect(rules[0]?.conditions).toEqual(failureConditions());
    expect(rules[1]?.types).toEqual(["github.push"]);
    rules = removeRuleGroup(rules, 0);
    expect(rules).toEqual([{ types: ["github.push"], conditions: [] }]);
  });
});

describe("lossless rule mode switching and widening guards", () => {
  test("old selected rule with conditions converts to one equivalent group losslessly", () => {
    const draft = defaultGitHubDraft();
    const conditions: ConditionDraft[] = [{ field: "conclusion", values: [{ kind: "string", raw: "failure" }] }];
    const converted = convertDraftToRules(draft, conditions);
    expect(converted.ok).toBe(true);
    if (!converted.ok) return;
    expect(converted.draft).toEqual({
      mode: "rules",
      types: [],
      rules: [
        {
          types: ["github.issue.opened", "github.pull_request.*"],
          conditions: [{ field: "conclusion", values: [{ kind: "string", raw: "failure" }] }],
        },
      ],
    });
    expect(buildGitHubFilter(converted.draft, ["bot"], conditions)).toEqual({
      ok: true,
      filter: {
        rules: [
          {
            types: ["github.issue.opened", "github.pull_request.*"],
            conditions: [{ field: "conclusion", operator: "in", values: ["failure"] }],
          },
        ],
        exclude_actors: ["bot"],
      },
    });
  });

  test("all-events mode cannot be converted into grouped rules", () => {
    const allEmpty = { mode: "all" as const, types: [] };
    const allStar = { mode: "all" as const, types: ["*"] };
    for (const draft of [allEmpty, allStar]) {
      const result = convertDraftToRules(draft, []);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toContain("全部事件");
        expect(result.error).toContain("分组");
      }
    }
  });

  test("grouped rules collapse back only when the single rule is equivalent", () => {
    const single: GitHubRuleDraft[] = [
      { types: ["github.workflow_run.completed"], conditions: failureConditions() },
    ];
    const collapsed = collapseRulesToSingleDraft(single);
    expect(collapsed.ok).toBe(true);
    if (!collapsed.ok) return;
    expect(collapsed.draft).toEqual({ mode: "selected", types: ["github.workflow_run.completed"] });
    expect(collapsed.conditions).toEqual(failureConditions());

    const unconditional: GitHubRuleDraft[] = [
      { types: ["github.issue.opened", "github.pull_request.*"], conditions: [] },
      { types: ["github.pull_request.*", "github.workflow_run.completed"], conditions: [] },
    ];
    const merged = collapseRulesToSingleDraft(unconditional);
    expect(merged.ok).toBe(true);
    if (!merged.ok) return;
    expect(merged.draft).toEqual({
      mode: "selected",
      types: ["github.issue.opened", "github.pull_request.*", "github.workflow_run.completed"],
    });
    expect(merged.conditions).toEqual([]);

    const mixed = collapseRulesToSingleDraft(failureRuleDraft());
    expect(mixed.ok).toBe(false);
    if (!mixed.ok) {
      expect(mixed.error).toContain("组内条件");
      expect(mixed.error).toContain("放宽");
    }
    expect(collapseRulesToSingleDraft([]).ok).toBe(false);
  });
});

describe("grouped display, preview and replay helpers", () => {
  test("formats rule conditions for list display without dropping types", () => {
    expect(formatConditionSummary({ field: "conclusion", operator: "in", values: failures })).toBe(
      "conclusion in failure, startup_failure, timed_out",
    );
    expect(formatConditionSummary({ field: "retries", operator: "in", values: [0, true, "5"] })).toBe(
      "retries in 0, true, 5",
    );
  });

  test("replay preview request copies grouped rules without mutating stored subscription", () => {
    const filter = { rules: storedRules, exclude_actors: ["blocked"] };
    const activeSub = { id: "sub-grouped", filter };
    const request = buildReplayPreviewRequest({ sourceId: "src-1", eventId: "evt-1", subscription: activeSub });
    expect(request.filter).toEqual({ rules: storedRules, exclude_actors: ["blocked"] });
    expect(request.filter.rules).not.toBe(filter.rules);
    expect(request.filter.rules?.[1]).not.toBe(filter.rules[1]);
    expect(request.filter.rules?.[1]?.conditions).not.toBe(filter.rules[1]?.conditions);
    request.filter.rules?.[1]?.types.push("github.push");
    request.filter.rules?.[1]?.conditions?.push({ field: "x", operator: "in", values: [1] });
    expect(filter.rules[1]?.types).toEqual(["github.workflow_run.completed"]);
    expect(filter.rules[1]?.conditions).toHaveLength(1);
    expect(request.filter).not.toHaveProperty("types");
    expect(request.filter).not.toHaveProperty("conditions");
  });

  test("replay preview keeps unified conditions after grouped rules collapse to one rule", () => {
    const groupedFilter = {
      rules: [
        {
          types: ["github.workflow_run.completed"],
          conditions: [
            { field: "conclusion", operator: "in" as const, values: failures },
            { field: "run_number", operator: "in" as const, values: [7, "7"] },
          ],
        },
      ],
      exclude_actors: ["blocked"],
    };
    const groupedDraft = draftFromGitHubFilter(groupedFilter, "current");
    expect(groupedDraft.mode).toBe("rules");
    if (groupedDraft.mode !== "rules") return;
    const collapsed = collapseRulesToSingleDraft(groupedDraft.rules);
    expect(collapsed.ok).toBe(true);
    if (!collapsed.ok) return;
    const built = buildGitHubFilter(collapsed.draft, groupedFilter.exclude_actors, collapsed.conditions);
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
});
