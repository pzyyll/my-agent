import { RotateCw } from "lucide-react";
import { describePreviewReason, type SubscriptionPreview } from "../../lib/github-event-selection.ts";
import {
  evaluateReplayMatch,
  initialTargetedReplayState,
  isGitHubWebhookSource,
  replayFailureTitle,
  type ReplayEventLike,
  type ReplaySourceLike,
  type ReplaySubscriptionLike,
  type TargetedReplayState,
} from "../../lib/github-history.ts";
import { formatTime } from "../../lib/format.ts";
import { ProblemAlert, Select, StatusBadge, type SelectOption } from "../ui/primitives.tsx";

export function buildReplaySubscriptionOptions(
  subscriptions: readonly ReplaySubscriptionLike[],
): SelectOption<string>[] {
  return [
    { value: "", label: "请选择订阅…" },
    ...subscriptions.map((sub) => ({
      value: sub.id,
      label: `订阅 ${sub.id}`,
      meta: `Consumer ${sub.consumer_id}`,
      keywords: `${sub.id} ${sub.consumer_id}`,
    })),
  ];
}

export function ReplayConfirmCard({
  title,
  eventLabel,
  subscriptionLabel,
  matchLabel,
  warning,
  submitting,
  confirmLabel = "确认回放",
  cancelLabel = "取消",
  onCancel,
  onConfirm,
}: {
  title: string;
  eventLabel: string;
  subscriptionLabel: string;
  matchLabel?: string;
  warning: string;
  submitting: boolean;
  confirmLabel?: string;
  cancelLabel?: string;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <section
      role="alertdialog"
      aria-label={title}
      className="ec-card-soft p-3.5 space-y-2.5 border-[var(--color-border-strong)]"
    >
      <h4 className="text-xs font-bold">{title}</h4>
      <div className="space-y-1 text-xs">
        <div className="font-mono-code break-all">{eventLabel}</div>
        <div className="font-mono-code break-all">{subscriptionLabel}</div>
        {matchLabel && <div>{matchLabel}</div>}
      </div>
      <div className="ec-alert ec-alert-warning-dashed">
        <span className="text-xs leading-relaxed">{warning}</span>
      </div>
      <div className="flex justify-end gap-2">
        <button type="button" className="ec-btn ec-btn-sm" disabled={submitting} onClick={onCancel}>
          {cancelLabel}
        </button>
        <button
          type="button"
          className="ec-btn ec-btn-primary ec-btn-sm"
          disabled={submitting}
          onClick={onConfirm}
        >
          {submitting ? "正在提交回放…" : confirmLabel}
        </button>
      </div>
    </section>
  );
}

