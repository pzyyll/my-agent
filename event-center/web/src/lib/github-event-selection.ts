import type { SubscriptionCondition, SubscriptionRule } from "@event-center/sdk/generated";
export type { SubscriptionRule };

export type GitHubScopeMode = "legacy_v1" | "legacy_v2" | "current";

export type SubscriptionFilterLike = {
  types?: string[];
  exclude_actors?: string[];
  conditions?: unknown;
  rules?: unknown;
};

type ConditionValue = SubscriptionCondition["values"][number];

export type ConditionFilter = {
  types?: string[];
  exclude_actors?: string[];
  conditions?: SubscriptionCondition[];
  rules?: SubscriptionRule[];
};

export const MAX_RULES = 64;
export const MAX_CONDITIONS = 16;
export const MAX_CONDITION_VALUES = 32;
export const MAX_CONDITION_FIELD_LENGTH = 64;
export const MAX_CONDITION_STRING_LENGTH = 256;

export type ConditionValueKind = "string" | "number" | "boolean" | "invalid";

export type ConditionValueDraft = {
  kind: ConditionValueKind;
  raw: string;
};

export type ConditionDraft = {
  field: string;
  values: ConditionValueDraft[];
};

export type GitHubRuleDraft = {
  type: string;
  conditions: ConditionDraft[];
};

export type GitHubFilterDraft =
  | { mode: "all" | "selected"; types: string[] }
  | { mode: "rules"; rules: GitHubRuleDraft[] };

export type PreviewRequestBody = {
  source_id: string;
  filter: ConditionFilter;
  subscription_id?: string;
  upgrade_scope?: boolean;
};

export type PreviewItem = {
  event_id: string;
  type: string;
  matched: boolean;
  reasons: readonly string[];
};

export type SubscriptionPreview = {
  sample_size: number;
  matched_count: number;
  items: PreviewItem[];
};

export type GitHubCatalogGroup = {
  event: string;
  label: string;
  /** False for action-less events such as push that only have one exact type. */
  wildcard: boolean;
  actions: readonly string[];
};

export const GITHUB_EVENT_CATALOG: readonly GitHubCatalogGroup[] = [
  {
    event: "issue",
    label: "Issue",
    wildcard: true,
    actions: [
      "opened",
      "edited",
      "closed",
      "reopened",
      "assigned",
      "unassigned",
      "labeled",
      "unlabeled",
      "locked",
      "unlocked",
      "milestoned",
      "demilestoned",
      "transferred",
      "pinned",
      "unpinned",
      "typed",
      "untyped",
    ],
  },
  {
    event: "pull_request",
    label: "Pull Request",
    wildcard: true,
    actions: [
      "opened",
      "edited",
      "closed",
      "reopened",
      "synchronize",
      "ready_for_review",
      "review_requested",
      "review_request_removed",
      "converted_to_draft",
      "locked",
      "unlocked",
      "assigned",
      "unassigned",
      "labeled",
      "unlabeled",
      "milestoned",
      "demilestoned",
      "auto_merge_enabled",
      "auto_merge_disabled",
      "enqueued",
      "dequeued",
    ],
  },
  {
    event: "pull_request_review",
    label: "Pull Request Review",
    wildcard: true,
    actions: ["submitted", "edited", "dismissed"],
  },
  {
    event: "pull_request_review_comment",
    label: "Pull Request Review Comment",
    wildcard: true,
    actions: ["created", "edited", "deleted"],
  },
  {
    event: "issue_comment",
    label: "Issue Comment",
    wildcard: true,
    actions: ["created", "edited", "deleted"],
  },
  {
    event: "release",
    label: "Release",
    wildcard: true,
    actions: ["published", "unpublished", "created", "edited", "deleted", "prereleased", "released"],
  },
  {
    event: "push",
    label: "Push（无 action）",
    wildcard: false,
    actions: [],
  },
  {
    event: "workflow_run",
    label: "Workflow Run",
    wildcard: true,
    actions: ["requested", "in_progress", "completed"],
  },
  {
    event: "workflow_job",
    label: "Workflow Job",
    wildcard: true,
    actions: ["queued", "in_progress", "completed"],
  },
  {
    event: "check_run",
    label: "Check Run",
    wildcard: true,
    actions: ["created", "rerequested", "completed", "requested_action"],
  },
  {
    event: "check_suite",
    label: "Check Suite",
    wildcard: true,
    actions: ["completed", "requested", "rerequested"],
  },
  {
    event: "deployment",
    label: "Deployment",
    wildcard: true,
    actions: ["created"],
  },
  {
    event: "deployment_status",
    label: "Deployment Status",
    wildcard: true,
    actions: ["created"],
  },
];

