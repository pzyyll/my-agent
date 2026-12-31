import type { SubscriptionCondition } from "@event-center/sdk/generated";

export type GitHubScopeMode = "legacy_v1" | "legacy_v2" | "current";

export type SubscriptionFilterLike = {
  types?: string[];
  exclude_actors?: string[];
  conditions?: unknown;
};

type ConditionValue = SubscriptionCondition["values"][number];

export type ConditionFilter = {
  types?: string[];
  exclude_actors?: string[];
  conditions?: SubscriptionCondition[];
};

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

export type GitHubFilterDraft = {
  mode: "all" | "selected";
  types: string[];
};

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
  return { mode: "selected", types: ["github.issue.opened", "github.pull_request.*"] };
}

function cleanTokens(types: readonly string[] | undefined): string[] {
  if (!types) return [];
  return types.map((t) => t.trim()).filter(Boolean);
}

export function draftFromGitHubFilter(
  filter: SubscriptionFilterLike | null | undefined,
  scopeMode: GitHubScopeMode = "current",
): GitHubFilterDraft {
  const types = cleanTokens(filter?.types);
  if (types.length === 0) return { mode: "all", types: [] };
  // In the current scope "*" is equivalent to all events. In legacy scopes "*" is an inert exact token.
  if (scopeMode === "current" && types.length === 1 && types[0] === "*") {
    return { mode: "all", types: ["*"] };
  }
  return { mode: "selected", types };
}

export function setSelectionMode(draft: GitHubFilterDraft, mode: GitHubFilterDraft["mode"]): GitHubFilterDraft {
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
): { ok: true; types: string[] } | { ok: false; error: string } {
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
  if (!draft.types.includes(token)) return draft;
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

function serializeFilter(
  draft: GitHubFilterDraft,
  excludeActors: readonly string[],
  conditions: readonly ConditionDraft[] = [],
): {
  ok: true;
  filter: { types: string[]; exclude_actors?: string[]; conditions?: SubscriptionCondition[] };
} | { ok: false; error: string } {
  const serialized = serializeGitHubDraft(draft);
  if (!serialized.ok) return serialized;
  const serializedConditions = serializeConditions(conditions);
  if (!serializedConditions.ok) return serializedConditions;
  const actors = normalizeActors(excludeActors);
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
): {
  ok: true;
  filter: { types: string[]; exclude_actors?: string[]; conditions?: SubscriptionCondition[] };
} | { ok: false; error: string } {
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
        filter: { types: string[]; exclude_actors?: string[]; conditions?: SubscriptionCondition[] };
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

export const CONDITION_PREVIEW_REASON_LABEL = "事件摘要字段不满足条件";

export function describePreviewReason(reason: string): string {
  switch (reason) {
    case "legacy_scope":
      return "旧兼容作用域不允许此事件类型";
    case "type":
      return "事件类型未匹配筛选";
    case "actor":
      return "作者在排除列表中";
    case "condition":
      return CONDITION_PREVIEW_REASON_LABEL;
    default:
      return reason;
  }
}
