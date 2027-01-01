import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ApiProblemError } from "../src/lib/api.ts";
import {
  buildReplayPreviewRequest,
  createReplayIdempotencyKey,
  describeDuplicateCount,
  describeRawDownloadError,
  downloadRawEvent,
  eligibleReplaySubscriptions,
  evaluateReplayMatch,
  eventActionLabel,
  eventCategoryLabel,
  initialTargetedReplayState,
  isGitHubWebhookSource,
  listAllSourceSubscriptions,
  parseEventTypeParts,
  pendingReplayConfirmForEvent,
  rawEventFilename,
  replayFailureTitle,
  submitTargetedReplay,
  type ReplayDeliveryLike,
  type TargetedReplayState,
} from "../src/lib/github-history.ts";
import {
  EventHistoryFacts,
  EventPayloadPanel,
  RawEventDownloadPanel,
  SourceEventsHistory,
} from "../src/components/events/event-history.tsx";
import {
  EventDeliveriesPanel,
  EventReplayPanel,
  ReplayConfirmCard,
  buildReplaySubscriptionOptions,
} from "../src/components/events/event-replay.tsx";

describe("actual received event history", () => {
  test("parses observed GitHub category and action from the stored event type", () => {
    const pr = parseEventTypeParts("github.pull_request.synchronize");
    expect(pr).toEqual({ isGitHub: true, category: "pull_request", action: "synchronize" });
    expect(eventCategoryLabel(pr)).toBe("pull_request");
    expect(eventActionLabel(pr)).toBe("synchronize");

    const push = parseEventTypeParts("github.push");
    expect(push).toEqual({ isGitHub: true, category: "push", action: null });
    expect(eventCategoryLabel(push)).toBe("push");
    expect(eventActionLabel(push)).toBe("无 action");

    const generic = parseEventTypeParts("custom.event");
    expect(generic).toEqual({ isGitHub: false, category: "custom.event", action: null });
    expect(eventCategoryLabel(generic)).toBe("custom.event");
    expect(eventActionLabel(generic)).toBe("未知（非 GitHub 事件）");
  });

  test("shows duplicate counts and marks historical unknown counts explicitly", () => {
    expect(describeDuplicateCount(0)).toBe("0");
    expect(describeDuplicateCount(3)).toBe("3");
    expect(describeDuplicateCount(null)).toBe("未知（历史事件未记录）");
    expect(describeDuplicateCount(undefined)).toBe("未知（历史事件未记录）");
  });

  test("source history lists actual received category, action, duplicate count and unknown upstream hook category", () => {
    const html = renderToStaticMarkup(
      createElement(SourceEventsHistory, {
        items: [
          {
            id: "evt-1",
            type: "github.pull_request.synchronize",
            external_id: "delivery-1",
            subject: "PR #7",
            received_at: "2026-12-31T00:00:00Z",
            duplicate_count: 2,
          },
          {
            id: "evt-2",
            type: "github.push",
            external_id: "delivery-2",
            received_at: "2026-12-31T00:01:00Z",
            duplicate_count: null,
          },
          {
            id: "evt-3",
            type: "custom.event",
            external_id: "delivery-3",
            received_at: "2026-12-31T00:02:00Z",
            duplicate_count: 0,
          },
        ],
      }),
    );
    expect(html).toContain("实际收到");
    expect(html).toContain("非模拟匹配");
    expect(html).toContain("上游 Hook 注册类别：未知");
    expect(html).toContain("github.pull_request.synchronize");
    expect(html).toContain("类别：pull_request");
    expect(html).toContain("动作：synchronize");
    expect(html).toContain("重复次数：2");
    expect(html).toContain("类别：push");
    expect(html).toContain("动作：无 action");
    expect(html).toContain("重复次数：未知（历史事件未记录）");
    expect(html).toContain("类别：custom.event");
    expect(html).toContain("动作：未知（非 GitHub 事件）");
    expect(html).toContain("重复次数：0");
    expect(html).toContain("/events/evt-1");

    const loading = renderToStaticMarkup(createElement(SourceEventsHistory, { items: [], loading: true }));
    expect(loading).toContain("加载中");
    const empty = renderToStaticMarkup(createElement(SourceEventsHistory, { items: [] }));
    expect(empty).toContain("暂无事件记录");
  });

  test("event facts separate observed receipt, duplicate count, real deliveries and unknown upstream category", () => {
    const html = renderToStaticMarkup(
      createElement(EventHistoryFacts, {
        event: { id: "evt-1", type: "github.pull_request.edited", duplicate_count: 3 },
        source: { kind: "webhook", provider: "github" },
        deliveryCount: 2,
      }),
    );
    expect(html).toContain("实际收到类别：pull_request");
    expect(html).toContain("实际收到动作：edited");
    expect(html).toContain("重复次数：3");
    expect(html).toContain("上游 Hook 注册类别：未知");
    expect(html).toContain("真实投递记录：2 条");
    expect(html).toContain("不代表模拟匹配");
    expect(html).toContain("不代表下游");

    const unknown = renderToStaticMarkup(
      createElement(EventHistoryFacts, {
        event: { id: "evt-old", type: "github.release.published", duplicate_count: null },
        source: { kind: "webhook", provider: "github" },
        deliveryCount: null,
      }),
    );
    expect(unknown).toContain("重复次数：未知（历史事件未记录）");
    expect(unknown).toContain("真实投递记录：—");
  });
});

