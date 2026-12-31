import { Info } from "lucide-react";
import {
  CONDITION_PREVIEW_REASON_LABEL,
  describePreviewReason,
  PREVIEW_SAMPLE_LIMIT,
  type SubscriptionPreview,
} from "../../lib/github-event-selection.ts";
import { ProblemAlert } from "../ui/primitives.tsx";

function previewReasonLabel(reason: string): string {
  return reason === "condition" ? CONDITION_PREVIEW_REASON_LABEL : describePreviewReason(reason);
}

export function SubscriptionPreviewPanel({
  result,
  loading,
  error,
  onDismissError,
}: {
  result?: SubscriptionPreview | null;
  loading?: boolean;
  error?: unknown;
  onDismissError?: () => void;
}) {
  return (
    <section
      aria-label="订阅预览"
      data-testid="subscription-preview"
      className="rounded-[var(--radius-field)] border border-[var(--color-border-strong)] bg-[var(--color-base-200)]/45 p-3 space-y-2"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h4 className="text-xs font-bold m-0">匹配预览（样本）</h4>
          {loading && <span className="text-xs text-[var(--color-muted)]">正在预览…</span>}
          {result && (
            <span
              className="ec-badge ec-badge-soft font-mono-code !bg-[var(--color-base-100)] !min-h-[1.25rem] !px-2 tabular-nums"
              data-testid="preview-summary"
            >
              样本数 {result.sample_size} · 命中 {result.matched_count}
            </span>
          )}
        </div>
        <details className="ec-help-disclosure">
          <summary aria-label="预览样本说明">
            <Info className="w-3 h-3" aria-hidden="true" />
            <span>说明</span>
          </summary>
          <ul className="mt-2 m-0 rounded-[var(--radius-field)] border border-[var(--color-border-strong)] bg-[var(--color-base-100)] p-2.5 text-xs leading-relaxed text-[var(--color-muted)] list-disc pl-6 space-y-0.5">
            <li>已接收事件：样本只包含已入库的已接收事件。</li>
            <li>重复请求：返回成功但不新增事件，不会出现在样本中。</li>
            <li>模拟命中：只是筛选规则的计算结果，不代表已创建投递或消费方已处理。</li>
            <li>上游 Hook 注册类别：未知（预览接口不提供 GitHub Hook 实际订阅的类别，样本外的事件可能未被接收）。</li>
            <li>事件规则：多条规则任一命中即匹配一次；同一条规则内所有条件必须全部满足（AND），同一条件内任一值匹配即可（OR）。</li>
            <li>排除原因 type：事件类型未命中任何一条规则；condition：事件类型已命中某条规则，但条件未全部满足。</li>
            <li>条件排除（condition）：事件摘要字段缺失、为 null、为复合值，或值/类型不在该条件允许的列表中。</li>
          </ul>
        </details>
      </div>
      <p className="text-xs leading-relaxed text-[var(--color-muted)] m-0">
        仅基于该源最近最多 {PREVIEW_SAMPLE_LIMIT} 条已存储事件（倒序）模拟匹配。结果不代表历史或未来的筛选决定，保存或预览都不会自动重放或创建投递。
      </p>
      {error ? <ProblemAlert error={error} onDismiss={onDismissError} /> : null}
      {result && (
        <div className="space-y-1.5">
          <div className="text-[11px] font-semibold text-[var(--color-muted)]">模拟匹配结果（非投递状态）</div>
          {result.items.length === 0 ? (
            <p className="text-xs text-[var(--color-muted)] m-0">样本为空：该源尚无已存储事件，无法模拟匹配。</p>
          ) : (
            <>
              <div className="sr-only">已观测事件（样本内，不代表上游 Hook 注册类别）</div>
              <ul className="space-y-1 max-h-48 overflow-y-auto m-0 p-0 list-none">
                {result.items.map((item) => (
                  <li
                    key={item.event_id}
                    data-testid="preview-item"
                    data-matched={item.matched ? "true" : "false"}
                    className="rounded-[var(--radius-field)] border border-[var(--color-border)] bg-[var(--color-base-100)] px-2.5 py-1.5 text-xs flex flex-wrap items-center justify-between gap-2"
                  >
                    <div className="flex flex-wrap items-center gap-2 min-w-0">
                      <code className="font-mono-code text-[11px]">{item.event_id}</code>
                      <span className="font-mono-code text-xs truncate">{item.type}</span>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      <span className="text-[11px] text-[var(--color-muted)]">
                        {item.matched && item.reasons.length === 0
                          ? "排除原因：无"
                          : `排除原因：${item.reasons.map(previewReasonLabel).join("；") || "—"}`}
                      </span>
                      <span className={`ec-badge !min-h-[1.25rem] !px-2 ${item.matched ? "ec-badge-outline-success" : "ec-badge-soft"}`}>
                        {item.matched ? "命中" : "未命中"}
                      </span>
                    </div>
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
    </section>
  );
}