export const LEGACY_V1_TYPES: readonly string[] = [
  "github.issue.opened",
  "github.pull_request.opened",
  "github.pull_request.ready_for_review",
  "github.pull_request.review_requested",
  "github.release.published",
];

export const LEGACY_V2_TYPES: readonly string[] = [
  "github.issue.opened",
  "github.pull_request.opened",
  "github.pull_request.edited",
  "github.pull_request.synchronize",
  "github.pull_request.ready_for_review",
  "github.pull_request.review_requested",
  "github.release.published",
];

export function isLegacyScope(scopeMode: GitHubScopeMode): boolean {
  return scopeMode === "legacy_v1" || scopeMode === "legacy_v2";
}

export function legacyAllowedTypes(scopeMode: GitHubScopeMode): readonly string[] {
  if (scopeMode === "legacy_v1") return LEGACY_V1_TYPES;
  if (scopeMode === "legacy_v2") return LEGACY_V2_TYPES;
  return [];
}

export function defaultGitHubDraft(): GitHubFilterDraft {
  return {
    mode: "rules",
    rules: [
      { type: "github.issue.opened", conditions: [] },
      { type: "github.pull_request.*", conditions: [] },
    ],
  };
}

function cleanTokens(types: readonly string[] | undefined): string[] {
  if (!types) return [];
  return types.map((t) => t.trim()).filter(Boolean);
}

export function hasSubscriptionRules(filter: SubscriptionFilterLike | null | undefined): boolean {
  return filter != null && filter.rules !== undefined;
}

export function draftFromGitHubFilter(
  filter: SubscriptionFilterLike | null | undefined,
  scopeMode: GitHubScopeMode = "current",
): GitHubFilterDraft {
  if (hasSubscriptionRules(filter)) {
    return { mode: "rules", rules: draftFromSubscriptionRules(filter) };
  }
  const types = cleanTokens(filter?.types);
  if (types.length === 0) return { mode: "all", types: [] };
  // In the current scope "*" is equivalent to all events. In legacy scopes "*" is an inert exact token.
  if (scopeMode === "current" && types.length === 1 && types[0] === "*") {
    return { mode: "all", types: ["*"] };
  }
  return { mode: "selected", types };
}

export function setSelectionMode(
  draft: GitHubFilterDraft,
  mode: "all" | "selected",
): GitHubFilterDraft {
  if (draft.mode === "rules") return draft;
  if (draft.mode === mode) return draft;
  return { mode, types: [] };
}

export function groupWildcardToken(event: string): string {
  return `github.${event}.*`;
}

export function isValidGroupWildcard(event: string): boolean {
  return GITHUB_EVENT_CATALOG.some((g) => g.event === event && g.wildcard);
}

export function validateGitHubTypeToken(raw: string): string | null {
  const token = raw.trim();
  if (!token) return "事件类型不能为空";
  if (/\s/.test(token)) return `事件类型不能包含空白字符：${token}`;
  if (token === "*") return null;
  if (token.includes("*")) {
    const parts = token.split(".");
    const event = parts[1] ?? "";
    if (parts.length === 3 && parts[0] === "github" && /^[a-z0-9_]+$/.test(event) && parts[2] === "*") {
      return null;
    }
    return `通配符格式不合法：${token}（仅支持 * 或 github.<event>.*）`;
  }
  return null;
}

