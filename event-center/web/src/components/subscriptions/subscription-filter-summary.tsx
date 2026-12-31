import {
  formatConditionSummary,
  hasSubscriptionRules,
  type SubscriptionFilterLike,
} from "../../lib/github-event-selection.ts";

type StoredRuleLike = {
  types?: unknown;
  conditions?: unknown;
};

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
    return (
      <div className="flex flex-wrap gap-1" data-testid="subscription-filter">
        {scopeBadge}
        <div
          className="space-y-1"
          data-testid="subscription-rule-groups"
          aria-label="分组筛选规则"
        >
          <div className="flex flex-wrap items-center gap-1">
            <span className="ec-badge ec-badge-soft" data-testid="subscription-rules-badge">
              分组规则
            </span>
            <span className="text-xs text-[var(--color-muted)] tabular-nums">
              {rules === null ? "格式无效" : `${rules.length} 组`}
            </span>
          </div>
          {rules === null ? (
            <span className="text-xs" style={{ color: "light-dark(var(--color-warning-content), var(--color-warning))" }}>
              分组规则格式无效（不会被静默忽略或放宽）
            </span>
          ) : (
            rules.map((entry, groupIndex) => {
              const rule: StoredRuleLike =
                typeof entry === "object" && entry !== null ? (entry as StoredRuleLike) : {};
              const types = Array.isArray(rule.types)
                ? rule.types.filter((t): t is string => typeof t === "string")
                : [];
              const conditions = Array.isArray(rule.conditions) ? rule.conditions : [];
              return (
                <div
                  key={groupIndex}
                  data-testid={`subscription-rule-group-${groupIndex + 1}`}
                  className="flex flex-wrap items-center gap-1"
                >
                  <span className="text-[11px] font-bold text-[var(--color-muted)]">
                    第 {groupIndex + 1} 组
                  </span>
                  {types.length > 0 ? (
                    types.map((token) => (
                      <span
                        key={token}
                        data-testid={`subscription-rule-group-${groupIndex + 1}-type`}
                        className="ec-badge ec-badge-soft font-mono-code"
                      >
                        {token}
                      </span>
                    ))
                  ) : (
                    <span className="text-xs text-[var(--color-muted)]">无事件类型</span>
                  )}
                  {conditions.length > 0 ? (
                    conditions.map((condition, conditionIndex) => (
                      <span
                        key={conditionIndex}
                        data-testid={`subscription-rule-group-${groupIndex + 1}-condition-${conditionIndex + 1}`}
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
            })
          )}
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