describe("raw event download", () => {
  test("raw download panel never fetches on render and exposes an explicit click-only control", () => {
    let fetched = false;
    const props = {
      source: { kind: "webhook", provider: "github" },
      eventId: "evt-raw-1",
      fetchRaw: async () => {
        fetched = true;
        return new Blob(["{}"], { type: "application/json" });
      },
    };
    const html = renderToStaticMarkup(createElement(RawEventDownloadPanel, props));
    expect(fetched).toBe(false);
    expect(html).toContain("下载原始请求体");
    expect(html).toContain("仅在点击后下载");
    expect(html).toContain("不会自动获取");
    expect(html).toContain("30 天");

    const generic = renderToStaticMarkup(
      createElement(RawEventDownloadPanel, {
        ...props,
        source: { kind: "webhook", provider: "generic" },
      }),
    );
    expect(generic).not.toContain("下载原始请求体");
    const watcher = renderToStaticMarkup(
      createElement(RawEventDownloadPanel, {
        ...props,
        source: { kind: "watcher", provider: "github" },
      }),
    );
    expect(watcher).not.toContain("下载原始请求体");
  });

  test("event payload tabs label normalized summary data and never call it the original payload", () => {
    const html = renderToStaticMarkup(
      createElement(EventPayloadPanel, {
        cloudJson: "{\"specversion\":\"1.0\"}",
        payloadJson: "{\"summary\":true}",
      }),
    );
    expect(html).toContain("标准化摘要");
    expect(html).toContain("非原始请求体");
    expect(html).toContain("不可信数据");
    expect(html).not.toContain("原始 Payload");
  });

  test("downloads the fetched blob with a stable filename and handles 404, 403 and network errors", async () => {
    expect(rawEventFilename("evt-raw-1")).toBe("event-evt-raw-1.json");

    const blob = new Blob(["{\"ok\":true}"], { type: "application/octet-stream" });
    const saved: Array<{ blob: Blob; filename: string }> = [];
    const ok = await downloadRawEvent({
      eventId: "evt-raw-1",
      fetchRaw: async () => blob,
      save: (b, filename) => saved.push({ blob: b, filename }),
    });
    expect(ok).toEqual({ ok: true, filename: "event-evt-raw-1.json" });
    expect(saved).toHaveLength(1);
    expect(saved[0]?.blob).toBe(blob);
    expect(saved[0]?.filename).toBe("event-evt-raw-1.json");

    let savedOnError = false;
    const notFound = await downloadRawEvent({
      eventId: "evt-old",
      fetchRaw: async () => {
        throw new ApiProblemError(404, { title: "Not Found", detail: "raw event body not found or expired" });
      },
      save: () => {
        savedOnError = true;
      },
    });
    expect(notFound.ok).toBe(false);
    if (!notFound.ok) {
      expect(notFound.error).toContain("不可用或已过期");
      expect(notFound.error).toContain("404");
    }
    expect(savedOnError).toBe(false);

    const forbidden = await downloadRawEvent({
      eventId: "evt-raw-1",
      fetchRaw: async () => {
        throw new ApiProblemError(403, { title: "Forbidden", detail: "administrator access is required" });
      },
      save: () => {},
    });
    expect(forbidden.ok).toBe(false);
    if (!forbidden.ok) expect(forbidden.error).toContain("管理员");

    const network = await downloadRawEvent({
      eventId: "evt-raw-1",
      fetchRaw: async () => {
        throw new TypeError("Failed to fetch");
      },
      save: () => {},
    });
    expect(network.ok).toBe(false);
    if (!network.ok) expect(network.error).toContain("网络错误");
    expect(describeRawDownloadError(new ApiProblemError(404, {}))).toContain("404");
  });
});