export function serializeGitHubDraft(
  draft: GitHubFilterDraft,
): { ok: true; types: string[] } | { ok: true; rules: SubscriptionRule[] } | { ok: false; error: string } {
  if (draft.mode === "rules") {
    const serialized = serializeGitHubRules(draft.rules);
    if (!serialized.ok) return serialized;
    return { ok: true, rules: serialized.rules };
  }
  if (draft.mode === "all") {
    return { ok: true, types: [...draft.types] };
  }
  const types = cleanTokens(draft.types);
  if (types.length === 0) {
    return { ok: false, error: "请至少选择一个事件类型，或显式切换到“全部事件”" };
  }
  for (const token of types) {
    const error = validateGitHubTypeToken(token);
    if (error) return { ok: false, error };
  }
  return { ok: true, types };
}

function toggleToken(draft: GitHubFilterDraft, token: string): GitHubFilterDraft {
  if (draft.mode !== "selected") return draft;
  if (draft.types.includes(token)) {
    return { mode: "selected", types: draft.types.filter((t) => t !== token) };
  }
  return { mode: "selected", types: [...draft.types, token] };
}

export function toggleGroupWildcard(draft: GitHubFilterDraft, event: string): GitHubFilterDraft {
  if (!isValidGroupWildcard(event)) return draft;
  return toggleToken(draft, groupWildcardToken(event));
}

export function toggleExactType(draft: GitHubFilterDraft, type: string): GitHubFilterDraft {
  return toggleToken(draft, type.trim());
}

export function removeTypeToken(draft: GitHubFilterDraft, token: string): GitHubFilterDraft {
  if (draft.mode === "rules" || !draft.types.includes(token)) return draft;
  return { ...draft, types: draft.types.filter((t) => t !== token) };
}

