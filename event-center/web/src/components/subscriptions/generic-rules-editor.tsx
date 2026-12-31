import {
  addRule,
  MAX_RULES,
  removeRule,
  updateRuleConditions,
  updateRuleType,
  type GitHubRuleDraft,
} from "../../lib/github-event-selection.ts";
import { ConditionEditor } from "./condition-editor.tsx";

export function GenericRulesEditor({
  rules,
  onChange,
}: {
  rules: readonly GitHubRuleDraft[];
  onChange: (rules: GitHubRuleDraft[]) => void;
}) {
  return (
    <div
      data-testid="generic-rules-editor"
      className="p-3 space-y-3 rounded-[var(--radius-box)] border border-[var(--color-border)] bg-[var(--color-base-100)]"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="m-0 text-xs">
          每条规则选择一个事件类型，可添加可选条件；多条规则任一命中即可（OR）；同一条规则内所有条件必须全部满足（AND）；排除作者对所有规则生效。
        </p>
        <div className="flex items-center gap-2 shrink-0">
          <span
            className="ec-badge ec-badge-soft font-mono-code !bg-[var(--color-base-100)] tabular-nums"
            data-testid="generic-rule-count"
          >
            {rules.length}/{MAX_RULES} 条
          </span>
          <button
            type="button"
            className="ec-btn ec-btn-sm"
            data-testid="generic-add-rule"
            disabled={rules.length >= MAX_RULES}
            onClick={() => onChange(addRule(rules))}
          >
            添加规则
          </button>
        </div>
      </div>
      {rules.length === 0 && (
        <p role="alert" className="text-xs m-0" style={{ color: "light-dark(var(--color-error-content), var(--color-error))" }}>
          事件规则至少需要 1 条；不会被保存为全量匹配。
        </p>
      )}
      {rules.map((rule, index) => (
        <section
          key={index}
          data-testid={`generic-rule-${index + 1}`}
          aria-label={`第 ${index + 1} 条规则`}
          className="rounded-[var(--radius-field)] border border-[var(--color-border-strong)] overflow-hidden"
        >
          <div className="px-3 py-2 bg-[var(--color-base-200)] border-b border-[var(--color-border)] flex flex-wrap items-center justify-between gap-2">
            <h4 className="text-xs font-bold m-0">第 {index + 1} 条规则</h4>
            <button
              type="button"
              className="ec-btn ec-btn-ghost ec-btn-sm"
              data-testid={`generic-remove-rule-${index + 1}`}
              aria-label={`删除第 ${index + 1} 条规则`}
              disabled={rules.length <= 1}
              onClick={() => onChange(removeRule(rules, index))}
            >
              删除规则
            </button>
          </div>
          <div className="p-3 space-y-2.5">
            <div>
              <label className="text-xs font-bold block mb-1.5" htmlFor={`generic-rule-${index + 1}-type`}>
                第 {index + 1} 条规则事件类型（单个）
              </label>
              <input
                id={`generic-rule-${index + 1}-type`}
                className="ec-input font-mono-code text-xs"
                placeholder="custom.event"
                value={rule.type}
                onChange={(e) => onChange(updateRuleType(rules, index, e.target.value))}
              />
            </div>
            <ConditionEditor
              conditions={rule.conditions}
              onChange={(next) => onChange(updateRuleConditions(rules, index, next))}
              heading={`第 ${index + 1} 条规则条件（可选）`}
              idPrefix={`generic-rule-${index + 1}-condition`}
              labelPrefix={`第 ${index + 1} 条规则 条件`}
              testIdPrefix={`generic-rule-${index + 1}`}
              context="rule"
            />
          </div>
        </section>
      ))}
    </div>
  );
}
