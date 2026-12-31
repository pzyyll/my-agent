import { Fragment, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  HelpCircle,
  Pencil,
  Plus,
  Search,
  Trash2,
} from "lucide-react";
import {
  addCustomTypes,
  addRule,
  collapseRulesToSingleDraft,
  convertDraftToRules,
  describeGitHubRuleScope,
  duplicateRule,
  formatConditionDraftSummary,
  GITHUB_EVENT_CATALOG,
  groupWildcardToken,
  isLegacyScope,
  legacyAllowedTypes,
  MAX_RULES,
  parseSingleRuleType,
  removeRule,
  setSelectionMode,
  splitLegacyTokens,
  unknownTokens,
  updateRuleConditions,
  updateRuleType,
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
  singleSelection?: boolean;
};

function GitHubTypePicker({
  types,
  onChange,
  scopeMode,
  upgradeConfirmed,
  idPrefix = "gh",
  labelPrefix = "",
  disabled = false,
  singleSelection = false,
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

  const choiceInputType = singleSelection ? "radio" : "checkbox";
  const choiceInputName = singleSelection ? `${idPrefix}-type` : `${idPrefix}-types`;

  const toggleToken = (token: string) => {
    if (singleSelection) {
      if (types.length === 1 && types[0] === token) return;
      onChange([token]);
      return;
    }
    if (types.includes(token)) onChange(types.filter((t) => t !== token));
    else onChange([...types, token]);
  };

  const handleAddCustom = () => {
    if (singleSelection) {
      const parsed = parseSingleRuleType(customInput);
      if (!parsed.ok) {
        setCustomError(parsed.error);
        return;
      }
      setCustomError(null);
      setCustomInput("");
      onChange([parsed.type]);
      return;
    }
    const result = addCustomTypes({ mode: "selected", types: [...types] }, customInput);
    if (!result.ok) {
      setCustomError(result.error);
      return;
    }
    setCustomError(null);
    setCustomInput("");
    onChange(result.draft.mode === "selected" ? result.draft.types : [...types]);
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
          <div className="text-xs font-bold mb-1.5">
            {singleSelection ? "旧作用域允许的精确类型（单选）" : "旧作用域允许的精确类型（可多选）"}
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
            {legacyAllowedTypes(scopeMode).map((token) => (
              <label key={token} className="inline-flex items-center gap-2 text-xs cursor-pointer">
                <input
                  type={choiceInputType}
                  className={singleSelection ? "ec-radio shrink-0" : "ec-check shrink-0"}
                  name={choiceInputName}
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
                        type={choiceInputType}
                        className={singleSelection ? "ec-radio shrink-0" : "ec-check shrink-0"}
                        name={choiceInputName}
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
                        type={choiceInputType}
                        className={singleSelection ? "ec-radio shrink-0" : "ec-check shrink-0"}
                        name={choiceInputName}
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
                      此事件类型无子动作（action），选择右上角即可订阅 {exactEvent}。
                    </div>
                  ) : (
                    group.actions.map((action) => {
                      const token = `github.${group.event}.${action}`;
                      const checked = singleSelection ? types.includes(token) : groupChecked || types.includes(token);
                      return (
                        <label
                          key={token}
                          className="inline-flex items-center gap-2 cursor-pointer select-none min-w-0"
                        >
                          <input
                            type={choiceInputType}
                            className={singleSelection ? "ec-radio shrink-0" : "ec-check shrink-0"}
                            name={choiceInputName}
                            value={token}
                            checked={checked}
                            disabled={isAllMode || (!singleSelection && groupChecked)}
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
              {singleSelection
                ? "自定义事件类型（精确类型、* 或 github.\u003cevent\u003e.*；每条规则一个）"
                : "自定义事件类型（精确类型或 github.\u003cevent\u003e.*，逗号分隔）"}
            </label>
            <span id={customTypesHelpId} className="text-xs text-[var(--color-muted)]">
              {singleSelection
                ? "选择新事件类型会替换本条规则当前类型"
                : labelPrefix
                  ? "空选择时需选择类型；空规则不会被保存"
                  : "空选择时需选择类型或切换为全部事件"}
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

function SingleRuleTypePicker({
  types,
  onChange,
  scopeMode,
  upgradeConfirmed,
  idPrefix,
  labelPrefix,
}: {
  types: readonly string[];
  onChange: (types: string[]) => void;
  scopeMode: GitHubScopeMode;
  upgradeConfirmed: boolean;
  idPrefix: string;
  labelPrefix: string;
}) {
  const [activeCategory, setActiveCategory] = useState<string>(() => initialActiveCategory(types));
  const [searchQuery, setSearchQuery] = useState("");
  const [customOpen, setCustomOpen] = useState(() => unknownTokens(types).length > 0);
  const [customInput, setCustomInput] = useState("");
  const [customError, setCustomError] = useState<string | null>(null);

  const legacy = isLegacyScope(scopeMode);
  const legacyExactOnly = legacy && !upgradeConfirmed;
  const legacyParts = legacyExactOnly ? splitLegacyTokens(scopeMode, types) : null;
  const customTokens = unknownTokens(types);
  const customTypesInputId = `${idPrefix}-custom-types`;
  const customTypesHelpId = `${customTypesInputId}-hint`;
  const choiceInputName = `${idPrefix}-type`;

  const selectToken = (token: string) => {
    if (types.length === 1 && types[0] === token) return;
    onChange([token]);
  };

  const handleAddCustom = () => {
    const parsed = parseSingleRuleType(customInput);
    if (!parsed.ok) {
      setCustomError(parsed.error);
      return;
    }
    setCustomError(null);
    setCustomInput("");
    onChange([parsed.type]);
  };

  if (legacyExactOnly && legacyParts) {
    return (
      <div className="space-y-2.5">
        <div>
          <div className="text-xs font-bold mb-1.5">旧作用域允许的精确类型（单选）</div>
          <div className="flex flex-wrap gap-1.5">
            {legacyAllowedTypes(scopeMode).map((token) => {
              const checked = types.includes(token);
              return (
                <label key={token} className="ec-pill-chip font-mono-code" data-selected={checked ? "true" : undefined}>
                  <input
                    type="radio"
                    className="sr-only"
                    name={choiceInputName}
                    value={token}
                    checked={checked}
                    onChange={() => selectToken(token)}
                  />
                  <span>{token}</span>
                </label>
              );
            })}
          </div>
        </div>
        {legacyParts.otherExact.length > 0 && (
          <div>
            <div className="text-xs font-bold mb-1">其它已存精确类型（旧作用域下不匹配）</div>
            <div className="flex flex-wrap gap-1.5">
              {legacyParts.otherExact.map((token) => (
                <span key={token} className="ec-badge ec-badge-outline-warning font-mono-code">
                  <span>{token}</span>
                  <button
                    type="button"
                    aria-label={`${labelPrefix} 移除 ${token}`}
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
            <div className="text-xs font-bold mb-1">已存通配符（旧作用域下不生效）</div>
            <div className="flex flex-wrap gap-1.5">
              {legacyParts.wildcards.map((token) => (
                <span key={token} className="ec-badge ec-badge-outline-warning font-mono-code">
                  <span>{token}</span>
                  <button
                    type="button"
                    aria-label={`${labelPrefix} 移除 ${token}`}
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

  const activeGroup =
    filteredCatalog.find((g) => g.event === activeCategory) ??
    filteredCatalog[0] ??
    GITHUB_EVENT_CATALOG.find((g) => g.event === activeCategory) ??
    GITHUB_EVENT_CATALOG[0]!;
  const activeWildcard = groupWildcardToken(activeGroup.event);
  const activeExact = `github.${activeGroup.event}`;
  const showCustomBar = customOpen || customTokens.length > 0 || customError !== null;

  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-bold">事件类型（单选）</span>
        <div className="flex flex-wrap items-center gap-1.5">
          <div className="relative flex items-center">
            <Search
              className="w-3.5 h-3.5 text-[var(--color-muted)] absolute left-2.5 pointer-events-none"
              aria-hidden="true"
            />
            <input
              id={`${idPrefix}-type-search`}
              type="search"
              aria-label={`筛选${labelPrefix}事件类型`}
              placeholder="筛选 13 类 GitHub 事件…"
              className="ec-input !min-h-[1.875rem] !py-1 !pl-8 !pr-2.5 !text-xs !w-52"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
          </div>
          <button
            type="button"
            className="ec-btn ec-btn-sm"
            data-testid={`${idPrefix}-toggle-custom-type`}
            aria-expanded={showCustomBar}
            onClick={() => setCustomOpen((prev) => !prev)}
          >
            <Code2 className="w-3.5 h-3.5" aria-hidden="true" />
            <span>自定义类型</span>
          </button>
        </div>
      </div>

      {/* Collapsible secondary custom event type input */}
      <div
        hidden={!showCustomBar}
        className="rounded-[var(--radius-field)] border border-[var(--color-border)] bg-[var(--color-base-200)]/45 p-2.5 space-y-1.5"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label className="text-xs font-bold" htmlFor={customTypesInputId}>
            自定义事件类型（精确类型、* 或 github.&lt;event&gt;.*；每条规则一个）
          </label>
          <span id={customTypesHelpId} className="text-[11px] text-[var(--color-muted)]">
            选择新事件类型会替换本条规则当前类型
          </span>
        </div>
        <div className="flex items-center gap-2">
          <input
            id={customTypesInputId}
            aria-describedby={customTypesHelpId}
            className="ec-input !min-h-[1.875rem] !py-1 font-mono-code text-xs flex-1"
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
            className="ec-btn ec-btn-sm shrink-0"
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
          <div className="flex flex-wrap gap-1.5">
            {customTokens.map((token) => (
              <span
                key={token}
                className="ec-badge ec-badge-soft !bg-[var(--color-base-100)] !border-[var(--color-border-strong)] font-mono-code"
              >
                <span>{token}</span>
                <button
                  type="button"
                  aria-label={`${labelPrefix} 移除 ${token}`}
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

      {/* Flat 2-row category pill strip (13 GitHub event categories) */}
      <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="GitHub 事件分类">
        {filteredCatalog.length > 0 ? (
          filteredCatalog.map((group) => {
            const isActive = group.event === activeGroup.event;
            const { hasSelection } = countGroupSelections(group, types);
            return (
              <button
                key={group.event}
                type="button"
                role="tab"
                aria-selected={isActive}
                onClick={() => setActiveCategory(group.event)}
                className="ec-pill-chip"
                data-active={isActive ? "true" : undefined}
                data-selected={!isActive && hasSelection ? "true" : undefined}
              >
                <span>{group.label}</span>
                {group.wildcard ? (
                  <span className="font-mono-code text-[11px] opacity-80 tabular-nums">({group.actions.length})</span>
                ) : null}
              </button>
            );
          })
        ) : (
          <span className="text-xs text-[var(--color-muted)] py-1">未找到匹配的事件类型</span>
        )}
      </div>

      {/* Action chips row for the active category */}
      <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
        <span className="text-xs font-semibold text-[var(--color-muted)] mr-0.5">动作：</span>
        {activeGroup.wildcard ? (
          <>
            <label className="ec-pill-chip" data-selected={types.includes(activeWildcard) ? "true" : undefined}>
              <input
                type="radio"
                className="sr-only"
                name={choiceInputName}
                value={activeWildcard}
                checked={types.includes(activeWildcard)}
                onChange={() => selectToken(activeWildcard)}
              />
              <span>全部动作（{activeGroup.actions.length}）</span>
            </label>
            {activeGroup.actions.map((action) => {
              const token = `github.${activeGroup.event}.${action}`;
              const checked = types.includes(token);
              return (
                <label key={token} className="ec-pill-chip font-mono-code" data-selected={checked ? "true" : undefined}>
                  <input
                    type="radio"
                    className="sr-only"
                    name={choiceInputName}
                    value={token}
                    checked={checked}
                    onChange={() => selectToken(token)}
                  />
                  <span>{action}</span>
                </label>
              );
            })}
          </>
        ) : (
          <>
            <label className="ec-pill-chip font-mono-code" data-selected={types.includes(activeExact) ? "true" : undefined}>
              <input
                type="radio"
                className="sr-only"
                name={choiceInputName}
                value={activeExact}
                checked={types.includes(activeExact)}
                onChange={() => selectToken(activeExact)}
              />
              <span>{activeExact}</span>
            </label>
            <span className="text-xs text-[var(--color-muted)]">此事件类型无子动作（action），点击即可订阅。</span>
          </>
        )}
      </div>
    </div>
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
  const [expandedIndex, setExpandedIndex] = useState<number | null>(() =>
    draft.mode === "rules" && draft.rules.length > 0 ? draft.rules.length - 1 : null,
  );

  const countText = rulesMode
    ? `已选 ${draft.rules.length} 条事件规则`
    : isAllMode
      ? "全部事件模式"
      : `已选 ${draft.types.length} 条规则`;

  const activeExpanded =
    rulesMode && expandedIndex !== null && expandedIndex >= 0 && expandedIndex < draft.rules.length
      ? expandedIndex
      : null;

  const handleSwitchToRules = () => {
    if (draft.mode !== "selected" || draft.types.length === 0) return;
    const converted = convertDraftToRules(draft, conditions);
    if (!converted.ok) return;
    onConditionsChange?.([]);
    setExpandedIndex(converted.draft.mode === "rules" && converted.draft.rules.length > 0 ? converted.draft.rules.length - 1 : null);
    onChange(converted.draft);
  };

  const handleSwitchToSingle = () => {
    if (draft.mode !== "rules") return;
    const collapsed = collapseRulesToSingleDraft(draft.rules);
    if (!collapsed.ok) return;
    onConditionsChange?.(collapsed.conditions);
    onChange(collapsed.draft);
  };

  const handleAddRule = () => {
    if (draft.mode !== "rules" || draft.rules.length >= MAX_RULES) return;
    const nextRules = addRule(draft.rules);
    setExpandedIndex(nextRules.length - 1);
    onChange({ ...draft, rules: nextRules });
  };

  const handleDuplicateRule = (index: number) => {
    if (draft.mode !== "rules" || draft.rules.length >= MAX_RULES) return;
    const nextRules = duplicateRule(draft.rules, index);
    setExpandedIndex(index + 1);
    onChange({ ...draft, rules: nextRules });
  };

  const handleRemoveRule = (index: number) => {
    if (draft.mode !== "rules") return;
    const nextRules = removeRule(draft.rules, index);
    if (activeExpanded === index) {
      setExpandedIndex(nextRules.length > 0 ? Math.min(index, nextRules.length - 1) : null);
    } else if (activeExpanded !== null && activeExpanded > index) {
      setExpandedIndex(activeExpanded - 1);
    }
    onChange({ ...draft, rules: nextRules });
  };

  return (
    <div
      className={rulesMode ? "space-y-2.5" : "rounded-[var(--radius-box)] border border-[var(--color-border)] bg-[var(--color-base-100)] overflow-hidden"}
      data-testid="github-filter-editor"
      data-rule-mode={draft.mode}
    >
      {/* Header bar + segmented rule mode switch */}
      <div
        className={
          rulesMode
            ? "rounded-[var(--radius-field)] border border-[var(--color-border)] bg-[var(--color-base-200)]/60 px-3 py-2 flex flex-wrap items-center justify-between gap-2"
            : "px-4 py-2.5 bg-[var(--color-base-200)] border-b border-[var(--color-border)] flex flex-wrap items-center justify-between gap-2"
        }
      >
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-bold">GitHub 事件筛选</span>
          <span className="ec-badge ec-badge-soft font-mono-code !bg-[var(--color-base-100)] !min-h-[1.25rem] !px-2">
            <span>{scopeMode}</span>
          </span>
          <span
            data-testid="filter-count-badge"
            className="ec-badge bg-[var(--color-base-100)] text-[var(--color-base-content)] !border-[var(--color-border-strong)] !min-h-[1.25rem] !px-2 tabular-nums"
          >
            <span>{countText}</span>
          </span>
        </div>

        <fieldset className="flex flex-wrap items-center gap-2 m-0 border-0 p-0">
          <legend className="sr-only">规则模式</legend>
          <span className="text-xs font-semibold text-[var(--color-muted)]" aria-hidden="true">
            规则模式
          </span>
          <div className="ec-segmented">
            <label
              className="ec-segmented-option"
              data-checked={!rulesMode ? "true" : undefined}
              data-disabled={rulesMode && collapse !== null && !collapse.ok ? "true" : undefined}
            >
              <input
                type="radio"
                name="github-rule-mode"
                id="github-rule-mode-single"
                className="sr-only"
                value="single"
                checked={!rulesMode}
                disabled={rulesMode && collapse !== null && !collapse.ok}
                onChange={handleSwitchToSingle}
              />
              <span>统一规则</span>
            </label>
            <label
              className="ec-segmented-option"
              data-checked={rulesMode ? "true" : undefined}
              data-disabled={!rulesMode && !canConvertToRules ? "true" : undefined}
            >
              <input
                type="radio"
                name="github-rule-mode"
                id="github-rule-mode-rules"
                className="sr-only"
                value="rules"
                checked={rulesMode}
                disabled={!rulesMode && !canConvertToRules}
                onChange={handleSwitchToRules}
              />
              <span>事件规则（每条一个事件类型，可加条件）</span>
            </label>
          </div>
          {rulesMode && (
            <details className="ec-help-disclosure">
              <summary aria-label="事件规则语义说明">
                <HelpCircle className="w-3 h-3" aria-hidden="true" />
              </summary>
              <div className="mt-2 rounded-[var(--radius-field)] border border-[var(--color-border-strong)] bg-[var(--color-base-100)] p-2.5 text-xs space-y-1 text-[var(--color-muted)]">
                <p className="m-0 text-[var(--color-base-content)]">
                  每条规则选择一个事件类型，可添加可选条件；多条规则任一命中即可（OR）；同一条规则内所有条件必须全部满足（AND）；排除作者对所有规则生效。
                </p>
                <p className="m-0">
                  每条规则 1 个事件类型、最多 {MAX_RULES} 条规则；未选择事件类型的规则不会被静默忽略，也不会保存为全量匹配。
                </p>
              </div>
            </details>
          )}
        </fieldset>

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
              ? "全部事件不能直接转换为事件规则；请先显式选择事件类型，避免把全部事件误当成某一条规则而放宽或收窄匹配。"
              : "空选择不能直接转换为事件规则；请先选择至少一个事件类型，空选择不会被保存为全量匹配。"}
          </p>
        )}
      </div>

      {/* Legacy scope warning */}
      {legacy && (
        <div className={rulesMode ? "" : "px-4 py-3 border-b border-[var(--color-border)] bg-[var(--color-base-100)]"}>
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

      {rulesMode ? (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2 px-0.5">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="font-bold">事件规则</span>
              <span
                className="ec-badge ec-badge-soft font-mono-code !bg-[var(--color-base-100)] !min-h-[1.25rem] !px-2 tabular-nums"
                data-testid="rule-count"
              >
                {draft.rules.length}/{MAX_RULES} 条
              </span>
              <span className="text-[var(--color-muted)]">· 规则间 OR · 条件间 AND</span>
            </div>
            <button
              type="button"
              className="ec-btn ec-btn-sm"
              data-testid="add-rule"
              disabled={draft.rules.length >= MAX_RULES}
              onClick={handleAddRule}
            >
              <Plus className="w-3.5 h-3.5" aria-hidden="true" />
              <span>添加规则</span>
            </button>
          </div>

          {draft.rules.length === 0 && (
            <p role="alert" className="text-xs m-0" style={{ color: "light-dark(var(--color-error-content), var(--color-error))" }}>
              事件规则至少需要 1 条；不会被保存为全量匹配。
            </p>
          )}

          <div className="space-y-1.5">
            {draft.rules.map((rule, index) => {
              const ruleType = rule.type.trim();
              const isExpanded = activeExpanded === index;
              const scope = describeGitHubRuleScope(ruleType);
              const firstCondSummary = rule.conditions.length > 0 ? formatConditionDraftSummary(rule.conditions[0]!) : null;
              return (
                <Fragment key={index}>
                  {index > 0 && (
                    <div className="ec-rule-or-divider" data-testid={`rule-or-divider-${index}`} aria-hidden="true">
                      <span className="ec-badge ec-badge-soft !min-h-[1.2rem] !px-2 !text-[10px] font-mono-code tracking-wider">
                        OR
                      </span>
                    </div>
                  )}
                  <section
                    data-testid={`rule-${index + 1}`}
                    aria-label={`第 ${index + 1} 条规则`}
                    className={`rounded-[var(--radius-field)] border bg-[var(--color-base-100)] overflow-hidden transition-colors ${
                      isExpanded ? "border-[var(--color-primary)]" : "border-[var(--color-border)]"
                    }`}
                  >
                    {/* Accordion Summary / Expanded Header */}
                    <div
                      className={`px-3 py-2 flex flex-wrap items-center justify-between gap-2 ${
                        isExpanded ? "bg-[var(--color-base-200)]/55 border-b border-[var(--color-border)]" : ""
                      }`}
                    >
                      <button
                        type="button"
                        aria-expanded={isExpanded}
                        aria-controls={`rule-${index + 1}-body`}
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
                          className={`font-mono-code text-xs truncate ${
                            ruleType ? "text-[var(--color-base-content)] font-semibold" : "font-semibold"
                          }`}
                          style={
                            !ruleType
                              ? { color: "light-dark(var(--color-warning-content), var(--color-warning))" }
                              : undefined
                          }
                        >
                          {ruleType || "未选择事件类型"} · {rule.conditions.length} 个条件
                        </span>
                        {!isExpanded && (
                          <span className="ec-badge ec-badge-soft !min-h-[1.25rem] !px-2 !text-[11px] shrink-0">
                            {scope.label} · {scope.actionLabel}
                          </span>
                        )}
                        {!isExpanded && firstCondSummary && (
                          <span
                            className="ec-badge ec-badge-outline-warning font-mono-code !min-h-[1.25rem] !px-2 !text-[11px] truncate max-w-[18rem]"
                            title={rule.conditions.map(formatConditionDraftSummary).join(" AND ")}
                          >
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
                          data-testid={`duplicate-rule-${index + 1}`}
                          aria-label={`复制第 ${index + 1} 条规则`}
                          disabled={draft.rules.length >= MAX_RULES}
                          onClick={() => handleDuplicateRule(index)}
                        >
                          <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          className="ec-btn ec-btn-ghost ec-btn-sm !px-1.5"
                          data-testid={`remove-rule-${index + 1}`}
                          aria-label={`删除第 ${index + 1} 条规则`}
                          disabled={draft.rules.length <= 1}
                          onClick={() => handleRemoveRule(index)}
                        >
                          <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                          <span className="sr-only">删除规则</span>
                        </button>
                      </div>
                    </div>

                    {/* Accordion Body (mounted with hidden so all rule inputs remain SSR-verifiable) */}
                    <div
                      id={`rule-${index + 1}-body`}
                      data-testid={`rule-${index + 1}-body`}
                      hidden={!isExpanded}
                      className="p-3 space-y-2.5"
                    >
                      {!ruleType && (
                        <p
                          role="note"
                          data-testid={`rule-${index + 1}-empty`}
                          className="text-xs m-0 rounded-[var(--radius-field)] px-2.5 py-1.5 border border-[var(--color-warning)]/50 bg-[var(--color-warning)]/10"
                          style={{ color: "light-dark(var(--color-warning-content), var(--color-warning))" }}
                        >
                          第 {index + 1} 条规则至少需要 1 个事件类型；空规则不会被保存为全量匹配。
                        </p>
                      )}
                      <SingleRuleTypePicker
                        types={ruleType ? [ruleType] : []}
                        onChange={(next) =>
                          onChange({ ...draft, rules: updateRuleType(draft.rules, index, next[0] ?? "") })
                        }
                        scopeMode={scopeMode}
                        upgradeConfirmed={upgradeConfirmed}
                        idPrefix={`rule-${index + 1}`}
                        labelPrefix={`第 ${index + 1} 条规则`}
                      />
                      <ConditionEditor
                        conditions={rule.conditions}
                        onChange={(next) => onChange({ ...draft, rules: updateRuleConditions(draft.rules, index, next) })}
                        heading={`第 ${index + 1} 条规则条件（可选）`}
                        idPrefix={`rule-${index + 1}-condition`}
                        labelPrefix={`第 ${index + 1} 条规则 条件`}
                        testIdPrefix={`rule-${index + 1}`}
                        context="rule"
                        ruleType={ruleType}
                      />
                    </div>
                  </section>
                </Fragment>
              );
            })}
          </div>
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
