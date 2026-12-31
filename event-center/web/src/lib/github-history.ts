import type { SubscriptionCondition } from "@event-center/sdk/generated";
import type { SubscriptionFilterLike, SubscriptionPreview, SubscriptionRule } from "./github-event-selection.ts";
import { ApiProblemError, errorMessage } from "./api.ts";

// ---- Observed history presentation ----

export type EventTypeParts = {
  isGitHub: boolean;
  category: string;
  action: string | null;
};

export function parseEventTypeParts(type: string): EventTypeParts {
  const trimmed = type.trim();
  if (trimmed.startsWith("github.")) {
    const rest = trimmed.slice("github.".length);
    const dot = rest.indexOf(".");
    if (dot === -1) return { isGitHub: true, category: rest, action: null };
    return {
      isGitHub: true,
      category: rest.slice(0, dot),
      action: rest.slice(dot + 1),
    };
  }
  return { isGitHub: false, category: trimmed, action: null };
}

export function eventCategoryLabel(parts: EventTypeParts): string {
  return parts.category || "未知";
}

export function eventActionLabel(parts: EventTypeParts): string {
  if (!parts.isGitHub) return "未知（非 GitHub 事件）";
  return parts.action ?? "无 action";
}

export function describeDuplicateCount(count: number | null | undefined): string {
  if (count === null || count === undefined) return "未知（历史事件未记录）";
  return String(count);
}

// ---- Raw body download ----

export function rawEventFilename(eventId: string): string {
  const safe = eventId.replace(/[^a-zA-Z0-9._-]/g, "_");
  return `event-${safe}.json`;
}

export function describeRawDownloadError(error: unknown): string {
  if (error instanceof ApiProblemError) {
    if (error.status === 404) {
      return "原始请求体不可用或已过期（HTTP 404）。原始请求体仅按接收时间保留 30 天；旧事件或非 GitHub 事件没有原始数据，事件摘要仍可查看。";
    }
    if (error.status === 403) {
      return "无权下载原始请求体（HTTP 403）：仅管理员可以读取原始请求体。";
    }
    if (error.status === 401) {
      return "请重新登录后再下载原始请求体（HTTP 401）。";
    }
    if (error.status === 0) {
      return `网络错误，未能下载原始请求体：${errorMessage(error)}。请稍后重试。`;
    }
    return `下载原始请求体失败（HTTP ${error.status}）：${errorMessage(error)}`;
  }
  return `网络错误，未能下载原始请求体：${errorMessage(error)}。请稍后重试。`;
}

