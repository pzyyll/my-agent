import { Info, Plus, Trash2, Zap } from "lucide-react";
import {
  addConditionRow,
  addConditionValue,
  applyFailureConditionShortcut,
  canApplyFailureConditionShortcut,
  isWorkflowLikeGitHubType,
  MAX_CONDITION_VALUES,
  MAX_CONDITIONS,
  removeConditionRow,
  removeConditionValue,
  updateConditionField,
  updateConditionValueKind,
  updateConditionValueRaw,
  type ConditionDraft,
  type ConditionValueKind,
} from "../../lib/github-event-selection.ts";

const VALUE_KIND_OPTIONS: ReadonlyArray<{ value: Exclude<ConditionValueKind, "invalid">; label: string }> = [
  { value: "string", label: "字符串" },
  { value: "number", label: "整数" },
  { value: "boolean", label: "布尔" },
];

function valuePlaceholder(kind: ConditionValueKind): string {
  switch (kind) {
    case "string":
      return "值（区分大小写）";
    case "number":
      return "安全整数，如 42";
    case "boolean":
      return "true 或 false";
    default:
      return "不支持的已存值";
  }
}

export type ConditionEditorProps = {
  conditions: readonly ConditionDraft[];
  onChange: (conditions: ConditionDraft[]) => void;
  heading?: string;
  idPrefix?: string;
  labelPrefix?: string;
  testIdPrefix?: string;
  context?: "subscription" | "rule";
  ruleType?: string;
};

