export type GitHubScopeMode = "legacy_v1" | "legacy_v2" | "current";

export type SubscriptionFilterLike = {
  types?: string[];
  exclude_actors?: string[];
};

export type GitHubFilterDraft = {
  mode: "all" | "selected";
  types: string[];
};

export type PreviewRequestBody = {
  source_id: string;
  filter: { types?: string[]; exclude_actors?: string[] };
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

function serializeFilter(
  draft: GitHubFilterDraft,
  excludeActors: readonly string[],
): { ok: true; filter: { types: string[]; exclude_actors?: string[] } } | { ok: false; error: string } {
  const serialized = serializeGitHubDraft(draft);
  if (!serialized.ok) return serialized;
  const actors = normalizeActors(excludeActors);
  return {
    ok: true,
    filter: {
      types: serialized.types,
      ...(actors.length > 0 ? { exclude_actors: actors } : {}),
    },
  };
}

export function buildGitHubFilter(
  draft: GitHubFilterDraft,
  excludeActors: readonly string[],
): { ok: true; filter: { types: string[]; exclude_actors?: string[] } } | { ok: false; error: string } {
  return serializeFilter(draft, excludeActors);
}

export function buildGitHubPatchBody(params: {
  draft: GitHubFilterDraft;
  excludeActors: readonly string[];
  scopeMode: GitHubScopeMode;
  upgradeConfirmed: boolean;
}):
  | { ok: true; body: { filter: { types: string[]; exclude_actors?: string[] }; upgrade_scope?: true } }
  | { ok: false; error: string } {
  const built = serializeFilter(params.draft, params.excludeActors);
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
}): { ok: true; body: PreviewRequestBody } | { ok: false; error: string } {
  const sourceId = params.sourceId.trim();
  if (!sourceId) return { ok: false, error: "请选择要预览的 GitHub webhook Source" };
  const built = serializeFilter(params.draft, params.excludeActors);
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

export function describePreviewReason(reason: string): string {
  switch (reason) {
    case "legacy_scope":
      return "旧兼容作用域不允许此事件类型";
    case "type":
      return "事件类型未匹配筛选";
    case "actor":
      return "作者在排除列表中";
    default:
      return reason;
  }
}
