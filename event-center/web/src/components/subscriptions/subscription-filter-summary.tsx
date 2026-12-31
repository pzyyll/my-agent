import {
  formatConditionSummary,
  hasSubscriptionRules,
  type SubscriptionFilterLike,
} from "../../lib/github-event-selection.ts";

type StoredRuleLike = {
  type?: unknown;
  conditions?: unknown;
};

function storedRuleType(entry: unknown): string | null {
  if (typeof entry !== "object" || entry === null) return null;
  const value = (entry as StoredRuleLike).type;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

export function SubscriptionFilterSummary({
  filter,
  scopeMode,
}: {
  filter: SubscriptionFilterLike | null | undefined;
  scopeMode?: string;
}) {
  const scopeBadge =
    scopeMode && scopeMode !== "current" ? (
      <span
        className="ec-badge ec-badge-outline-warning font-mono-code"
        title="旧版兼容作用域：仅精确匹配，通配符不生效"
      >
        {scopeMode}
      </span>
    ) : null;

  if (hasSubscriptionRules(filter)) {
    const rawRules = filter?.rules;
    const rules = Array.isArray(rawRules) ? (rawRules as unknown[]) : null;
    const hasInvalidRule = rules !== null && rules.some((entry) => storedRuleType(entry) === null);
    const invalid = rules === null || rules.length === 0 || hasInvalidRule;
    return (
      <div className="flex flex-wrap gap-1" data-testid="subscription-filter">
        {scopeBadge}
        <div className="space-y-1" data-testid="subscription-rules" aria-label="事件规则筛选">
          <div className="flex flex-wrap items-center gap-1">
            <span className="ec-badge ec-badge-soft" data-testid="subscription-rules-badge">
              事件规则
            </span>
            <span className="text-xs text-[var(--color-muted)] tabular-nums" data-testid="subscription-rules-count">
              {rules === null ? "格式无效" : `${rules.length} 条`}
            </span>
          </div>
          {invalid ? (
            <span
              data-testid="subscription-rules-invalid"
              className="text-xs"
              style={{ color: "light-dark(var(--color-warning-content), var(--color-warning))" }}
            >
              {rules === null
                ? "事件规则格式无效（不会被静默忽略或放宽）"
                : rules.length === 0
                  ? "事件规则为空（不会被静默忽略或放宽）"
                  : "事件规则格式无效（不会被静默忽略或放宽）"}
            </span>
          ) : null}
          {rules?.map((entry, ruleIndex) => {
            const type = storedRuleType(entry);
            const record = typeof entry === "object" && entry !== null ? (entry as StoredRuleLike) : {};
            const conditions = Array.isArray(record.conditions) ? record.conditions : [];
            return (
              <div
                key={ruleIndex}
                data-testid={`subscription-rule-${ruleIndex + 1}`}
                className="flex flex-wrap items-center gap-1"
              >
                <span className="text-[11px] font-bold text-[var(--color-muted)]">第 {ruleIndex + 1} 条</span>
                {type !== null ? (
                  <span
                    data-testid={`subscription-rule-${ruleIndex + 1}-type`}
                    className="ec-badge ec-badge-soft font-mono-code"
                  >
                    {type}
                  </span>
                ) : (
                  <span
                    data-testid={`subscription-rule-${ruleIndex + 1}-invalid`}
                    className="text-xs"
                    style={{ color: "light-dark(var(--color-warning-content), var(--color-warning))" }}
                  >
                    格式无效（缺少 type）
                  </span>
                )}
                {conditions.length > 0 ? (
                  conditions.map((condition, conditionIndex) => (
                    <span
                      key={conditionIndex}
                      data-testid={`subscription-rule-${ruleIndex + 1}-condition-${conditionIndex + 1}`}
                      className="ec-badge ec-badge-outline-warning font-mono-code"
                    >
                      {formatConditionSummary(
                        typeof condition === "object" && condition !== null
                          ? (condition as { field?: unknown; operator?: unknown; values?: unknown })
                          : {},
                      )}
                    </span>
                  ))
                ) : (
                  <span className="text-[11px] text-[var(--color-muted)]">无条件</span>
                )}
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-wrap gap-1" data-testid="subscription-filter">
      {scopeBadge}
      {filter?.types?.length ? (
        filter.types.map((t) => (
          <span key={t} className="ec-badge ec-badge-soft font-mono-code">
            {t}
          </span>
        ))
      ) : (
        <span className="text-xs text-[var(--color-muted)]">全部类型</span>
      )}
    </div>
  );
}