export function ConditionEditor({
  conditions,
  onChange,
  heading = "事件条件（可选，所有 Source 通用）",
  idPrefix = "condition",
  labelPrefix = "条件",
  testIdPrefix = "condition",
  context = "subscription",
  ruleType,
}: ConditionEditorProps) {
  const hasConclusion = conditions.some((condition) => condition.field.trim() === "conclusion");
  const canApplyFailure = canApplyFailureConditionShortcut(conditions);
  const showNonWorkflowConclusionWarning =
    context === "rule" && hasConclusion && typeof ruleType === "string" && ruleType.trim() !== "" && !isWorkflowLikeGitHubType(ruleType);

  return (
    <section
      aria-label="事件条件"
      className={
        context === "rule"
          ? "space-y-2 pt-2.5 border-t border-[var(--color-border)]"
          : "rounded-[var(--radius-box)] border border-[var(--color-border)] bg-[var(--color-base-100)] overflow-hidden"
      }
    >
      <div
        className={
          context === "rule"
            ? "flex flex-wrap items-center justify-between gap-2"
            : "px-4 py-2.5 bg-[var(--color-base-200)] border-b border-[var(--color-border)] flex flex-wrap items-center justify-between gap-2"
        }
      >
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <span className="text-xs font-bold">{heading}</span>
          <span className="ec-badge ec-badge-soft font-mono-code !bg-[var(--color-base-100)] !min-h-[1.25rem] !px-2 tabular-nums">
            {conditions.length}/{MAX_CONDITIONS}
          </span>
          <details className="ec-help-disclosure">
            <summary aria-label="条件匹配与缺失字段说明">
              <Info className="w-3 h-3" aria-hidden="true" />
              <span>说明</span>
            </summary>
            <div className="mt-2 rounded-[var(--radius-field)] border border-[var(--color-border-strong)] bg-[var(--color-base-200)] p-2.5 space-y-1 text-xs leading-relaxed text-[var(--color-muted)]">
              <p className="m-0 text-[var(--color-base-content)]">
                所有条件都必须满足（AND）；同一条件内任一值匹配即可（OR）。值按 JSON 类型精确比较（字符串、布尔、安全整数），不会把字符串转换成数字或布尔。
              </p>
              <p className="m-0">
                “加入失败结果（failure）”会保留已选结果，并在 conclusion 条件中追加 failure（同一条件内任一值匹配，OR）；已有
                failure 或该条件值已满（{MAX_CONDITION_VALUES}）时不可用。
              </p>
              <p className="m-0" role="note">
                {context === "rule" ? (
                  <>
                    缺失字段警告：条件只读取事件摘要（summary）的顶层字段；字段缺失、为 null
                    或为对象/数组等复合值时不会匹配，并且只影响本条规则，其他规则不受影响（例如 conclusion 字段常见于
                    workflow_run，多数 PR 事件不提供）。条件无法提取摘要中不存在的字段。
                    {hasConclusion ? " 当前该规则已包含 conclusion 条件：请确认此事件类型会提供该字段。" : ""}
                  </>
                ) : (
                  <>
                    缺失字段警告：条件只读取事件摘要（summary）的顶层字段；字段缺失、为 null
                    或为对象/数组等复合值时不会匹配。为混合事件添加 conclusion 时，没有该字段的事件（例如多数 PR
                    事件）也会被排除。条件无法提取摘要中不存在的字段。
                    {hasConclusion ? " 当前已包含 conclusion 条件：请确认混合订阅中的 PR 等事件是否仍需接收。" : ""}
                  </>
                )}
              </p>
            </div>
          </details>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            className="ec-btn ec-btn-sm"
            data-testid={`${testIdPrefix}-failure-shortcut`}
            title={canApplyFailure ? "在 conclusion 条件中追加 failure（OR）" : "已包含 failure 或值已满"}
            disabled={!canApplyFailure}
            onClick={() => onChange(applyFailureConditionShortcut(conditions))}
          >
            <Zap className="w-3 h-3" aria-hidden="true" />
            <span>加入失败结果（failure）</span>
          </button>
          <button
            type="button"
            className="ec-btn ec-btn-sm"
            data-testid={`${testIdPrefix}-add-condition`}
            disabled={conditions.length >= MAX_CONDITIONS}
            onClick={() => onChange(addConditionRow(conditions))}
          >
            <Plus className="w-3.5 h-3.5" aria-hidden="true" />
            <span>添加条件</span>
          </button>
        </div>
      </div>

      {showNonWorkflowConclusionWarning && (
        <p
          role="note"
          data-testid={`${testIdPrefix}-conclusion-warning`}
          className="m-0 rounded-[var(--radius-field)] px-2.5 py-1.5 text-xs border border-[var(--color-warning)]/50 bg-[var(--color-warning)]/10"
          style={{ color: "light-dark(var(--color-warning-content), var(--color-warning))" }}
        >
          提示：conclusion 字段常见于 workflow_run，当前事件类型（{ruleType}）可能不提供该字段，缺失时本条规则不会匹配。
        </p>
      )}

      {context !== "rule" && hasConclusion && (
        <p
          role="note"
          className="m-0 px-4 py-2 border-b border-[var(--color-border)] text-xs bg-[var(--color-warning)]/10"
          style={{ color: "light-dark(var(--color-warning-content), var(--color-warning))" }}
        >
          提示：当前已包含 conclusion 条件，没有该字段的事件（例如多数 PR 事件）会被排除。
        </p>
      )}

      {conditions.length === 0 ? (
        <div
          className={
            context === "rule"
              ? "text-xs text-[var(--color-muted)]"
              : "px-4 py-2.5 text-xs text-[var(--color-muted)]"
          }
        >
          未设置条件：不按事件摘要字段限制。
        </div>
      ) : (
        <ul className={context === "rule" ? "space-y-2 m-0 p-0 list-none" : "p-3 space-y-2 m-0 list-none"}>
          {conditions.map((condition, ci) => (
            <li
              key={ci}
              data-testid={`${testIdPrefix}-condition-${ci}`}
              className="rounded-[var(--radius-field)] border border-[var(--color-border)] bg-[var(--color-base-200)]/45 p-2.5 space-y-2"
            >
              <div className="flex flex-wrap items-center gap-2">
                <label className="sr-only" htmlFor={`${idPrefix}-field-${ci}`}>
                  字段（summary 顶层键）
                </label>
                <input
                  id={`${idPrefix}-field-${ci}`}
                  className="ec-input !min-h-[1.875rem] !py-1 font-mono-code text-xs sm:!w-44"
                  aria-label={`${labelPrefix} ${ci + 1} 字段`}
                  placeholder="conclusion"
                  value={condition.field}
                  onChange={(e) => onChange(updateConditionField(conditions, ci, e.target.value))}
                />
                <span className="ec-badge ec-badge-soft font-mono-code !min-h-[1.5rem] shrink-0">
                  in（任一值匹配）
                </span>
                <span className="text-[11px] font-semibold text-[var(--color-muted)] tabular-nums shrink-0">
                  允许的值（{condition.values.length}/{MAX_CONDITION_VALUES}）
                </span>
                <button
                  type="button"
                  className="ec-btn ec-btn-ghost ec-btn-sm ml-auto shrink-0"
                  data-testid={`${testIdPrefix}-remove-condition-${ci}`}
                  aria-label={`删除${labelPrefix} ${ci + 1}`}
                  onClick={() => onChange(removeConditionRow(conditions, ci))}
                >
                  <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                  <span className="sr-only">删除条件</span>
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-1.5 rounded-[var(--radius-field)] border border-[var(--color-border)] bg-[var(--color-base-100)] p-1.5">
                {condition.values.map((value, vi) => (
                  <div
                    key={vi}
                    className="inline-flex items-center gap-1 rounded-[var(--radius-field)] border border-[var(--color-border-strong)] bg-[var(--color-base-200)]/60 pl-1 pr-0.5 py-0.5"
                  >
                    <select
                      id={`${idPrefix}-value-kind-${ci}-${vi}`}
                      className="bg-transparent border-0 text-[11px] font-semibold text-[var(--color-muted)] focus:outline-none cursor-pointer pr-0.5"
                      aria-label={`${labelPrefix} ${ci + 1} 值 ${vi + 1} 类型`}
                      value={value.kind}
                      onChange={(e) =>
                        onChange(updateConditionValueKind(conditions, ci, vi, e.target.value as ConditionValueKind))
                      }
                    >
                      {VALUE_KIND_OPTIONS.map((option) => (
                        <option key={option.value} value={option.value}>
                          {option.label}
                        </option>
                      ))}
                      {value.kind === "invalid" ? <option value="invalid">不支持的值</option> : null}
                    </select>
                    <input
                      id={`${idPrefix}-value-${ci}-${vi}`}
                      className="bg-[var(--color-base-100)] border border-[var(--color-border)] rounded px-1.5 py-0.5 font-mono-code text-xs w-28 sm:w-32 text-[var(--color-base-content)] placeholder:text-[var(--color-muted)] focus:outline-none focus:border-[var(--color-base-content)]"
                      aria-label={`${labelPrefix} ${ci + 1} 值 ${vi + 1}`}
                      placeholder={valuePlaceholder(value.kind)}
                      value={value.raw}
                      onChange={(e) => onChange(updateConditionValueRaw(conditions, ci, vi, e.target.value))}
                    />
                    <button
                      type="button"
                      className="inline-flex items-center justify-center w-6 h-6 rounded text-[var(--color-muted)] hover:text-[var(--color-base-content)] hover:bg-[var(--color-surface-hover)] cursor-pointer"
                      data-testid={`${testIdPrefix}-remove-condition-value-${ci}-${vi}`}
                      aria-label={`移除${labelPrefix} ${ci + 1} 的第 ${vi + 1} 个值`}
                      onClick={() => onChange(removeConditionValue(conditions, ci, vi))}
                    >
                      <span aria-hidden="true">×</span>
                      <span className="sr-only">移除</span>
                    </button>
                  </div>
                ))}
                <button
                  type="button"
                  className="ec-btn ec-btn-sm !min-h-[1.75rem]"
                  data-testid={`${testIdPrefix}-add-condition-value-${ci}`}
                  disabled={condition.values.length >= MAX_CONDITION_VALUES}
                  onClick={() => onChange(addConditionValue(conditions, ci))}
                >
                  <Plus className="w-3 h-3" aria-hidden="true" />
                  <span>添加值</span>
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
