import { useState } from "react";
import { splitCSV } from "../../lib/format.ts";
import {
  addRuleGroup,
  MAX_RULE_GROUPS,
  removeRuleGroup,
  updateRuleConditions,
  updateRuleTypes,
  type GitHubRuleDraft,
} from "../../lib/github-event-selection.ts";
import { ConditionEditor } from "./condition-editor.tsx";

function GenericRuleTypesField({
  id,
  types,
  onChange,
}: {
  id: string;
  types: readonly string[];
  onChange: (types: string[]) => void;
}) {
  const [raw, setRaw] = useState(() => types.join(", "));
  return (
    <input
      id={id}
      className="ec-input font-mono-code text-xs"
      value={raw}
      onChange={(e) => {
        setRaw(e.target.value);
        onChange(splitCSV(e.target.value));
      }}
    />
  );
}

export function GenericRuleGroupsEditor({
  rules,
  onChange,
}: {
  rules: readonly GitHubRuleDraft[];
  onChange: (rules: GitHubRuleDraft[]) => void;
}) {
  return (
    <div className="p-3 space-y-3 rounded-[var(--radius-box)] border border-[var(--color-border)] bg-[var(--color-base-100)]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="m-0 text-xs">
          组间任一命中即可（OR）；组内所选事件类型任一命中（OR）；组内条件必须全部满足（AND）。组内条件只作用于本组类型；排除作者全局生效。
        </p>
        <div className="flex items-center gap-2 shrink-0">
          <span
            className="ec-badge ec-badge-soft font-mono-code !bg-[var(--color-base-100)] tabular-nums"
            data-testid="generic-rule-group-count"
          >
            {rules.length}/{MAX_RULE_GROUPS} 组
          </span>
          <button
            type="button"
            className="ec-btn ec-btn-sm"
            data-testid="generic-add-rule-group"
            disabled={rules.length >= MAX_RULE_GROUPS}
            onClick={() => onChange(addRuleGroup(rules))}
          >
            添加分组
          </button>
        </div>
      </div>
      {rules.length === 0 && (
        <p role="alert" className="text-xs m-0" style={{ color: "light-dark(var(--color-error-content), var(--color-error))" }}>
          分组规则至少需要 1 组；不会被保存为全量匹配。
        </p>
      )}
      {rules.map((rule, index) => (
        <section
          key={`${index}-${rule.types.join(",")}`}
          data-testid={`generic-rule-group-${index + 1}`}
          aria-label={`第 ${index + 1} 组`}
          className="rounded-[var(--radius-field)] border border-[var(--color-border-strong)] overflow-hidden"
        >
          <div className="px-3 py-2 bg-[var(--color-base-200)] border-b border-[var(--color-border)] flex flex-wrap items-center justify-between gap-2">
            <h4 className="text-xs font-bold m-0">第 {index + 1} 组</h4>
            <button
              type="button"
              className="ec-btn ec-btn-ghost ec-btn-sm"
              data-testid={`generic-remove-rule-group-${index + 1}`}
              aria-label={`删除第 ${index + 1} 组`}
              disabled={rules.length <= 1}
              onClick={() => onChange(removeRuleGroup(rules, index))}
            >
              删除分组
            </button>
          </div>
          <div className="p-3 space-y-2.5">
            <div>
              <label className="text-xs font-bold block mb-1.5" htmlFor={`generic-group-${index + 1}-types`}>
                第 {index + 1} 组事件类型（逗号分隔，至少 1 个）
              </label>
              <GenericRuleTypesField
                id={`generic-group-${index + 1}-types`}
                types={rule.types}
                onChange={(types) => onChange(updateRuleTypes(rules, index, types))}
              />
            </div>
            <ConditionEditor
              conditions={rule.conditions}
              onChange={(next) => onChange(updateRuleConditions(rules, index, next))}
              heading={`第 ${index + 1} 组事件条件（可选）`}
              idPrefix={`generic-group-${index + 1}-condition`}
              labelPrefix={`第 ${index + 1} 组 条件`}
              testIdPrefix={`generic-group-${index + 1}`}
            />
          </div>
        </section>
      ))}
    </div>
  );
}