const githubWebhookSource = { id: "src-gh", name: "GitHub", kind: "webhook", provider: "github" };
const genericWebhookSource = { id: "src-gen", name: "Generic", kind: "webhook", provider: "generic" };
const watcherSource = { id: "src-watch", name: "Watcher", kind: "watcher", provider: "github" };

const activeSub = {
  id: "sub-1",
  source_id: "src-gh",
  consumer_id: "con-1",
  title: "PR watch",
  enabled: true,
  filter: { types: ["github.pull_request.*"], exclude_actors: ["dependabot[bot]"] },
};
const disabledSub = { ...activeSub, id: "sub-disabled", enabled: false };
const otherSourceSub = { ...activeSub, id: "sub-other", source_id: "src-other" };
const secondActiveSub = { id: "sub-2", source_id: "src-gh", consumer_id: "con-2", title: "All events", enabled: true, filter: {} };

function buttonTagFor(html: string, text: string): string | undefined {
  const tags = html.match(/<button\b[^>]*>[\s\S]*?<\/button>/g) ?? [];
  return tags.find((tag) => tag.includes(text));
}

function isDisabled(tag: string | undefined): boolean {
  return tag !== undefined && /\bdisabled(="")?/.test(tag);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("targeted event replay request and matching", () => {
  test("replay is limited to GitHub webhook sources and active same-source subscriptions", () => {
    expect(isGitHubWebhookSource(githubWebhookSource)).toBe(true);
    expect(isGitHubWebhookSource(genericWebhookSource)).toBe(false);
    expect(isGitHubWebhookSource(watcherSource)).toBe(false);
    expect(isGitHubWebhookSource(null)).toBe(false);
    // Active same-source subscriptions are eligible even when they never had a delivery.
    expect(eligibleReplaySubscriptions("src-gh", [activeSub, disabledSub, otherSourceSub, secondActiveSub])).toEqual([
      activeSub,
      secondActiveSub,
    ]);
  });

  test("replay preview request carries stored filter, subscription and explicit event_id", () => {
    const request = buildReplayPreviewRequest({ sourceId: "src-gh", eventId: "evt-1", subscription: activeSub });
    expect(request).toEqual({
      source_id: "src-gh",
      filter: { types: ["github.pull_request.*"], exclude_actors: ["dependabot[bot]"] },
      subscription_id: "sub-1",
      event_id: "evt-1",
    });
    expect(request.event_id).toBe("evt-1");
    // Mutating the request copy must not mutate the stored subscription filter.
    request.filter.types?.push("github.issue.opened");
    expect(activeSub.filter.types).toEqual(["github.pull_request.*"]);
    expect(
      buildReplayPreviewRequest({ sourceId: "src-gh", eventId: "evt-2", subscription: { id: "sub-all", filter: {} } }),
    ).toEqual({ source_id: "src-gh", filter: {}, subscription_id: "sub-all", event_id: "evt-2" });
  });

  test("evaluates only the selected event from the previewSubscription response", () => {
    const preview = {
      sample_size: 2,
      matched_count: 1,
      items: [
        { event_id: "other-event", type: "github.issue.opened", matched: true, reasons: [] },
        { event_id: "evt-1", type: "github.pull_request.labeled", matched: false, reasons: ["type", "actor"] },
      ],
    };
    const miss = evaluateReplayMatch(preview, "evt-1");
    expect(miss.matched).toBe(false);
    expect(miss.reasons).toEqual(["type", "actor"]);
    expect(miss.item?.event_id).toBe("evt-1");

    const hit = evaluateReplayMatch(
      {
        sample_size: 1,
        matched_count: 1,
        items: [{ event_id: "evt-1", type: "github.pull_request.opened", matched: true, reasons: [] }],
      },
      "evt-1",
    );
    expect(hit.matched).toBe(true);
    expect(hit.reasons).toEqual([]);

    expect(evaluateReplayMatch(preview, "missing-event").matched).toBe(false);
    expect(evaluateReplayMatch({ sample_size: 0, matched_count: 0, items: [] }, "evt-1").matched).toBe(false);
    expect(evaluateReplayMatch(null, "evt-1").matched).toBe(false);
  });

  test("replay subscription choices load every page so more than 100 subscriptions remain selectable", async () => {
    const firstPage = Array.from({ length: 100 }, (_, index) => ({ ...activeSub, id: `sub-${index + 1}` }));
    const pages = [
      { items: firstPage, next_cursor: "cursor-2" },
      { items: [{ ...activeSub, id: "sub-101" }, { ...activeSub, id: "sub-102", enabled: false }], next_cursor: undefined },
    ];
    const queries: Array<{ source_id: string; limit: number; cursor?: string }> = [];
    const all = await listAllSourceSubscriptions("src-gh", async (query) => {
      queries.push(query);
      return pages[queries.length - 1]!;
    }, 100);
    expect(queries).toEqual([
      { source_id: "src-gh", limit: 100 },
      { source_id: "src-gh", limit: 100, cursor: "cursor-2" },
    ]);
    expect(all).toHaveLength(102);
    expect(all[0]?.id).toBe("sub-1");
    expect(all[100]?.id).toBe("sub-101");
    const eligible = eligibleReplaySubscriptions("src-gh", all);
    expect(eligible).toHaveLength(101);
    expect(eligible.some((sub) => sub.id === "sub-101")).toBe(true);

    let repeatedCursorCalls = 0;
    await expect(
      listAllSourceSubscriptions("src-gh", async () => {
        repeatedCursorCalls += 1;
        return { items: [], next_cursor: "same-cursor" };
      }),
    ).rejects.toThrow("分页游标");
    expect(repeatedCursorCalls).toBe(2);
  });

  test("pending confirmation is scoped to its event and cannot leak to another event", () => {
    const legacyPending = { kind: "legacy" as const, eventId: "evt-1", deliveryId: "dlv-1" };
    const targetedPending = { kind: "targeted" as const, eventId: "evt-1", subscriptionId: "sub-1" };
    expect(pendingReplayConfirmForEvent(legacyPending, "evt-1")).toBe(legacyPending);
    expect(pendingReplayConfirmForEvent(legacyPending, "evt-2")).toBeNull();
    expect(pendingReplayConfirmForEvent(targetedPending, "evt-1")).toBe(targetedPending);
    expect(pendingReplayConfirmForEvent(targetedPending, "evt-2")).toBeNull();
    expect(pendingReplayConfirmForEvent(null, "evt-1")).toBeNull();
  });
});

describe("targeted replay idempotency state machine", () => {
  test("prevents overlapping submission, keeps the key on network retry, rotates on conflict and new target, and shows success without repeating", async () => {
    const generated = ["key-1", "key-2", "key-3", "key-4", "key-5"];
    let keyIndex = 0;
    const makeKey = () => generated[keyIndex++]!;
    expect(typeof createReplayIdempotencyKey()).toBe("string");
    expect(createReplayIdempotencyKey()).not.toBe(createReplayIdempotencyKey());

    const calls: Array<{ eventId: string; subscriptionId: string; idempotencyKey: string }> = [];
    let handler: (input: { eventId: string; subscriptionId: string }) => Promise<ReplayDeliveryLike> = async () => {
      throw new Error("handler not set");
    };
    const call = (input: { eventId: string; subscriptionId: string; idempotencyKey: string }) => {
      calls.push(input);
      return handler(input);
    };
    let current = initialTargetedReplayState();
    const onState = (next: TargetedReplayState) => {
      current = next;
    };

    const firstDeferred = deferred<ReplayDeliveryLike>();
    handler = () => firstDeferred.promise;
    const first = submitTargetedReplay({
      eventId: "evt-1",
      subscriptionId: "sub-1",
      state: current,
      call,
      makeKey,
      onState,
    });
    expect(current.status).toBe("submitting");
    expect(current.key).toBe("key-1");
    expect(calls).toHaveLength(1);

    // A second overlapping submission while in flight must not call the API again.
    const overlap = await submitTargetedReplay({
      eventId: "evt-1",
      subscriptionId: "sub-1",
      state: current,
      call,
      makeKey,
      onState,
    });
    expect(overlap.status).toBe("submitting");
    expect(calls).toHaveLength(1);

    // Network failure keeps the same key for an explicit user retry; no automatic retry happens.
    firstDeferred.reject(new TypeError("Failed to fetch"));
    const afterNetwork = await first;
    expect(afterNetwork.status).toBe("error");
    expect(afterNetwork.key).toBe("key-1");
    expect(afterNetwork.error?.status).toBe(0);
    expect(afterNetwork.error?.message).toContain("网络错误");
    expect(calls).toHaveLength(1);

    const retryDeferred = deferred<ReplayDeliveryLike>();
    handler = () => retryDeferred.promise;
    const retry = submitTargetedReplay({
      eventId: "evt-1",
      subscriptionId: "sub-1",
      state: current,
      call,
      makeKey,
      onState,
    });
    expect(calls).toHaveLength(2);
    expect(calls[1]?.idempotencyKey).toBe("key-1");
    retryDeferred.resolve({
      id: "delivery-success",
      status: "pending",
      subscription_id: "sub-1",
      consumer_id: "con-1",
      event_id: "evt-1",
    });
    const success = await retry;
    expect(success.status).toBe("success");
    expect(success.delivery?.id).toBe("delivery-success");

    // Submitting the same successful target again is blocked until the target changes.
    const repeat = await submitTargetedReplay({
      eventId: "evt-1",
      subscriptionId: "sub-1",
      state: current,
      call,
      makeKey,
      onState,
    });
    expect(repeat).toBe(success);
    expect(calls).toHaveLength(2);

    // A different subscription is a different target and receives a fresh key.
    handler = async (input) => ({
      id: "delivery-second",
      status: "pending",
      subscription_id: input.subscriptionId,
      consumer_id: "con-2",
      event_id: input.eventId,
    });
    const secondTarget = await submitTargetedReplay({
      eventId: "evt-1",
      subscriptionId: "sub-2",
      state: current,
      call,
      makeKey,
      onState,
    });
    expect(secondTarget.status).toBe("success");
    expect(calls).toHaveLength(3);
    expect(calls[2]?.idempotencyKey).toBe("key-2");
    expect(calls[2]?.subscriptionId).toBe("sub-2");

    // 409 conflict does not keep the key: an explicit retry uses a fresh key.
    keyIndex = 2;
    let conflictState = initialTargetedReplayState();
    const conflictOnState = (next: TargetedReplayState) => {
      conflictState = next;
    };
    handler = async () => {
      throw new ApiProblemError(409, { title: "Conflict", detail: "delivery is pending or leased" });
    };
    const conflict = await submitTargetedReplay({
      eventId: "evt-2",
      subscriptionId: "sub-1",
      state: conflictState,
      call,
      makeKey,
      onState: conflictOnState,
    });
    expect(conflict.status).toBe("error");
    expect(conflict.error?.status).toBe(409);
    expect(conflict.key).toBeNull();
    expect(replayFailureTitle(conflict.error)).toContain("回放冲突");
    handler = async (input) => ({
      id: "delivery-retry",
      status: "pending",
      subscription_id: input.subscriptionId,
      consumer_id: "con-1",
      event_id: input.eventId,
    });
    const afterConflict = await submitTargetedReplay({
      eventId: "evt-2",
      subscriptionId: "sub-1",
      state: conflictState,
      call,
      makeKey,
      onState: conflictOnState,
    });
    expect(afterConflict.status).toBe("success");
    expect(calls[calls.length - 1]?.idempotencyKey).toBe("key-4");

    // 5xx is ambiguous, so it keeps the key for a safe retry.
    keyIndex = 4;
    let serverState = initialTargetedReplayState();
    handler = async () => {
      throw new ApiProblemError(500, { title: "Server Error", detail: "storage temporarily unavailable" });
    };
    const serverError = await submitTargetedReplay({
      eventId: "evt-3",
      subscriptionId: "sub-1",
      state: serverState,
      call,
      makeKey,
      onState: (next) => {
        serverState = next;
      },
    });
    expect(serverError.status).toBe("error");
    expect(serverError.key).toBe("key-5");
    expect(replayFailureTitle(serverError.error)).toContain("未确认");
  });
});

describe("event replay UI", () => {
  test("only GitHub webhook sources show the replay panel and subscriptions are selectable even without deliveries", () => {
    const hidden = renderToStaticMarkup(
      createElement(EventReplayPanel, {
        source: genericWebhookSource,
        event: { id: "evt-1", type: "github.pull_request.opened" },
        subscriptions: [activeSub],
        selectedSubscriptionId: "",
        onSelectSubscription: () => {},
      }),
    );
    expect(hidden).not.toContain("手动回放");
    expect(hidden).not.toContain("确认回放");

    const html = renderToStaticMarkup(
      createElement(EventReplayPanel, {
        source: githubWebhookSource,
        event: { id: "evt-1", type: "github.pull_request.opened" },
        subscriptions: [activeSub, secondActiveSub],
        selectedSubscriptionId: "",
        onSelectSubscription: () => {},
      }),
    );
    expect(html).toContain("手动回放");
    expect(html).toContain("仅 GitHub webhook");
    expect(html).toContain("包括尚无投递记录的订阅");
    expect(html).toContain('id="replay-subscription"');
    expect(html).toContain("请选择订阅…");
    expect(buildReplaySubscriptionOptions([activeSub, secondActiveSub])).toEqual([
      { value: "", label: "请选择订阅…" },
      { value: "sub-1", label: "订阅 sub-1", meta: "Consumer con-1", keywords: "sub-1 con-1" },
      { value: "sub-2", label: "订阅 sub-2", meta: "Consumer con-2", keywords: "sub-2 con-2" },
    ]);
    const selectedHtml = renderToStaticMarkup(
      createElement(EventReplayPanel, {
        source: githubWebhookSource,
        event: { id: "evt-1", type: "github.pull_request.opened" },
        subscriptions: [activeSub, secondActiveSub],
        selectedSubscriptionId: "sub-1",
        onSelectSubscription: () => {},
      }),
    );
    expect(selectedHtml).toContain("订阅 sub-1");
    expect(selectedHtml).toContain("Consumer con-1");
    expect(html).toContain("请先选择一个订阅以检查匹配结果");
    const trigger = buttonTagFor(html, "回放到此订阅");
    expect(trigger).toBeDefined();
    expect(isDisabled(trigger)).toBe(true);
  });

  test("shows no active subscription state without enabling replay", () => {
    const html = renderToStaticMarkup(
      createElement(EventReplayPanel, {
        source: githubWebhookSource,
        event: { id: "evt-1", type: "github.pull_request.opened" },
        subscriptions: [],
        selectedSubscriptionId: "",
        onSelectSubscription: () => {},
      }),
    );
    expect(html).toContain("手动回放");
    expect(html).toContain("没有已启用的同源订阅");
    expect(isDisabled(buttonTagFor(html, "回放到此订阅"))).toBe(true);
  });

  test("unmatched preview explains exclusions and disables replay while a matched preview enables it", () => {
    const unmatched = renderToStaticMarkup(
      createElement(EventReplayPanel, {
        source: githubWebhookSource,
        event: { id: "evt-1", type: "github.pull_request.edited" },
        subscriptions: [activeSub],
        selectedSubscriptionId: "sub-1",
        onSelectSubscription: () => {},
        preview: {
          sample_size: 1,
          matched_count: 0,
          items: [
            {
              event_id: "evt-1",
              type: "github.pull_request.edited",
              matched: false,
              reasons: ["legacy_scope", "type", "actor"],
            },
          ],
        },
      }),
    );
    expect(unmatched).toContain("匹配结果（模拟，不创建投递）");
    expect(unmatched).toContain("未命中");
    expect(unmatched).toContain("旧兼容作用域不允许此事件类型");
    expect(unmatched).toContain("事件类型未匹配任何规则");
    expect(unmatched).toContain("作者在排除列表中");
    expect(isDisabled(buttonTagFor(unmatched, "回放到此订阅"))).toBe(true);

    const matched = renderToStaticMarkup(
      createElement(EventReplayPanel, {
        source: githubWebhookSource,
        event: { id: "evt-1", type: "github.pull_request.opened" },
        subscriptions: [activeSub],
        selectedSubscriptionId: "sub-1",
        onSelectSubscription: () => {},
        preview: {
          sample_size: 1,
          matched_count: 1,
          items: [{ event_id: "evt-1", type: "github.pull_request.opened", matched: true, reasons: [] }],
        },
      }),
    );
    expect(matched).toContain("命中");
    expect(matched).not.toContain("未命中：");
    expect(isDisabled(buttonTagFor(matched, "回放到此订阅"))).toBe(false);

    const loading = renderToStaticMarkup(
      createElement(EventReplayPanel, {
        source: githubWebhookSource,
        event: { id: "evt-1", type: "github.pull_request.opened" },
        subscriptions: [activeSub],
        selectedSubscriptionId: "sub-1",
        onSelectSubscription: () => {},
        previewLoading: true,
      }),
    );
    expect(loading).toContain("正在检查匹配结果");
    expect(isDisabled(buttonTagFor(loading, "回放到此订阅"))).toBe(true);
  });

  test("second confirmation shows event, subscription, match and duplicate warning; submitting disables repeat actions", () => {
    const confirm = renderToStaticMarkup(
      createElement(ReplayConfirmCard, {
        title: "确认手动回放",
        eventLabel: "事件 evt-1（github.pull_request.opened）",
        subscriptionLabel: "订阅 sub-1 · Consumer con-1",
        matchLabel: "匹配结果：命中（基于当前筛选与事件类型的模拟判断）",
        warning: "回放会把该事件重新投递给所选订阅，消费方可能再次处理并产生重复效果（例如重复创建卡片或重复通知）。",
        submitting: false,
        onCancel: () => {},
        onConfirm: () => {},
      }),
    );
    expect(confirm).toContain("确认手动回放");
    expect(confirm).toContain("事件 evt-1");
    expect(confirm).toContain("订阅 sub-1 · Consumer con-1");
    expect(confirm).toContain("匹配结果：命中");
    expect(confirm).toContain("重复效果");
    expect(confirm).toContain("卡片");
    expect(confirm).toContain("确认回放");
    expect(confirm).toContain("取消");
    expect(isDisabled(buttonTagFor(confirm, "确认回放"))).toBe(false);

    const submitting = renderToStaticMarkup(
      createElement(ReplayConfirmCard, {
        title: "确认手动回放",
        eventLabel: "事件 evt-1",
        subscriptionLabel: "订阅 sub-1",
        matchLabel: "匹配结果：命中",
        warning: "消费方可能再次处理并产生重复效果。",
        submitting: true,
        onCancel: () => {},
        onConfirm: () => {},
      }),
    );
    expect(submitting).toContain("正在提交回放");
    expect(isDisabled(buttonTagFor(submitting, "正在提交回放"))).toBe(true);
    expect(isDisabled(buttonTagFor(submitting, "取消"))).toBe(true);

    const panelConfirm = renderToStaticMarkup(
      createElement(EventReplayPanel, {
        source: githubWebhookSource,
        event: { id: "evt-1", type: "github.pull_request.opened" },
        subscriptions: [activeSub],
        selectedSubscriptionId: "sub-1",
        onSelectSubscription: () => {},
        preview: {
          sample_size: 1,
          matched_count: 1,
          items: [{ event_id: "evt-1", type: "github.pull_request.opened", matched: true, reasons: [] }],
        },
        confirmOpen: true,
        onRequestReplay: () => {},
        onCancelConfirm: () => {},
        onConfirmReplay: () => {},
      }),
    );
    expect(panelConfirm).toContain("确认手动回放");
    expect(panelConfirm).toContain("事件 evt-1（github.pull_request.opened）");
    expect(panelConfirm).toContain("订阅 sub-1 · Consumer con-1");
    expect(panelConfirm).toContain("重复效果");
    expect(isDisabled(buttonTagFor(panelConfirm, "回放到此订阅"))).toBe(true);
    const replayTrigger = panelConfirm.match(/<button\b[^>]*id="replay-subscription"[^>]*>/)?.[0];
    expect(isDisabled(replayTrigger)).toBe(true);
    expect(panelConfirm).toContain("订阅 sub-1");
    expect(panelConfirm).toContain("Consumer con-1");
  });

  test("success shows the delivery id without claiming downstream card creation; conflict and network error are plain states", () => {
    const baseProps = {
      source: githubWebhookSource,
      event: { id: "evt-1", type: "github.pull_request.opened" },
      subscriptions: [activeSub],
      selectedSubscriptionId: "sub-1",
      onSelectSubscription: () => {},
      preview: {
        sample_size: 1,
        matched_count: 1,
        items: [{ event_id: "evt-1", type: "github.pull_request.opened", matched: true, reasons: [] }],
      },
      onRequestReplay: () => {},
    };
    const successHtml = renderToStaticMarkup(
      createElement(EventReplayPanel, {
        ...baseProps,
        replayState: {
          target: { eventId: "evt-1", subscriptionId: "sub-1" },
          key: "key-success",
          status: "success",
          delivery: {
            id: "delivery-12345678-aaaa",
            status: "pending",
            subscription_id: "sub-1",
            consumer_id: "con-1",
            event_id: "evt-1",
          },
          error: null,
        },
      }),
    );
    expect(successHtml).toContain("投递 ID：delivery-12345678-aaaa");
    expect(successHtml).toContain("pending");
    expect(successHtml).toContain("不代表消费方已处理");
    expect(successHtml).toContain("卡片创建");
    expect(successHtml).not.toContain("卡片已创建");
    expect(isDisabled(buttonTagFor(successHtml, "该订阅已回放"))).toBe(true);

    const conflictHtml = renderToStaticMarkup(
      createElement(EventReplayPanel, {
        ...baseProps,
        replayState: {
          target: { eventId: "evt-1", subscriptionId: "sub-1" },
          key: null,
          status: "error",
          delivery: null,
          error: { status: 409, message: "delivery is pending or leased" },
        },
      }),
    );
    expect(conflictHtml).toContain("回放冲突（409）");
    expect(conflictHtml).toContain("delivery is pending or leased");
    expect(conflictHtml).not.toContain("投递 ID：");
    expect(isDisabled(buttonTagFor(conflictHtml, "重新回放"))).toBe(false);

    const networkHtml = renderToStaticMarkup(
      createElement(EventReplayPanel, {
        ...baseProps,
        replayState: {
          target: { eventId: "evt-1", subscriptionId: "sub-1" },
          key: "key-net-1",
          status: "error",
          delivery: null,
          error: { status: 0, message: "网络错误：未能确认回放结果，请重试（重试将复用同一幂等键）。" },
        },
      }),
    );
    expect(networkHtml).toContain("回放结果未确认");
    expect(networkHtml).toContain("网络错误");
    expect(networkHtml).toContain("已保留同一幂等键");
    const retryButton = buttonTagFor(networkHtml, "重试回放（复用幂等键）");
    expect(retryButton).toBeDefined();
    expect(isDisabled(retryButton)).toBe(false);
  });

  test("legacy delivery replay remains available but adjacent replay buttons are locked while a confirmation is pending", () => {
    const deliveries = [
      {
        id: "dlv-leased-1",
        subscription_id: "sub-1",
        consumer_id: "con-1",
        event_id: "evt-1",
        status: "leased",
        attempt_count: 1,
        max_attempts: 3,
        next_attempt_at: "2026-12-31T00:00:00Z",
        created_at: "2026-12-31T00:00:00Z",
        updated_at: "2026-12-31T00:00:00Z",
      },
      {
        id: "dlv-dead-2",
        subscription_id: "sub-1",
        consumer_id: "con-1",
        event_id: "evt-1",
        status: "dead_letter",
        attempt_count: 3,
        max_attempts: 3,
        next_attempt_at: "2026-12-31T00:00:00Z",
        created_at: "2026-12-31T00:00:00Z",
        updated_at: "2026-12-31T00:00:00Z",
      },
    ];
    const html = renderToStaticMarkup(
      createElement(EventDeliveriesPanel, {
        deliveries,
        onRequestLegacyReplay: () => {},
      }),
    );
    expect(html).toContain("真实投递记录");
    expect(html).toContain("非模拟匹配");
    expect(html).toContain("dlv-leased-1");
    expect(html).toContain("dlv-dead-2");
    expect(isDisabled(buttonTagFor(html, "回放投递 dlv-leased-1"))).toBe(true);
    const deadButton = buttonTagFor(html, "回放投递 dlv-dead-2");
    expect(deadButton).toContain("Replay");
    expect(isDisabled(deadButton)).toBe(false);

    const locked = renderToStaticMarkup(
      createElement(EventDeliveriesPanel, {
        deliveries,
        locked: true,
        onRequestLegacyReplay: () => {},
      }),
    );
    expect(isDisabled(buttonTagFor(locked, "回放投递 dlv-dead-2"))).toBe(true);

    const empty = renderToStaticMarkup(createElement(EventDeliveriesPanel, { deliveries: [] }));
    expect(empty).toContain("尚无真实投递记录");
    expect(empty).toContain("手动回放");
  });
});