function saveBlobInBrowser(blob: Blob, filename: string): void {
  if (typeof document === "undefined" || typeof URL === "undefined") return;
  const url = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    anchor.rel = "noopener";
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function downloadRawEvent(params: {
  eventId: string;
  fetchRaw: (eventId: string) => Promise<Blob | string>;
  save?: (blob: Blob, filename: string) => void;
}): Promise<{ ok: true; filename: string } | { ok: false; error: string }> {
  try {
    const raw = await params.fetchRaw(params.eventId);
    const blob = typeof raw === "string" ? new Blob([raw], { type: "application/json" }) : raw;
    const filename = rawEventFilename(params.eventId);
    (params.save ?? saveBlobInBrowser)(blob, filename);
    return { ok: true, filename };
  } catch (err) {
    return { ok: false, error: describeRawDownloadError(err) };
  }
}

// ---- Targeted replay ----

export type ReplaySourceLike = { kind?: string; provider?: string } | null | undefined;

export type ReplaySubscriptionLike = {
  id: string;
  source_id: string;
  consumer_id: string;
  enabled: boolean;
  filter: SubscriptionFilterLike;
};

export type ReplayEventLike = { id: string; type: string };

export type ReplayDeliveryLike = {
  id: string;
  status: string;
  subscription_id: string;
  consumer_id?: string;
  event_id: string;
};

export function isGitHubWebhookSource(source: ReplaySourceLike): boolean {
  return source?.kind === "webhook" && source?.provider === "github";
}

export function eligibleReplaySubscriptions<T extends ReplaySubscriptionLike>(
  sourceId: string,
  subscriptions: readonly T[],
): T[] {
  return subscriptions.filter((sub) => sub.enabled && sub.source_id === sourceId);
}

export type SubscriptionPage<T> = { items: T[]; next_cursor?: string };

export async function listAllSourceSubscriptions<T extends ReplaySubscriptionLike>(
  sourceId: string,
  fetchPage: (query: { source_id: string; limit: number; cursor?: string }) => Promise<SubscriptionPage<T>>,
  limit = 100,
): Promise<T[]> {
  const items: T[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const page = await fetchPage({
      source_id: sourceId,
      limit,
      ...(cursor !== undefined ? { cursor } : {}),
    });
    items.push(...page.items);
    if (!page.next_cursor) return items;
    if (seenCursors.has(page.next_cursor)) {
      throw new Error("订阅列表分页游标重复，无法加载完整订阅列表");
    }
    seenCursors.add(page.next_cursor);
    cursor = page.next_cursor;
  }
}

export type PendingReplayConfirm =
  | { kind: "targeted"; eventId: string; subscriptionId: string }
  | { kind: "legacy"; eventId: string; deliveryId: string };

export function pendingReplayConfirmForEvent<T extends { eventId: string }>(
  pending: T | null | undefined,
  eventId: string,
): T | null {
  return pending && pending.eventId === eventId ? pending : null;
}

export type ReplayPreviewRequestBody = {
  source_id: string;
  filter: { types?: string[]; exclude_actors?: string[]; conditions?: SubscriptionCondition[]; rules?: SubscriptionRule[] };
  subscription_id: string;
  event_id: string;
};

const INVALID_REPLAY_CONDITION: SubscriptionCondition = { field: "", operator: "in", values: [] };

function cloneReplayConditions(raw: unknown): SubscriptionCondition[] {
  if (!Array.isArray(raw)) return [{ ...INVALID_REPLAY_CONDITION, values: [] }];
  return raw.map((entry) => {
    if (typeof entry !== "object" || entry === null) {
      return { ...INVALID_REPLAY_CONDITION, values: [] };
    }
    const condition = entry as SubscriptionCondition;
    return {
      ...condition,
      values: Array.isArray(condition.values) ? [...condition.values] : [],
    };
  });
}

export function buildReplayPreviewRequest(params: {
  sourceId: string;
  eventId: string;
  subscription: { id: string; filter: SubscriptionFilterLike };
}): ReplayPreviewRequestBody {
  const filter: ReplayPreviewRequestBody["filter"] = {};
  if (params.subscription.filter.types !== undefined) {
    filter.types = [...params.subscription.filter.types];
  }
  if (params.subscription.filter.exclude_actors !== undefined) {
    filter.exclude_actors = [...params.subscription.filter.exclude_actors];
  }
  const rawConditions = params.subscription.filter.conditions;
  if (rawConditions !== undefined) {
    filter.conditions = cloneReplayConditions(rawConditions);
  }
  const rawRules = params.subscription.filter.rules;
  if (rawRules !== undefined) {
    // Malformed stored rules must stay rejected by the server, never widen to all events.
    filter.rules = Array.isArray(rawRules)
      ? rawRules.map((entry) => {
          if (typeof entry !== "object" || entry === null) return { type: "" };
          const rule = entry as { type?: unknown; conditions?: unknown };
          const copied: SubscriptionRule = {
            type: typeof rule.type === "string" ? rule.type : "",
          };
          if (rule.conditions !== undefined) {
            copied.conditions = cloneReplayConditions(rule.conditions);
          }
          return copied;
        })
      : [];
  }
  return {
    source_id: params.sourceId,
    filter,
    subscription_id: params.subscription.id,
    event_id: params.eventId,
  };
}

export type ReplayMatchEvaluation = {
  item: SubscriptionPreview["items"][number] | null;
  matched: boolean;
  reasons: string[];
};

export function evaluateReplayMatch(
  preview: SubscriptionPreview | null | undefined,
  eventId: string,
): ReplayMatchEvaluation {
  if (!preview) return { item: null, matched: false, reasons: [] };
  const item = preview.items.find((entry) => entry.event_id === eventId) ?? null;
  if (!item) return { item: null, matched: false, reasons: [] };
  return { item, matched: item.matched === true, reasons: [...item.reasons] };
}

export type ReplayFailure = { status: number; message: string };

export type TargetedReplayState = {
  target: { eventId: string; subscriptionId: string } | null;
  key: string | null;
  status: "idle" | "submitting" | "success" | "error";
  delivery: ReplayDeliveryLike | null;
  error: ReplayFailure | null;
};

export function initialTargetedReplayState(): TargetedReplayState {
  return { target: null, key: null, status: "idle", delivery: null, error: null };
}

export function createReplayIdempotencyKey(): string {
  const cryptoApi = globalThis.crypto as Crypto | undefined;
  if (cryptoApi && typeof cryptoApi.randomUUID === "function") {
    return cryptoApi.randomUUID();
  }
  return `replay-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

export function classifyReplayError(err: unknown): ReplayFailure {
  if (err instanceof ApiProblemError) {
    const detail = err.problem.detail || err.problem.title || `HTTP ${err.status}`;
    if (err.status === 0) {
      return {
        status: 0,
        message: "网络错误：未能确认回放结果，请重试（重试将复用同一幂等键）。",
      };
    }
    return { status: err.status, message: detail };
  }
  if (err instanceof Error) {
    return {
      status: 0,
      message: "网络错误：未能确认回放结果，请重试（重试将复用同一幂等键）。",
    };
  }
  return {
    status: 0,
    message: "网络错误：未能确认回放结果，请重试（重试将复用同一幂等键）。",
  };
}

export function shouldRetainReplayKeyAfterError(status: number): boolean {
  return status === 0 || status >= 500;
}

export function replayFailureTitle(failure: ReplayFailure | null): string {
  if (!failure) return "";
  if (failure.status === 409) return "回放冲突（409）";
  if (failure.status === 404) return "未找到事件或订阅（404）";
  if (failure.status === 403) return "无权回放（403）";
  if (failure.status === 400) return "请求无效（400）";
  if (failure.status === 0 || failure.status >= 500) return "回放结果未确认";
  return `回放失败（${failure.status}）`;
}

export async function submitTargetedReplay(params: {
  eventId: string;
  subscriptionId: string;
  state: TargetedReplayState;
  call: (input: { eventId: string; subscriptionId: string; idempotencyKey: string }) => Promise<ReplayDeliveryLike>;
  makeKey?: () => string;
  onState?: (state: TargetedReplayState) => void;
}): Promise<TargetedReplayState> {
  const { eventId, subscriptionId, state, call } = params;
  const makeKey = params.makeKey ?? createReplayIdempotencyKey;
  const sameTarget =
    state.target?.eventId === eventId && state.target?.subscriptionId === subscriptionId;
  if (state.status === "submitting") return state;
  if (sameTarget && state.status === "success") return state;

  const key = sameTarget && state.key ? state.key : makeKey();
  const target = { eventId, subscriptionId };
  let next: TargetedReplayState = { target, key, status: "submitting", delivery: null, error: null };
  params.onState?.(next);
  try {
    const delivery = await call({ eventId, subscriptionId, idempotencyKey: key });
    next = { target, key, status: "success", delivery, error: null };
  } catch (err) {
    const failure = classifyReplayError(err);
    next = {
      target,
      key: shouldRetainReplayKeyAfterError(failure.status) ? key : null,
      status: "error",
      delivery: null,
      error: failure,
    };
  }
  params.onState?.(next);
  return next;
}
