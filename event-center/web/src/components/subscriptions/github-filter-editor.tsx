import { Search } from "lucide-react";
import { useState } from "react";
import {
  addCustomTypes,
  addRuleGroup,
  collapseRulesToSingleDraft,
  convertDraftToRules,
  GITHUB_EVENT_CATALOG,
  groupWildcardToken,
  isLegacyScope,
  legacyAllowedTypes,
  MAX_RULE_GROUPS,
  removeRuleGroup,
  setSelectionMode,
  splitLegacyTokens,
  unknownTokens,
  updateRuleConditions,
  updateRuleTypes,
  type ConditionDraft,
  type GitHubCatalogGroup,
  type GitHubFilterDraft,
  type GitHubScopeMode,
} from "../../lib/github-event-selection.ts";
import { ConditionEditor } from "./condition-editor.tsx";

type GitHubFilterEditorProps = {
  draft: GitHubFilterDraft;
  onChange: (draft: GitHubFilterDraft) => void;
  scopeMode: GitHubScopeMode;
  upgradeConfirmed: boolean;
  onUpgradeChange: (confirmed: boolean) => void;
  conditions?: readonly ConditionDraft[];
  onConditionsChange?: (conditions: ConditionDraft[]) => void;
};

function countGroupSelections(group: GitHubCatalogGroup, types: readonly string[]): { hasSelection: boolean; badge: string } {
  if (!group.wildcard) {
    const selected = types.includes(`github.${group.event}`);
    return { hasSelection: selected, badge: selected ? "已选" : "0/1" };
  }
  const wildcard = groupWildcardToken(group.event);
  if (types.includes(wildcard)) {
    return { hasSelection: true, badge: "全部" };
  }
  let count = 0;
  for (const action of group.actions) {
    if (types.includes(`github.${group.event}.${action}`)) count += 1;
  }
  return { hasSelection: count > 0, badge: `${count}/${group.actions.length}` };
}

function initialActiveCategory(types: readonly string[]): string {
  const pr = GITHUB_EVENT_CATALOG.find((g) => g.event === "pull_request");
  if (pr && countGroupSelections(pr, types).hasSelection) return pr.event;
  const firstSelected = GITHUB_EVENT_CATALOG.find((g) => countGroupSelections(g, types).hasSelection);
  return firstSelected?.event ?? "pull_request";
}

type GitHubTypePickerProps = {
  types: readonly string[];
  onChange: (types: string[]) => void;
  scopeMode: GitHubScopeMode;
  upgradeConfirmed: boolean;
  idPrefix?: string;
  labelPrefix?: string;
  disabled?: boolean;
};