export function addCustomTypes(
  draft: GitHubFilterDraft,
  rawInput: string,
): { ok: true; draft: GitHubFilterDraft } | { ok: false; error: string } {
  if (draft.mode !== "selected") {
    return { ok: false, error: "请先切换到“选择事件类型”" };
  }
  const tokens = rawInput
    .split(/[\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (tokens.length === 0) return { ok: false, error: "请输入事件类型" };
  for (const token of tokens) {
    const error = validateGitHubTypeToken(token);
    if (error) return { ok: false, error };
  }
  const next = [...draft.types];
  for (const token of tokens) {
    if (!next.includes(token)) next.push(token);
  }
  return { ok: true, draft: { mode: "selected", types: next } };
}

export function newRuleDraft(): GitHubRuleDraft {
  return { type: "", conditions: [] };
}

export function addRule(rules: readonly GitHubRuleDraft[]): GitHubRuleDraft[] {
  return [...rules, newRuleDraft()];
}

export function removeRule(rules: readonly GitHubRuleDraft[], index: number): GitHubRuleDraft[] {
  return rules.filter((_, i) => i !== index);
}

export function duplicateRule(rules: readonly GitHubRuleDraft[], index: number): GitHubRuleDraft[] {
  if (rules.length >= MAX_RULES) return [...rules];
  const source = rules[index];
  if (!source) return [...rules];
  const copy: GitHubRuleDraft = {
    type: source.type,
    conditions: cloneConditionDrafts(source.conditions),
  };
  return [...rules.slice(0, index + 1), copy, ...rules.slice(index + 1)];
}

export type GitHubRuleScopeSummary = {
  categoryEvent: string | null;
  label: string;
  actionLabel: string;
};

export function describeGitHubRuleScope(rawType: string): GitHubRuleScopeSummary {
  const token = rawType.trim();
  if (!token) {
    return { categoryEvent: null, label: "未选择", actionLabel: "—" };
  }
  for (const group of GITHUB_EVENT_CATALOG) {
    if (group.wildcard && token === groupWildcardToken(group.event)) {
      return { categoryEvent: group.event, label: group.label, actionLabel: "全部动作" };
    }
    if (!group.wildcard && token === `github.${group.event}`) {
      return { categoryEvent: group.event, label: group.label, actionLabel: "单事件" };
    }
    for (const action of group.actions) {
      if (token === `github.${group.event}.${action}`) {
        return { categoryEvent: group.event, label: group.label, actionLabel: action };
      }
    }
  }
  return { categoryEvent: null, label: "自定义", actionLabel: "精确/通配" };
}

const WORKFLOW_CONCLUSION_EVENTS = new Set(["workflow_run", "workflow_job", "check_run", "check_suite"]);

export function isWorkflowLikeGitHubType(rawType: string): boolean {
  const token = rawType.trim();
  if (!token || token === "*") return true;
  const parts = token.split(".");
  if (parts.length >= 2 && parts[0] === "github") {
    return WORKFLOW_CONCLUSION_EVENTS.has(parts[1] ?? "");
  }
  return false;
}

export function formatConditionDraftSummary(condition: ConditionDraft): string {
  const field = condition.field.trim() || "字段";
  const values = condition.values
    .map((v) => v.raw.trim())
    .filter(Boolean)
    .join(", ");
  return values ? `${field} in ${values}` : `${field} in …`;
}

export function updateRuleType(
  rules: readonly GitHubRuleDraft[],
  index: number,
  type: string,
): GitHubRuleDraft[] {
  return rules.map((rule, i) => (i === index ? { ...rule, type } : rule));
}

export function updateRuleConditions(
  rules: readonly GitHubRuleDraft[],
  index: number,
  conditions: readonly ConditionDraft[],
): GitHubRuleDraft[] {
  return rules.map((rule, i) => (i === index ? { ...rule, conditions: [...conditions] } : rule));
}

export function parseSingleRuleType(
  rawInput: string,
): { ok: true; type: string } | { ok: false; error: string } {
  const tokens = rawInput
    .split(/[\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (tokens.length === 0) return { ok: false, error: "请输入事件类型" };
  if (tokens.length > 1) return { ok: false, error: "每条规则只能选择一个事件类型" };
  const token = tokens[0]!;
  const error = validateGitHubTypeToken(token);
  if (error) return { ok: false, error };
  return { ok: true, type: token };
}

export function isCatalogToken(token: string): boolean {
  for (const group of GITHUB_EVENT_CATALOG) {
    if (group.wildcard && token === groupWildcardToken(group.event)) return true;
    if (!group.wildcard && token === `github.${group.event}`) return true;
    for (const action of group.actions) {
      if (token === `github.${group.event}.${action}`) return true;
    }
  }
  return false;
}

export function unknownTokens(types: readonly string[]): string[] {
  return types.filter((t) => !isCatalogToken(t));
}

export function splitLegacyTokens(
  scopeMode: GitHubScopeMode,
  types: readonly string[],
): { allowed: string[]; otherExact: string[]; wildcards: string[] } {
  const allowed = legacyAllowedTypes(scopeMode);
  const out = { allowed: [] as string[], otherExact: [] as string[], wildcards: [] as string[] };
  for (const token of types) {
    if (token.includes("*")) out.wildcards.push(token);
    else if (allowed.includes(token)) out.allowed.push(token);
    else out.otherExact.push(token);
  }
  return out;
}

export const PREVIEW_SAMPLE_LIMIT = 50;

function normalizeActors(actors: readonly string[]): string[] {
  return actors.map((a) => a.trim()).filter(Boolean);
}

const CONDITION_FIELD_PATTERN = /^[A-Za-z0-9_]{1,64}$/;
const CONDITION_INTEGER_PATTERN = /^-?(0|[1-9]\d*)$/;

function serializeConditionValue(
  value: ConditionValueDraft,
  conditionIndex: number,
  valueIndex: number,
): { ok: true; value: ConditionValue } | { ok: false; error: string } {
  const where = `第 ${conditionIndex + 1} 个条件的第 ${valueIndex + 1} 个值`;
  switch (value.kind) {
    case "string": {
      const length = [...value.raw].length;
      if (length < 1 || length > MAX_CONDITION_STRING_LENGTH) {
        return { ok: false, error: `${where}必须是 1–${MAX_CONDITION_STRING_LENGTH} 个字符的字符串` };
      }
      return { ok: true, value: value.raw };
    }
    case "number": {
      const raw = value.raw.trim();
      if (!CONDITION_INTEGER_PATTERN.test(raw)) {
        return { ok: false, error: `${where}必须是安全整数` };
      }
      const parsed = Number(raw);
      if (!Number.isSafeInteger(parsed)) {
        return { ok: false, error: `${where}必须是安全整数` };
      }
      return { ok: true, value: Object.is(parsed, -0) ? 0 : parsed };
    }
    case "boolean": {
      const raw = value.raw.trim();
      if (raw === "true") return { ok: true, value: true };
      if (raw === "false") return { ok: true, value: false };
      return { ok: false, error: `${where}必须是布尔值 true 或 false` };
    }
    default:
      return { ok: false, error: `${where}的类型不受支持` };
  }
}

function valueDraftFromStored(value: unknown): ConditionValueDraft {
  if (typeof value === "string") return { kind: "string", raw: value };
  if (typeof value === "number") return { kind: "number", raw: String(value) };
  if (typeof value === "boolean") return { kind: "boolean", raw: value ? "true" : "false" };
  let raw: string;
  try {
    raw = JSON.stringify(value) ?? String(value);
  } catch {
    raw = String(value);
  }
  return { kind: "invalid", raw };
}

export function draftFromSubscriptionConditions(filter: SubscriptionFilterLike | null | undefined): ConditionDraft[] {
  const conditions = filter?.conditions;
  if (!Array.isArray(conditions)) return [];
  return conditions.map((entry) => {
    if (typeof entry !== "object" || entry === null) return { field: "", values: [] };
    const record = entry as { field?: unknown; values?: unknown };
    return {
      field: typeof record.field === "string" ? record.field : "",
      values: Array.isArray(record.values) ? record.values.map(valueDraftFromStored) : [],
    };
  });
}

export function draftFromSubscriptionRules(
  filter: SubscriptionFilterLike | null | undefined,
): GitHubRuleDraft[] {
  const raw = filter?.rules;
  if (!Array.isArray(raw)) return [];
  return raw.map((entry) => {
    if (typeof entry !== "object" || entry === null) return { type: "", conditions: [] };
    const record = entry as { type?: unknown; conditions?: unknown };
    const type = typeof record.type === "string" ? record.type : "";
    const conditions =
      record.conditions === undefined
        ? []
        : Array.isArray(record.conditions)
          ? draftFromSubscriptionConditions({ conditions: record.conditions })
          : [{ field: "", values: [] }];
    return { type, conditions };
  });
}

export function newConditionDraft(): ConditionDraft {
  return { field: "", values: [{ kind: "string", raw: "" }] };
}

export function addConditionRow(conditions: readonly ConditionDraft[]): ConditionDraft[] {
  return [...conditions, newConditionDraft()];
}

export function updateConditionField(
  conditions: readonly ConditionDraft[],
  conditionIndex: number,
  field: string,
): ConditionDraft[] {
  return conditions.map((condition, index) => (index === conditionIndex ? { ...condition, field } : condition));
}

export function addConditionValue(
  conditions: readonly ConditionDraft[],
  conditionIndex: number,
): ConditionDraft[] {
  return conditions.map((condition, index) =>
    index === conditionIndex
      ? { ...condition, values: [...condition.values, { kind: "string", raw: "" }] }
      : condition,
  );
}

export function updateConditionValueKind(
  conditions: readonly ConditionDraft[],
  conditionIndex: number,
  valueIndex: number,
  kind: ConditionValueKind,
): ConditionDraft[] {
  return conditions.map((condition, index) => {
    if (index !== conditionIndex) return condition;
    return {
      ...condition,
      values: condition.values.map((value, valueIdx) => (valueIdx === valueIndex ? { ...value, kind } : value)),
    };
  });
}

export function updateConditionValueRaw(
  conditions: readonly ConditionDraft[],
  conditionIndex: number,
  valueIndex: number,
  raw: string,
): ConditionDraft[] {
  return conditions.map((condition, index) => {
    if (index !== conditionIndex) return condition;
    return {
      ...condition,
      values: condition.values.map((value, valueIdx) => (valueIdx === valueIndex ? { ...value, raw } : value)),
    };
  });
}

export function removeConditionValue(
  conditions: readonly ConditionDraft[],
  conditionIndex: number,
  valueIndex: number,
): ConditionDraft[] {
  return conditions.map((condition, index) =>
    index === conditionIndex
      ? { ...condition, values: condition.values.filter((_, valueIdx) => valueIdx !== valueIndex) }
      : condition,
  );
}

export function removeConditionRow(conditions: readonly ConditionDraft[], conditionIndex: number): ConditionDraft[] {
  return conditions.filter((_, index) => index !== conditionIndex);
}

export function canApplyFailureConditionShortcut(conditions: readonly ConditionDraft[]): boolean {
  const conclusion = conditions.find((condition) => condition.field.trim() === "conclusion");
  if (!conclusion) return conditions.length < MAX_CONDITIONS;
  if (conclusion.values.some((value) => value.kind === "string" && value.raw === "failure")) return false;
  return conclusion.values.length < MAX_CONDITION_VALUES;
}

export function applyFailureConditionShortcut(conditions: readonly ConditionDraft[]): ConditionDraft[] {
  const failureValue: ConditionValueDraft = { kind: "string", raw: "failure" };
  const conclusionIndex = conditions.findIndex((condition) => condition.field.trim() === "conclusion");
  if (conclusionIndex === -1) {
    if (conditions.length >= MAX_CONDITIONS) return [...conditions];
    return [...conditions, { field: "conclusion", values: [failureValue] }];
  }
  const conclusion = conditions[conclusionIndex]!;
  if (conclusion.values.some((value) => value.kind === "string" && value.raw === "failure")) {
    return [...conditions];
  }
  if (conclusion.values.length >= MAX_CONDITION_VALUES) return [...conditions];
  return conditions.map((condition, index) =>
    index === conclusionIndex ? { ...condition, values: [...condition.values, failureValue] } : condition,
  );
}

export function serializeConditions(
  conditions: readonly ConditionDraft[],
): { ok: true; conditions: SubscriptionCondition[] } | { ok: false; error: string } {
  if (conditions.length > MAX_CONDITIONS) {
    return { ok: false, error: `最多允许 ${MAX_CONDITIONS} 个条件` };
  }
  const serialized: SubscriptionCondition[] = [];
  for (let i = 0; i < conditions.length; i += 1) {
    const condition = conditions[i]!;
    const field = condition.field.trim();
    if (!field) {
      return { ok: false, error: `第 ${i + 1} 个条件的字段不能为空` };
    }
    if (!CONDITION_FIELD_PATTERN.test(field)) {
      return {
        ok: false,
        error: `第 ${i + 1} 个条件的字段只能是 1–${MAX_CONDITION_FIELD_LENGTH} 个 ASCII 字母、数字或下划线`,
      };
    }
    if (condition.values.length < 1) {
      return { ok: false, error: `第 ${i + 1} 个条件至少需要 1 个值` };
    }
    if (condition.values.length > MAX_CONDITION_VALUES) {
      return { ok: false, error: `第 ${i + 1} 个条件最多允许 ${MAX_CONDITION_VALUES} 个值` };
    }
    const values: ConditionValue[] = [];
    for (let j = 0; j < condition.values.length; j += 1) {
      const result = serializeConditionValue(condition.values[j]!, i, j);
      if (!result.ok) return result;
      values.push(result.value);
    }
    serialized.push({ field, operator: "in", values });
  }
  return { ok: true, conditions: serialized };
}

function serializeRuleList(
  rules: readonly GitHubRuleDraft[],
  validateType: boolean,
): { ok: true; rules: SubscriptionRule[] } | { ok: false; error: string } {
  if (rules.length < 1) {
    return { ok: false, error: "事件规则至少需要 1 条；不会被保存为全量匹配" };
  }
  if (rules.length > MAX_RULES) {
    return { ok: false, error: `最多允许 ${MAX_RULES} 条事件规则` };
  }
  const serialized: SubscriptionRule[] = [];
  for (let i = 0; i < rules.length; i += 1) {
    const rule = rules[i]!;
    const label = `第 ${i + 1} 条规则`;
    const token = typeof rule.type === "string" ? rule.type.trim() : "";
    if (!token) {
      return { ok: false, error: `${label}至少需要 1 个事件类型` };
    }
    if (validateType) {
      const error = validateGitHubTypeToken(token);
      if (error) return { ok: false, error: `${label}：${error}` };
    }
    const conditions = serializeConditions(rule.conditions);
    if (!conditions.ok) return { ok: false, error: `${label}：${conditions.error}` };
    serialized.push({
      type: token,
      ...(conditions.conditions.length > 0 ? { conditions: conditions.conditions } : {}),
    });
  }
  return { ok: true, rules: serialized };
}

export function serializeGitHubRules(
  rules: readonly GitHubRuleDraft[],
): { ok: true; rules: SubscriptionRule[] } | { ok: false; error: string } {
  return serializeRuleList(rules, true);
}

export function serializeGenericRules(
  rules: readonly GitHubRuleDraft[],
): { ok: true; rules: SubscriptionRule[] } | { ok: false; error: string } {
  return serializeRuleList(rules, false);
}

function serializeFilter(
  draft: GitHubFilterDraft,
  excludeActors: readonly string[],
  conditions: readonly ConditionDraft[] = [],
): { ok: true; filter: ConditionFilter } | { ok: false; error: string } {
  const actors = normalizeActors(excludeActors);
  if (draft.mode === "rules") {
    const serializedRules = serializeGitHubRules(draft.rules);
    if (!serializedRules.ok) return serializedRules;
    return {
      ok: true,
      filter: {
        rules: serializedRules.rules,
        ...(actors.length > 0 ? { exclude_actors: actors } : {}),
      },
    };
  }
  const serialized = serializeGitHubDraft(draft);
  if (!serialized.ok) return serialized;
  if (!("types" in serialized)) {
    return { ok: false, error: "事件规则不能写成顶层事件类型" };
  }
  const serializedConditions = serializeConditions(conditions);
  if (!serializedConditions.ok) return serializedConditions;
  return {
    ok: true,
    filter: {
      types: serialized.types,
      ...(actors.length > 0 ? { exclude_actors: actors } : {}),
      ...(serializedConditions.conditions.length > 0 ? { conditions: serializedConditions.conditions } : {}),
    },
  };
}

export function buildGitHubFilter(
  draft: GitHubFilterDraft,
  excludeActors: readonly string[],
  conditions: readonly ConditionDraft[] = [],
): { ok: true; filter: ConditionFilter } | { ok: false; error: string } {
  return serializeFilter(draft, excludeActors, conditions);
}

export function buildGitHubPatchBody(params: {
  draft: GitHubFilterDraft;
  excludeActors: readonly string[];
  scopeMode: GitHubScopeMode;
  upgradeConfirmed: boolean;
  conditions?: readonly ConditionDraft[];
}):
  | {
      ok: true;
      body: {
        filter: ConditionFilter;
        upgrade_scope?: true;
      };
    }
  | { ok: false; error: string } {
  const built = serializeFilter(params.draft, params.excludeActors, params.conditions ?? []);
  if (!built.ok) return built;
  return {
    ok: true,
    body: {
      filter: built.filter,
      ...(isLegacyScope(params.scopeMode) && params.upgradeConfirmed ? { upgrade_scope: true as const } : {}),
    },
  };
}

export function buildGitHubPreviewRequest(params: {
  sourceId: string;
  draft: GitHubFilterDraft;
  excludeActors: readonly string[];
  scopeMode: GitHubScopeMode;
  subscriptionId?: string;
  upgradeConfirmed?: boolean;
  conditions?: readonly ConditionDraft[];
}): { ok: true; body: PreviewRequestBody } | { ok: false; error: string } {
  const sourceId = params.sourceId.trim();
  if (!sourceId) return { ok: false, error: "请选择要预览的 GitHub webhook Source" };
  const built = serializeFilter(params.draft, params.excludeActors, params.conditions ?? []);
  if (!built.ok) return built;
  const upgrade = isLegacyScope(params.scopeMode) && params.upgradeConfirmed === true;
  return {
    ok: true,
    body: {
      source_id: sourceId,
      filter: built.filter,
      ...(params.subscriptionId ? { subscription_id: params.subscriptionId } : {}),
      ...(upgrade ? { upgrade_scope: true as const } : {}),
    },
  };
}

function cloneConditionDrafts(conditions: readonly ConditionDraft[]): ConditionDraft[] {
  return conditions.map((condition) => ({
    field: condition.field,
    values: condition.values.map((value) => ({ ...value })),
  }));
}

export function convertDraftToRules(
  draft: GitHubFilterDraft,
  conditions: readonly ConditionDraft[],
): { ok: true; draft: GitHubFilterDraft } | { ok: false; error: string } {
  if (draft.mode === "rules") return { ok: true, draft };
  if (draft.mode === "all") {
    return {
      ok: false,
      error: "全部事件不能直接转换为事件规则；请先显式选择事件类型，避免把全部事件误当成某一条规则而放宽或收窄匹配。",
    };
  }
  const types = cleanTokens(draft.types);
  if (types.length === 0) {
    return {
      ok: false,
      error: "空选择不能直接转换为事件规则；请先选择至少一个事件类型，空选择不会被保存为全量匹配。",
    };
  }
  return {
    ok: true,
    draft: {
      mode: "rules",
      rules: types.map((type) => ({ type, conditions: cloneConditionDrafts(conditions) })),
    },
  };
}

export function collapseRulesToSingleDraft(
  rules: readonly GitHubRuleDraft[],
): { ok: true; draft: GitHubFilterDraft; conditions: ConditionDraft[] } | { ok: false; error: string } {
  if (rules.length === 0) {
    return { ok: false, error: "事件规则至少需要 1 条，无法转换为统一规则" };
  }
  if (rules.length === 1) {
    const only = rules[0]!;
    const type = typeof only.type === "string" ? only.type.trim() : "";
    return {
      ok: true,
      draft: { mode: "selected", types: type ? [type] : [] },
      conditions: cloneConditionDrafts(only.conditions),
    };
  }
  const types: string[] = [];
  let baselineConditions: ConditionDraft[] | null = null;
  let baselineKey: string | null = null;
  for (let i = 0; i < rules.length; i += 1) {
    const rule = rules[i]!;
    const label = `第 ${i + 1} 条规则`;
    const type = typeof rule.type === "string" ? rule.type.trim() : "";
    if (!type) {
      return {
        ok: false,
        error: `${label}缺少事件类型；请先选择事件类型，避免转换为统一规则时丢失规则。`,
      };
    }
    const serialized = serializeConditions(rule.conditions);
    if (!serialized.ok) {
      return {
        ok: false,
        error: `${label}的条件无效（${serialized.error}）；转换为统一规则会丢失或放宽条件匹配，已阻止。`,
      };
    }
    const key = JSON.stringify(serialized.conditions);
    if (baselineKey === null) {
      baselineKey = key;
      baselineConditions = rule.conditions;
    } else if (key !== baselineKey) {
      return {
        ok: false,
        error: "多条规则的事件条件不相同；转换为统一规则会丢失按规则区分的条件并放宽匹配，已阻止。请保留事件规则，或先让各条规则使用相同条件。",
      };
    }
    if (!types.includes(type)) types.push(type);
  }
  return {
    ok: true,
    draft: { mode: "selected", types },
    conditions: cloneConditionDrafts(baselineConditions ?? []),
  };
}

function formatConditionValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

export function formatConditionSummary(condition: {
  field?: unknown;
  operator?: unknown;
  values?: unknown;
}): string {
  const field = typeof condition.field === "string" ? condition.field : String(condition.field ?? "");
  const operator = typeof condition.operator === "string" ? condition.operator : "in";
  const values = Array.isArray(condition.values) ? condition.values.map(formatConditionValue) : [];
  return `${field} ${operator} ${values.join(", ")}`;
}

export const CONDITION_PREVIEW_REASON_LABEL = "事件摘要字段不满足条件";

export function describePreviewReason(reason: string): string {
  switch (reason) {
    case "legacy_scope":
      return "旧兼容作用域不允许此事件类型";
    case "type":
      return "事件类型未匹配任何规则";
    case "actor":
      return "作者在排除列表中";
    case "condition":
      return CONDITION_PREVIEW_REASON_LABEL;
    default:
      return reason;
  }
}