export function EventReplayPanel({
  source,
  event,
  subscriptions,
  selectedSubscriptionId,
  onSelectSubscription,
  preview,
  previewLoading,
  previewError,
  onDismissPreviewError,
  replayState,
  confirmOpen,
  locked,
  onRequestReplay,
  onCancelConfirm,
  onConfirmReplay,
}: {
  source: ReplaySourceLike;
  event: ReplayEventLike;
  subscriptions: readonly ReplaySubscriptionLike[];
  selectedSubscriptionId: string;
  onSelectSubscription: (id: string) => void;
  preview?: SubscriptionPreview | null;
  previewLoading?: boolean;
  previewError?: unknown;
  onDismissPreviewError?: () => void;
  replayState?: TargetedReplayState;
  confirmOpen?: boolean;
  locked?: boolean;
  onRequestReplay?: () => void;
  onCancelConfirm?: () => void;
  onConfirmReplay?: () => void;
}) {
  if (!isGitHubWebhookSource(source)) return null;

  const state = replayState ?? initialTargetedReplayState();
  const selected = subscriptions.find((sub) => sub.id === selectedSubscriptionId) ?? null;
  const match = evaluateReplayMatch(preview, event.id);
  const submitting = state.status === "submitting";
  const sameTarget =
    selectedSubscriptionId !== "" &&
    state.target?.eventId === event.id &&
    state.target?.subscriptionId === selectedSubscriptionId;
  const succeeded = sameTarget && state.status === "success";
  const failed = sameTarget && state.status === "error";
  const retainedKeyRetry = failed && state.key !== null;
  const triggerDisabled =
    Boolean(locked) ||
    submitting ||
    Boolean(confirmOpen) ||
    succeeded ||
    previewLoading === true ||
    selected === null ||
    !match.matched;
  const triggerLabel = submitting
    ? "正在提交回放…"
    : succeeded
      ? "该订阅已回放"
      : retainedKeyRetry
        ? "重试回放（复用幂等键）"
        : failed
          ? "重新回放"
          : "回放到此订阅";

  return (
    <section aria-label="手动回放" className="ec-card p-4 space-y-3">
      <div className="space-y-1">
        <h3 className="text-sm font-bold">手动回放（仅 GitHub webhook）</h3>
        <p className="text-xs leading-relaxed text-[var(--color-muted)]">
          仅将已存储事件手动回放到所选同源启用订阅（包括尚无投递记录的订阅）。不会自动回放、不会重新入库，也不会回放给其他订阅；重复提交可能让消费方再次处理并产生重复效果（例如重复创建卡片）。
        </p>
      </div>

      {subscriptions.length === 0 && (
        <div className="ec-alert ec-alert-warning-dashed">
          <span className="text-xs">该来源没有已启用的同源订阅，无法手动回放。</span>
        </div>
      )}

      <div>
        <label className="text-xs font-bold block mb-1" htmlFor="replay-subscription">
          选择同源启用订阅
        </label>
        <Select
          id="replay-subscription"
          value={selectedSubscriptionId}
          disabled={Boolean(locked) || Boolean(confirmOpen) || submitting || subscriptions.length === 0}
          onValueChange={onSelectSubscription}
          options={buildReplaySubscriptionOptions(subscriptions)}
          searchable={subscriptions.length > 8}
          searchPlaceholder="搜索订阅或 Consumer…"
        />
      </div>

      <div className="ec-card-soft p-3 space-y-2">
        <div className="text-xs font-bold">匹配结果（模拟，不创建投递）</div>
        <p className="text-xs leading-relaxed text-[var(--color-muted)]">
          使用预览接口（previewSubscription）针对当前事件（event_id）与所选订阅的当前筛选重新计算；仅用于判断该事件当前是否可回放，不代表历史筛选决定。
        </p>
        {selected === null ? (
          <p className="text-xs text-[var(--color-muted)]">请先选择一个订阅以检查匹配结果。</p>
        ) : previewLoading ? (
          <p className="text-xs text-[var(--color-muted)]">正在检查匹配结果…</p>
        ) : previewError ? (
          <ProblemAlert error={previewError} onDismiss={onDismissPreviewError} />
        ) : preview ? (
          match.item ? (
            match.matched ? (
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="ec-badge ec-badge-success">命中</span>
                <span>该事件符合所选订阅当前的筛选规则。</span>
              </div>
            ) : (
              <div className="space-y-1 text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="ec-badge ec-badge-soft">未命中</span>
                  <span>该事件不符合所选订阅当前的筛选规则，无法回放。</span>
                </div>
                <div className="text-[var(--color-muted)]">
                  排除原因：
                  {match.reasons.length > 0
                    ? match.reasons.map(describePreviewReason).join("；")
                    : "未返回原因"}
                </div>
              </div>
            )
          ) : (
            <p className="text-xs text-[var(--color-muted)]">
              未返回该事件的匹配结果，无法回放。请重新选择订阅后再试。
            </p>
          )
        ) : (
          <p className="text-xs text-[var(--color-muted)]">选择订阅后将显示匹配结果。</p>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          className="ec-btn ec-btn-primary ec-btn-sm"
          disabled={triggerDisabled}
          onClick={() => onRequestReplay?.()}
        >
          {triggerLabel}
        </button>
        {failed && !confirmOpen && (
          <span className="text-xs text-[var(--color-muted)]">需要再次点击并确认后才会重试。</span>
        )}
      </div>

      {succeeded && state.delivery && (
        <div role="status" className="ec-card-soft p-3 space-y-1">
          <div className="text-xs font-bold">回放已提交（投递记录已创建或重置）</div>
          <div className="text-xs font-mono-code break-all">投递 ID：{state.delivery.id}</div>
          <div className="text-xs leading-relaxed text-[var(--color-muted)]">
            投递状态：{state.delivery.status} · 仅表示 Event Center 投递记录，不代表消费方已处理或产生下游效果（例如卡片创建）。
          </div>
        </div>
      )}

      {failed && state.error && (
        <div role="alert" className="ec-alert ec-alert-error-soft">
          <div className="space-y-1 text-xs leading-relaxed">
            <div className="font-bold">{replayFailureTitle(state.error)}</div>
            <div className="break-words">{state.error.message}</div>
            {state.key && (
              <div>已保留同一幂等键用于重试；请使用同一幂等键重试，避免重复回放。</div>
            )}
          </div>
        </div>
      )}

      {confirmOpen && selected && match.matched && (
        <ReplayConfirmCard
          title="确认手动回放"
          eventLabel={`事件 ${event.id}（${event.type}）`}
          subscriptionLabel={`订阅 ${selected.id} · Consumer ${selected.consumer_id}`}
          matchLabel="匹配结果：命中（基于当前筛选与事件类型的模拟判断）"
          warning="回放会把该事件重新投递给所选订阅，消费方可能再次处理并产生重复效果（例如重复创建卡片或重复通知）。仅影响该订阅，不保证下游自动化结果；不会重新入库或修改历史事件。"
          submitting={submitting}
          onCancel={() => onCancelConfirm?.()}
          onConfirm={() => onConfirmReplay?.()}
        />
      )}
    </section>
  );
}

export type LegacyDeliveryLike = {
  id: string;
  subscription_id: string;
  consumer_id: string;
  event_id: string;
  status: string;
  attempt_count: number;
  max_attempts: number;
  next_attempt_at: string;
  last_error?: string | null;
};

export function EventDeliveriesPanel({
  deliveries,
  loading,
  locked,
  pendingReplayDeliveryId,
  onRequestLegacyReplay,
}: {
  deliveries: readonly LegacyDeliveryLike[];
  loading?: boolean;
  locked?: boolean;
  pendingReplayDeliveryId?: string | null;
  onRequestLegacyReplay?: (deliveryId: string) => void;
}) {
  return (
    <section aria-label="真实投递记录" className="ec-card p-5 space-y-3">
      <div className="flex items-start justify-between gap-2">
        <div className="space-y-1">
          <h2 className="text-sm font-bold">真实投递记录（非模拟匹配）</h2>
          <p className="text-xs leading-relaxed text-[var(--color-muted)]">
            以下为实际分发产生的投递记录，仅表示 Event Center 的投递状态，不代表下游执行成功或卡片创建。旧投递可通过既有 Replay 接口重新入队，同样需要二次确认。
          </p>
        </div>
        <span className="ec-badge ec-badge-neutral tabular-nums">{deliveries.length}</span>
      </div>
      <div className="space-y-3">
        {deliveries.length === 0 ? (
          <div className="text-xs text-[var(--color-muted)] py-6 text-center leading-relaxed">
            {loading
              ? "加载中…"
              : "尚无真实投递记录。该事件可能从未命中订阅；GitHub webhook 来源可在“手动回放”中选择订阅并确认回放。"}
          </div>
        ) : (
          deliveries.map((delivery) => (
            <div key={delivery.id} className="ec-card-soft p-3.5 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono-code text-xs font-bold break-all">{delivery.id}</span>
                <StatusBadge status={delivery.status} />
              </div>
              <div className="text-xs text-[var(--color-muted)] flex flex-wrap justify-between gap-2">
                <span>
                  尝试次数：
                  <strong className="text-[var(--color-base-content)] tabular-nums">
                    {delivery.attempt_count} / {delivery.max_attempts}
                  </strong>
                </span>
                <span>下次尝试：{formatTime(delivery.next_attempt_at)}</span>
              </div>
              {delivery.last_error && (
                <div className="ec-alert ec-alert-error-soft !py-2 !px-2.5 text-xs">{delivery.last_error}</div>
              )}
              <div className="flex justify-end">
                <button
                  type="button"
                  className={`ec-btn ec-btn-sm ${delivery.status === "dead_letter" ? "ec-btn-primary" : ""}`}
                  aria-label={`回放投递 ${delivery.id}`}
                  disabled={
                    Boolean(locked) ||
                    Boolean(pendingReplayDeliveryId && pendingReplayDeliveryId === delivery.id) ||
                    delivery.status === "leased"
                  }
                  onClick={() => onRequestLegacyReplay?.(delivery.id)}
                >
                  <RotateCw className="w-3.5 h-3.5" aria-hidden="true" />
                  Replay
                </button>
              </div>
            </div>
          ))
        )}
      </div>
    </section>
  );
}
