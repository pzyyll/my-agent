import { ChevronDown, ChevronRight, Copy, HelpCircle, Pencil, Plus, Trash2 } from "lucide-react";
import { Fragment, useState } from "react";
import {
  addRule,
  duplicateRule,
  formatConditionDraftSummary,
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
  const [expandedIndex, setExpandedIndex] = useState<number | null>(() =>
    rules.length > 0 ? rules.length - 1 : null,
  );
  const activeExpanded =
    expandedIndex !== null && expandedIndex >= 0 && expandedIndex < rules.length ? expandedIndex : null;

  const handleAdd = () => {
    if (rules.length >= MAX_RULES) return;
    const next = addRule(rules);
    setExpandedIndex(next.length - 1);
    onChange(next);
  };

  const handleDuplicate = (index: number) => {
    if (rules.length >= MAX_RULES) return;
    const next = duplicateRule(rules, index);
    setExpandedIndex(index + 1);
    onChange(next);
  };

  const handleRemove = (index: number) => {
    const next = removeRule(rules, index);
    if (activeExpanded === index) {
      setExpandedIndex(next.length > 0 ? Math.min(index, next.length - 1) : null);
    } else if (activeExpanded !== null && activeExpanded > index) {
      setExpandedIndex(activeExpanded - 1);
    }
    onChange(next);
  };

  return (
    <div data-testid="generic-rules-editor" className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2 px-0.5">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="font-bold">事件规则</span>
          <span
            className="ec-badge ec-badge-soft font-mono-code !bg-[var(--color-base-100)] !min-h-[1.25rem] !px-2 tabular-nums"
            data-testid="generic-rule-count"
          >
            {rules.length}/{MAX_RULES} 条
          </span>
          <span className="text-[var(--color-muted)]">· 规则间 OR · 条件间 AND</span>
          <details className="ec-help-disclosure">
            <summary aria-label="通用事件规则说明">
              <HelpCircle className="w-3 h-3" aria-hidden="true" />
            </summary>
            <p className="mt-2 m-0 rounded-[var(--radius-field)] border border-[var(--color-border-strong)] bg-[var(--color-base-100)] p-2.5 text-xs text-[var(--color-muted)]">
              每条规则选择一个事件类型，可添加可选条件；多条规则任一命中即可（OR）；同一条规则内所有条件必须全部满足（AND）；排除作者对所有规则生效。
            </p>
          </details>
        </div>
        <button
          type="button"
          className="ec-btn ec-btn-sm"
          data-testid="generic-add-rule"
          disabled={rules.length >= MAX_RULES}
          onClick={handleAdd}
        >
          <Plus className="w-3.5 h-3.5" aria-hidden="true" />
          <span>添加规则</span>
        </button>
      </div>
      {rules.length === 0 && (
        <p role="alert" className="text-xs m-0" style={{ color: "light-dark(var(--color-error-content), var(--color-error))" }}>
          事件规则至少需要 1 条；不会被保存为全量匹配。
        </p>
      )}
      <div className="space-y-1.5">
        {rules.map((rule, index) => {
          const ruleType = rule.type.trim();
          const isExpanded = activeExpanded === index;
          const firstCondSummary =
            rule.conditions.length > 0 ? formatConditionDraftSummary(rule.conditions[0]!) : null;
          return (
            <Fragment key={index}>
              {index > 0 && (
                <div className="ec-rule-or-divider" data-testid={`generic-rule-or-divider-${index}`} aria-hidden="true">
                  <span className="ec-badge ec-badge-soft !min-h-[1.2rem] !px-2 !text-[10px] font-mono-code tracking-wider">
                    OR
                  </span>
                </div>
              )}
              <section
                data-testid={`generic-rule-${index + 1}`}
                aria-label={`第 ${index + 1} 条规则`}
                className={`rounded-[var(--radius-field)] border bg-[var(--color-base-100)] overflow-hidden transition-colors ${
                  isExpanded ? "border-[var(--color-primary)]" : "border-[var(--color-border)]"
                }`}
              >
                <div
                  className={`px-3 py-2 flex flex-wrap items-center justify-between gap-2 ${
                    isExpanded ? "bg-[var(--color-base-200)]/55 border-b border-[var(--color-border)]" : ""
                  }`}
                >
                  <button
                    type="button"
                    aria-expanded={isExpanded}
                    aria-controls={`generic-rule-${index + 1}-body`}
                    onClick={() => setExpandedIndex(isExpanded ? null : index)}
                    className="flex flex-wrap items-center gap-2 min-w-0 flex-1 text-left cursor-pointer bg-transparent border-0 p-0"
                  >
                    {isExpanded ? (
                      <ChevronDown className="w-3.5 h-3.5 text-[var(--color-primary)] shrink-0" aria-hidden="true" />
                    ) : (
                      <ChevronRight className="w-3.5 h-3.5 text-[var(--color-muted)] shrink-0" aria-hidden="true" />
                    )}
                    <span
                      className={`ec-badge !min-h-[1.25rem] !px-2 font-mono-code tabular-nums shrink-0 ${
                        isExpanded ? "ec-badge-primary" : "ec-badge-soft"
                      }`}
                    >
                      #{index + 1}
                    </span>
                    <h4 className="sr-only">第 {index + 1} 条规则</h4>
                    <span
                      className="font-mono-code text-xs font-semibold truncate"
                      style={
                        !ruleType
                          ? { color: "light-dark(var(--color-warning-content), var(--color-warning))" }
                          : undefined
                      }
                    >
                      {ruleType || "未填事件类型"} · {rule.conditions.length} 个条件
                    </span>
                    {!isExpanded && firstCondSummary && (
                      <span className="ec-badge ec-badge-outline-warning font-mono-code !min-h-[1.25rem] !px-2 !text-[11px] truncate max-w-[18rem]">
                        {firstCondSummary}
                        {rule.conditions.length > 1 ? ` +${rule.conditions.length - 1}` : ""}
                      </span>
                    )}
                  </button>
                  <div className="flex items-center gap-0.5 shrink-0">
                    <button
                      type="button"
                      className="ec-btn ec-btn-ghost ec-btn-sm !px-1.5"
                      aria-label={isExpanded ? `折叠第 ${index + 1} 条规则` : `编辑第 ${index + 1} 条规则`}
                      onClick={() => setExpandedIndex(isExpanded ? null : index)}
                    >
                      <Pencil className="w-3.5 h-3.5" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="ec-btn ec-btn-ghost ec-btn-sm !px-1.5"
                      data-testid={`generic-duplicate-rule-${index + 1}`}
                      aria-label={`复制第 ${index + 1} 条规则`}
                      disabled={rules.length >= MAX_RULES}
                      onClick={() => handleDuplicate(index)}
                    >
                      <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="ec-btn ec-btn-ghost ec-btn-sm !px-1.5"
                      data-testid={`generic-remove-rule-${index + 1}`}
                      aria-label={`删除第 ${index + 1} 条规则`}
                      disabled={rules.length <= 1}
                      onClick={() => handleRemove(index)}
                    >
                      <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                      <span className="sr-only">删除规则</span>
                    </button>
                  </div>
                </div>
                <div
                  id={`generic-rule-${index + 1}-body`}
                  data-testid={`generic-rule-${index + 1}-body`}
                  hidden={!isExpanded}
                  className="p-3 space-y-2.5"
                >
                  <div>
                    <label className="text-xs font-bold block mb-1" htmlFor={`generic-rule-${index + 1}-type`}>
                      第 {index + 1} 条规则事件类型（单个）
                    </label>
                    <input
                      id={`generic-rule-${index + 1}-type`}
                      className="ec-input !min-h-[1.875rem] !py-1 font-mono-code text-xs"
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
            </Fragment>
          );
        })}
      </div>
    </div>
  );
}