function GitHubTypePicker({
  types,
  onChange,
  scopeMode,
  upgradeConfirmed,
  idPrefix = "gh",
  labelPrefix = "",
  disabled = false,
}: GitHubTypePickerProps) {
  const [activeCategory, setActiveCategory] = useState<string>(() => initialActiveCategory(types));
  const [searchQuery, setSearchQuery] = useState("");
  const [customInput, setCustomInput] = useState("");
  const [customError, setCustomError] = useState<string | null>(null);

  const legacy = isLegacyScope(scopeMode);
  const legacyExactOnly = legacy && !upgradeConfirmed;
  const legacyParts = legacyExactOnly ? splitLegacyTokens(scopeMode, types) : null;
  const customTokens = unknownTokens(types);
  const isAllMode = disabled;
  const prefixLabel = labelPrefix ? `${labelPrefix} ` : "";
  const customTypesInputId = idPrefix === "gh" ? "github-custom-types" : `${idPrefix}-custom-types`;
  const customTypesHelpId = `${customTypesInputId}-hint`;

  const toggleToken = (token: string) => {
    if (types.includes(token)) onChange(types.filter((t) => t !== token));
    else onChange([...types, token]);
  };

  const handleAddCustom = () => {
    const result = addCustomTypes({ mode: "selected", types: [...types] }, customInput);
    if (!result.ok) {
      setCustomError(result.error);
      return;
    }
    setCustomError(null);
    setCustomInput("");
    onChange(result.draft.types);
  };

  const trimmedSearch = searchQuery.trim().toLowerCase();
  const filteredCatalog = trimmedSearch
    ? GITHUB_EVENT_CATALOG.filter((group) => {
        const pattern = group.wildcard ? groupWildcardToken(group.event) : `github.${group.event}`;
        return (
          group.label.toLowerCase().includes(trimmedSearch) ||
          group.event.toLowerCase().includes(trimmedSearch) ||
          pattern.toLowerCase().includes(trimmedSearch) ||
          group.actions.some((action) => action.toLowerCase().includes(trimmedSearch))
        );
      })
    : GITHUB_EVENT_CATALOG;

  if (legacyExactOnly) {
    if (isAllMode || !legacyParts) return null;
    return (
      <div className="p-4 space-y-3">
        <div>
          <div className="text-xs font-bold mb-1.5">旧作用域允许的精确类型（可多选）</div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
            {legacyAllowedTypes(scopeMode).map((token) => (
              <label key={token} className="inline-flex items-center gap-2 text-xs cursor-pointer">
                <input
                  type="checkbox"
                  className="ec-check shrink-0"
                  name={`${idPrefix}-types`}
                  value={token}
                  checked={types.includes(token)}
                  onChange={() => toggleToken(token)}
                />
                <span className="font-mono-code truncate">{token}</span>
              </label>
            ))}
          </div>
        </div>
        {legacyParts.otherExact.length > 0 && (
          <div>
            <div className="text-xs font-bold mb-1.5">其它已存精确类型（旧作用域下不匹配）</div>
            <div className="flex flex-wrap gap-1.5">
              {legacyParts.otherExact.map((token) => (
                <span key={token} className="ec-badge ec-badge-outline-warning font-mono-code">
                  <span>{token}</span>
                  <button
                    type="button"
                    aria-label={`${prefixLabel}移除 ${token}`}
                    className="ml-0.5 cursor-pointer"
                    onClick={() => onChange(types.filter((t) => t !== token))}
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          </div>
        )}
        {legacyParts.wildcards.length > 0 && (
          <div>
            <div className="text-xs font-bold mb-1.5">已存通配符（旧作用域下不生效）</div>
            <div className="flex flex-wrap gap-1.5">
              {legacyParts.wildcards.map((token) => (
                <span key={token} className="ec-badge ec-badge-outline-warning font-mono-code">
                  <span>{token}</span>
                  <button
                    type="button"
                    aria-label={`${prefixLabel}移除 ${token}`}
                    className="ml-0.5 cursor-pointer"
                    onClick={() => onChange(types.filter((t) => t !== token))}
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          </div>
        )}
      </div>
    );
  }

  return (
    <>
      {/* Master-Detail Split Event Picker */}
      <div
        className={`grid grid-cols-1 md:grid-cols-12 transition-opacity ${
          isAllMode ? "opacity-45 pointer-events-none select-none" : ""
        }`}
        aria-disabled={isAllMode ? "true" : undefined}
      >
        {/* Left Pane: Search + Categories */}
        <div className="md:col-span-5 border-b md:border-b-0 md:border-r border-[var(--color-border)] flex flex-col bg-[var(--color-base-200)]/50">
          <div className="p-2 border-b border-[var(--color-border)]">
            <div className="relative flex items-center">
              <Search
                className="w-3.5 h-3.5 text-[var(--color-muted)] absolute left-2.5 pointer-events-none"
                aria-hidden="true"
              />
              <input
                id={`${idPrefix}-type-search`}
                type="search"
                aria-label={labelPrefix ? `筛选${labelPrefix}事件类型` : "筛选事件类型"}
                placeholder="筛选事件类型，如 pull_request"
                className="ec-input !min-h-[1.875rem] !py-1 !pl-8 !pr-2.5 !text-xs"
                disabled={isAllMode}
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
            </div>
          </div>
          <div
            role="tablist"
            aria-label="GitHub 事件分类"
            aria-orientation="vertical"
            className="flex-1 overflow-y-auto p-1.5 space-y-1 max-h-[216px]"
          >
            {filteredCatalog.length > 0 ? (
              filteredCatalog.map((group) => {
                const isActive = group.event === activeCategory;
                const { hasSelection, badge } = countGroupSelections(group, types);
                return (
                  <button
                    key={group.event}
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    aria-controls={`${idPrefix}-panel-${group.event}`}
                    id={`${idPrefix}-tab-${group.event}`}
                    disabled={isAllMode}
                    onClick={() => setActiveCategory(group.event)}
                    className={`w-full flex items-center justify-between gap-2 px-2.5 py-2 rounded-[var(--radius-field)] text-left cursor-pointer transition-colors ${
                      isActive
                        ? "bg-[var(--color-base-100)] border border-[var(--color-border-strong)] font-semibold text-[var(--color-base-content)]"
                        : "border border-transparent hover:bg-[var(--color-surface-hover)] text-[var(--color-base-content)]"
                    }`}
                  >
                    <span className="flex items-center gap-2 min-w-0">
                      <span
                        className={`w-2 h-2 rounded-full shrink-0 ${
                          hasSelection ? "bg-[var(--color-primary)]" : "bg-[var(--color-border-strong)]"
                        }`}
                        aria-hidden="true"
                      />
                      <span className="text-xs truncate">{group.label}</span>
                    </span>
                    <span className="font-mono-code text-xs text-[var(--color-muted)] tabular-nums shrink-0">
                      {badge}
                    </span>
                  </button>
                );
              })
            ) : (
              <div className="px-2.5 py-4 text-center text-xs text-[var(--color-muted)]">
                未找到匹配的事件类型
              </div>
            )}
          </div>
        </div>

        {/* Right Pane: Action Grids (all panels mounted with hidden for SSR test parity) */}
        <div className="md:col-span-7 flex flex-col bg-[var(--color-base-100)]">
          {GITHUB_EVENT_CATALOG.map((group) => {
            const isActive = group.event === activeCategory;
            const wildcard = groupWildcardToken(group.event);
            const exactEvent = `github.${group.event}`;
            const groupChecked = group.wildcard && types.includes(wildcard);
            return (
              <div
                key={group.event}
                role="tabpanel"
                id={`${idPrefix}-panel-${group.event}`}
                aria-labelledby={`${idPrefix}-tab-${group.event}`}
                hidden={!isActive}
                className={isActive ? "flex flex-col flex-1 min-h-0" : "hidden"}
              >
                <div className="px-4 py-2.5 border-b border-[var(--color-border)] flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="text-sm font-bold whitespace-nowrap">{group.label}</span>
                    <code className="font-mono-code text-xs text-[var(--color-muted)] truncate">
                      {group.wildcard ? wildcard : exactEvent}
                    </code>
                  </div>
                  {group.wildcard ? (
                    <label className="inline-flex items-center gap-1.5 cursor-pointer shrink-0">
                      <input
                        type="checkbox"
                        className="ec-check shrink-0"
                        name={`${idPrefix}-types`}
                        value={wildcard}
                        checked={groupChecked}
                        disabled={isAllMode}
                        onChange={() => toggleToken(wildcard)}
                      />
                      <span className="text-xs font-semibold">全部动作（含未来新增动作）</span>
                    </label>
                  ) : (
                    <label className="inline-flex items-center gap-1.5 cursor-pointer shrink-0">
                      <input
                        type="checkbox"
                        className="ec-check shrink-0"
                        name={`${idPrefix}-types`}
                        value={exactEvent}
                        checked={types.includes(exactEvent)}
                        disabled={isAllMode}
                        onChange={() => toggleToken(exactEvent)}
                      />
                      <span className="text-xs font-semibold">订阅此事件</span>
                    </label>
                  )}
                </div>

                <div className="flex-1 overflow-y-auto p-4 grid grid-cols-1 sm:grid-cols-2 gap-x-3 gap-y-2 content-start max-h-[216px]">
                  {group.actions.length === 0 ? (
                    <div className="col-span-full py-4 text-xs text-[var(--color-muted)]">
                      此事件类型无子动作（action），勾选右上角即可订阅 {exactEvent}。
                    </div>
                  ) : (
                    group.actions.map((action) => {
                      const token = `github.${group.event}.${action}`;
                      const checked = groupChecked || types.includes(token);
                      return (
                        <label
                          key={token}
                          className="inline-flex items-center gap-2 cursor-pointer select-none min-w-0"
                        >
                          <input
                            type="checkbox"
                            className="ec-check shrink-0"
                            name={`${idPrefix}-types`}
                            value={token}
                            checked={checked}
                            disabled={isAllMode || groupChecked}
                            onChange={() => toggleToken(token)}
                          />
                          <span className="font-mono-code text-xs truncate" title={action}>
                            {action}
                          </span>
                        </label>
                      );
                    })
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Custom Event Types Bar */}
      {!isAllMode && (
        <div className="px-4 py-3 border-t border-[var(--color-border)] bg-[var(--color-base-200)]/40 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="text-xs font-bold" htmlFor={customTypesInputId}>
              自定义事件类型（精确类型或 github.&lt;event&gt;.*，逗号分隔）
            </label>
            <span id={customTypesHelpId} className="text-xs text-[var(--color-muted)]">
              {labelPrefix ? "空选择时需选择类型；空组不会被保存" : "空选择时需选择类型或切换为全部事件"}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <input
              id={customTypesInputId}
              aria-describedby={customTypesHelpId}
              className="ec-input font-mono-code text-xs flex-1"
              value={customInput}
              onChange={(e) => setCustomInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  handleAddCustom();
                }
              }}
              placeholder="github.pull_request.future_action"
            />
            <button
              type="button"
              className="ec-btn shrink-0"
              data-testid={`${idPrefix}-add-custom-type`}
              onClick={handleAddCustom}
            >
              添加自定义类型
            </button>
          </div>
          {customError && (
            <p
              role="alert"
              className="text-xs m-0"
              style={{ color: "light-dark(var(--color-error-content), var(--color-error))" }}
            >
              {customError}
            </p>
          )}
          {customTokens.length > 0 && (
            <div className="flex flex-wrap gap-1.5 pt-0.5">
              {customTokens.map((token) => (
                <span
                  key={token}
                  className="ec-badge ec-badge-soft !bg-[var(--color-base-100)] !border-[var(--color-border-strong)] font-mono-code"
                >
                  <span>{token}</span>
                  <button
                    type="button"
                    aria-label={`${prefixLabel}移除 ${token}`}
                    className="ml-0.5 text-[var(--color-muted)] hover:text-[var(--color-base-content)] cursor-pointer"
                    onClick={() => onChange(types.filter((t) => t !== token))}
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          )}
        </div>
      )}
    </>
  );
}

export function GitHubFilterEditor({
  draft,
  onChange,
  scopeMode,
  upgradeConfirmed,
  onUpgradeChange,
  conditions = [],
  onConditionsChange,
}: GitHubFilterEditorProps) {
  const legacy = isLegacyScope(scopeMode);
  const rulesMode = draft.mode === "rules";
  const isAllMode = draft.mode === "all";
  const canConvertToRules = draft.mode === "selected" && draft.types.length > 0;
  const collapse = rulesMode ? collapseRulesToSingleDraft(draft.rules) : null;

  const countText = rulesMode
    ? `已选 ${draft.rules.length} 组分组规则`
    : isAllMode
      ? "全部事件模式"
      : `已选 ${draft.types.length} 条规则`;

  const handleSwitchToGrouped = () => {
    if (draft.mode !== "selected" || draft.types.length === 0) return;
    const converted = convertDraftToRules(draft, conditions);
    if (!converted.ok) return;
    onConditionsChange?.([]);
    onChange(converted.draft);
  };

  const handleSwitchToSingle = () => {
    if (draft.mode !== "rules") return;
    const collapsed = collapseRulesToSingleDraft(draft.rules);
    if (!collapsed.ok) return;
    onConditionsChange?.(collapsed.conditions);
    onChange(collapsed.draft);
  };

  return (
    <div
      className="rounded-[var(--radius-box)] border border-[var(--color-border)] bg-[var(--color-base-100)] overflow-hidden"
      data-testid="github-filter-editor"
      data-rule-mode={draft.mode}
    >
      {/* Header bar */}
      <div className="px-4 py-2.5 bg-[var(--color-base-200)] border-b border-[var(--color-border)] flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="text-xs font-bold">GitHub 事件筛选</span>
          <span className="ec-badge ec-badge-soft font-mono-code !bg-[var(--color-base-100)]">
            <span>{scopeMode}</span>
          </span>
        </div>
        <span
          data-testid="filter-count-badge"
          className="ec-badge bg-[var(--color-base-100)] text-[var(--color-base-content)] !border-[var(--color-border-strong)] tabular-nums"
        >
          <span>{countText}</span>
        </span>
      </div>

      {/* Legacy scope warning */}
      {legacy && (
        <div className="px-4 py-3 border-b border-[var(--color-border)] bg-[var(--color-base-100)]">
          <div className="ec-alert ec-alert-warning-dashed flex-col gap-1.5 text-xs" role="note">
            <div className="font-bold">旧版兼容作用域（{scopeMode}）：仅精确匹配</div>
            <p className="m-0">
              通配符 * 与 github.&lt;event&gt;.* 在旧作用域下不生效，旧接收器只允许以下类型：
              {legacyAllowedTypes(scopeMode).join("、")}
              ；payload.draft 为 true 的 github.release.published 被排除。
            </p>
            {upgradeConfirmed ? (
              <p className="m-0">
                升级后：保存时发送 upgrade_scope，改为当前 GitHub 作用域；通配符将生效，旧类型限制解除，已有通配符（如
                github.pull_request.*）会立即匹配更多事件。
              </p>
            ) : (
              <p className="m-0">
                未确认升级：保存会保留 {scopeMode} 标记与旧精确语义，不发送 upgrade_scope。
              </p>
            )}
            <label className="flex items-start gap-2 pt-1 cursor-pointer">
              <input
                type="checkbox"
                name="upgrade_scope"
                className="ec-check mt-0.5 shrink-0"
                checked={upgradeConfirmed}
                onChange={(e) => onUpgradeChange(e.target.checked)}
              />
              <span>我确认升级到当前 GitHub 作用域（upgrade_scope）：解除旧类型限制并让通配符生效，可能扩大匹配范围</span>
            </label>
          </div>
        </div>
      )}

      {/* Rule mode selector */}
      <fieldset className="px-4 py-2.5 border-b border-[var(--color-border)] flex flex-wrap items-center gap-x-5 gap-y-2 m-0 border-x-0 border-t-0">
        <legend className="sr-only">规则模式</legend>
        <span className="text-xs font-bold text-[var(--color-muted)]" aria-hidden="true">
          规则模式
        </span>
        <label className="inline-flex items-center gap-2 text-xs cursor-pointer">
          <input
            type="radio"
            name="github-rule-mode"
            id="github-rule-mode-single"
            className="ec-radio"
            value="single"
            checked={!rulesMode}
            disabled={rulesMode && collapse !== null && !collapse.ok}
            onChange={handleSwitchToSingle}
          />
          <span>统一规则</span>
        </label>
        <label className="inline-flex items-center gap-2 text-xs cursor-pointer">
          <input
            type="radio"
            name="github-rule-mode"
            id="github-rule-mode-grouped"
            className="ec-radio"
            value="grouped"
            checked={rulesMode}
            disabled={!rulesMode && !canConvertToRules}
            onChange={handleSwitchToGrouped}
          />
          <span>分组规则（组间 OR，组内条件 AND）</span>
        </label>
        {rulesMode && collapse && !collapse.ok && (
          <p
            role="note"
            data-testid="rule-collapse-blocked"
            className="text-xs m-0 basis-full"
            style={{ color: "light-dark(var(--color-warning-content), var(--color-warning))" }}
          >
            {collapse.error}
          </p>
        )}
        {!rulesMode && !canConvertToRules && (
          <p
            role="note"
            data-testid={isAllMode ? "rules-from-all-blocked" : "rules-from-empty-blocked"}
            className="text-xs m-0 basis-full text-[var(--color-muted)]"
          >
            {isAllMode
              ? "全部事件不能直接切换为分组规则；请先显式选择事件类型，避免把全部事件误当成某一组而放宽或收窄匹配。"
              : "空选择不能直接切换为分组规则；请先选择至少一个事件类型，空选择不会被保存为全量匹配。"}
          </p>
        )}
      </fieldset>

      {rulesMode ? (
        <div className="p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-xs space-y-1">
              <p className="m-0">
                组间任一命中即可（OR）；组内所选事件类型任一命中（OR）；组内条件必须全部满足（AND）。组内条件替代旧版全局条件，只作用于本组类型；排除作者对所有组生效。
              </p>
              <p className="m-0 text-[var(--color-muted)]">
                每组至少 1 个类型、最多 {MAX_RULE_GROUPS} 组；缺失类型的组不会被静默忽略，也不会保存为全量匹配。
              </p>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <span
                className="ec-badge ec-badge-soft font-mono-code !bg-[var(--color-base-100)] tabular-nums"
                data-testid="rule-group-count"
              >
                {draft.rules.length}/{MAX_RULE_GROUPS} 组
              </span>
              <button
                type="button"
                className="ec-btn ec-btn-sm"
                data-testid="add-rule-group"
                disabled={draft.rules.length >= MAX_RULE_GROUPS}
                onClick={() => onChange({ ...draft, rules: addRuleGroup(draft.rules) })}
              >
                添加分组
              </button>
            </div>
          </div>

          {draft.rules.length === 0 && (
            <p role="alert" className="text-xs m-0" style={{ color: "light-dark(var(--color-error-content), var(--color-error))" }}>
              分组规则至少需要 1 组；不会被保存为全量匹配。
            </p>
          )}

          {draft.rules.map((rule, index) => (
            <section
              key={index}
              data-testid={`rule-group-${index + 1}`}
              aria-label={`第 ${index + 1} 组`}
              className="rounded-[var(--radius-field)] border border-[var(--color-border-strong)] bg-[var(--color-base-100)] overflow-hidden"
            >
              <div className="px-3 py-2 bg-[var(--color-base-200)] border-b border-[var(--color-border)] flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <h4 className="text-xs font-bold m-0">第 {index + 1} 组</h4>
                  <span className="ec-badge ec-badge-soft font-mono-code !bg-[var(--color-base-100)] tabular-nums">
                    {rule.types.length} 个类型 · {rule.conditions.length} 个条件
                  </span>
                </div>
                <button
                  type="button"
                  className="ec-btn ec-btn-ghost ec-btn-sm"
                  data-testid={`remove-rule-group-${index + 1}`}
                  aria-label={`删除第 ${index + 1} 组`}
                  disabled={draft.rules.length <= 1}
                  onClick={() => onChange({ ...draft, rules: removeRuleGroup(draft.rules, index) })}
                >
                  删除分组
                </button>
              </div>
              <div className="p-3 space-y-2.5">
                <div className="rounded-[var(--radius-field)] border border-[var(--color-border)] overflow-hidden">
                  {rule.types.length === 0 && (
                    <p
                      role="note"
                      data-testid={`rule-group-${index + 1}-empty`}
                      className="text-xs m-0 px-3 py-2 border-b border-[var(--color-border)]"
                      style={{ color: "light-dark(var(--color-warning-content), var(--color-warning))" }}
                    >
                      第 {index + 1} 组至少需要 1 个事件类型；空组不会被保存为全量匹配。
                    </p>
                  )}
                  <GitHubTypePicker
                    types={rule.types}
                    onChange={(next) => onChange({ ...draft, rules: updateRuleTypes(draft.rules, index, next) })}
                    scopeMode={scopeMode}
                    upgradeConfirmed={upgradeConfirmed}
                    idPrefix={`group-${index + 1}`}
                    labelPrefix={`第 ${index + 1} 组`}
                  />
                </div>
                <ConditionEditor
                  conditions={rule.conditions}
                  onChange={(next) => onChange({ ...draft, rules: updateRuleConditions(draft.rules, index, next) })}
                  heading={`第 ${index + 1} 组事件条件（可选）`}
                  idPrefix={`group-${index + 1}-condition`}
                  labelPrefix={`第 ${index + 1} 组 条件`}
                  testIdPrefix={`group-${index + 1}`}
                />
              </div>
            </section>
          ))}
        </div>
      ) : (
        <>
          {/* Match mode radio bar */}
          <fieldset className="px-4 py-2.5 border-b border-[var(--color-border)] flex flex-wrap items-center gap-x-5 gap-y-2 m-0 border-x-0 border-t-0">
            <legend className="sr-only">匹配模式</legend>
            <span className="text-xs font-bold text-[var(--color-muted)]" aria-hidden="true">
              匹配模式
            </span>
            <label className="inline-flex items-center gap-2 text-xs cursor-pointer">
              <input
                type="radio"
                name="github-selection-mode"
                className="ec-radio"
                value="selected"
                checked={draft.mode === "selected"}
                onChange={() => onChange(setSelectionMode(draft, "selected"))}
              />
              <span>选择事件类型</span>
            </label>
            <label className="inline-flex items-center gap-2 text-xs cursor-pointer">
              <input
                type="radio"
                name="github-selection-mode"
                className="ec-radio"
                value="all"
                checked={draft.mode === "all"}
                onChange={() => onChange(setSelectionMode(draft, "all"))}
              />
              <span>
                {legacy && !upgradeConfirmed
                  ? "全部事件（旧作用域允许的类型）"
                  : "全部事件（当前作用域内全部，包括未来新增类型）"}
              </span>
            </label>
          </fieldset>

          {/* All-events explanation bar */}
          {isAllMode && (
            <div className="px-4 py-2.5 border-b border-[var(--color-border)] bg-[var(--color-base-200)]/60 text-xs text-[var(--color-muted)]">
              {draft.types[0] === "*"
                ? "全部事件：保留已存的通配符 *，匹配当前作用域内全部事件。"
                : "全部事件：保存时显式发送 types: []。空的选择不会被静默当成全部事件。"}
            </div>
          )}

          <GitHubTypePicker
            types={draft.types}
            onChange={(types) => onChange({ ...draft, mode: "selected", types })}
            scopeMode={scopeMode}
            upgradeConfirmed={upgradeConfirmed}
            idPrefix="gh"
            disabled={isAllMode}
          />
        </>
      )}
    </div>
  );
}
