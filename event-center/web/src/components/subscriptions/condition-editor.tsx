import { Plus, Trash2 } from "lucide-react";
import {
  addConditionRow,
  addConditionValue,
  applyFailureConditionShortcut,
  canApplyFailureConditionShortcut,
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
};

export function ConditionEditor({
  conditions,
  onChange,
  heading = "事件条件（可选，所有 Source 通用）",
  idPrefix = "condition",
  labelPrefix = "条件",
  testIdPrefix = "condition",
  context = "subscription",
}: ConditionEditorProps) {
  const hasConclusion = conditions.some((condition) => condition.field.trim() === "conclusion");
  const canApplyFailure = canApplyFailureConditionShortcut(conditions);
  return (
    <section
      aria-label="事件条件"
      className="rounded-[var(--radius-box)] border border-[var(--color-border)] bg-[var(--color-base-100)] overflow-hidden"
    >
      <div className="px-4 py-2.5 bg-[var(--color-base-200)] border-b border-[var(--color-border)] flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="text-xs font-bold">{heading}</span>
          <span className="ec-badge ec-badge-soft font-mono-code !bg-[var(--color-base-100)] tabular-nums">
            {conditions.length}/{MAX_CONDITIONS}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            className="ec-btn ec-btn-sm"
            data-testid={`${testIdPrefix}-failure-shortcut`}
            disabled={!canApplyFailure}
            onClick={() => onChange(applyFailureConditionShortcut(conditions))}
          >
            加入失败结果（failure）
          </button>
          <button
            type="button"
            className="ec-btn ec-btn-sm"
            data-testid={`${testIdPrefix}-add-condition`}
            disabled={conditions.length >= MAX_CONDITIONS}
            onClick={() => onChange(addConditionRow(conditions))}
          >
            <Plus className="w-3.5 h-3.5" aria-hidden="true" />
            添加条件
          </button>
        </div>
      </div>

      <div className="px-4 py-3 space-y-1.5 border-b border-[var(--color-border)] text-xs">
        <p className="m-0">
          所有条件都必须满足（AND）；同一条件内任一值匹配即可（OR）。值按 JSON 类型精确比较（字符串、布尔、安全整数），不会把字符串转换成数字或布尔。
        </p>
        <p className="m-0 text-[var(--color-muted)]">
          “加入失败结果（failure）”会保留已选结果，并在 conclusion 条件中追加 failure（同一条件内任一值匹配，OR）；已有
          failure 或该条件值已满（{MAX_CONDITION_VALUES}）时不可用。
        </p>
        <p className="m-0 text-[var(--color-muted)]" role="note">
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

      {conditions.length === 0 ? (
        <div className="px-4 py-3 text-xs text-[var(--color-muted)]">未设置条件：不按事件摘要字段限制。</div>
      ) : (
        <ul className="p-3 space-y-2.5">
          {conditions.map((condition, ci) => (
            <li
              key={ci}
              data-testid={`${testIdPrefix}-condition-${ci}`}
              className="rounded border border-[var(--color-border)] bg-[var(--color-base-200)]/40 p-2.5 space-y-2"
            >
              <div className="flex flex-wrap items-end gap-2">
                <div className="flex-1 min-w-[12rem]">
                  <label className="text-[11px] font-bold block mb-1" htmlFor={`${idPrefix}-field-${ci}`}>
                    字段（summary 顶层键）
                  </label>
                  <input
                    id={`${idPrefix}-field-${ci}`}
                    className="ec-input font-mono-code text-xs"
                    aria-label={`${labelPrefix} ${ci + 1} 字段`}
                    placeholder="conclusion"
                    value={condition.field}
                    onChange={(e) => onChange(updateConditionField(conditions, ci, e.target.value))}
                  />
                </div>
                <span className="ec-badge ec-badge-soft font-mono-code">in（任一值匹配）</span>
                <button
                  type="button"
                  className="ec-btn ec-btn-ghost ec-btn-sm"
                  data-testid={`${testIdPrefix}-remove-condition-${ci}`}
                  aria-label={`删除${labelPrefix} ${ci + 1}`}
                  onClick={() => onChange(removeConditionRow(conditions, ci))}
                >
                  <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                  删除条件
                </button>
              </div>

              <div className="space-y-1.5">
                <div className="text-[11px] font-bold text-[var(--color-muted)] tabular-nums">
                  允许的值（{condition.values.length}/{MAX_CONDITION_VALUES}）
                </div>
                {condition.values.map((value, vi) => (
                  <div key={vi} className="flex flex-wrap items-center gap-2">
                    <select
                      id={`${idPrefix}-value-kind-${ci}-${vi}`}
                      className="ec-input !w-auto text-xs"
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
                      className="ec-input font-mono-code text-xs flex-1 min-w-[10rem]"
                      aria-label={`${labelPrefix} ${ci + 1} 值 ${vi + 1}`}
                      placeholder={valuePlaceholder(value.kind)}
                      value={value.raw}
                      onChange={(e) => onChange(updateConditionValueRaw(conditions, ci, vi, e.target.value))}
                    />
                    <button
                      type="button"
                      className="ec-btn ec-btn-ghost ec-btn-sm"
                      data-testid={`${testIdPrefix}-remove-condition-value-${ci}-${vi}`}
                      aria-label={`移除${labelPrefix} ${ci + 1} 的第 ${vi + 1} 个值`}
                      onClick={() => onChange(removeConditionValue(conditions, ci, vi))}
                    >
                      移除
                    </button>
                  </div>
                ))}
                <button
                  type="button"
                  className="ec-btn ec-btn-sm"
                  data-testid={`${testIdPrefix}-add-condition-value-${ci}`}
                  disabled={condition.values.length >= MAX_CONDITION_VALUES}
                  onClick={() => onChange(addConditionValue(conditions, ci))}
                >
                  <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                  添加值
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
