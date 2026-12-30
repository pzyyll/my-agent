import { useState } from "react";
import {
  addCustomTypes,
  GITHUB_EVENT_CATALOG,
  groupWildcardToken,
  isLegacyScope,
  legacyAllowedTypes,
  removeTypeToken,
  setSelectionMode,
  splitLegacyTokens,
  toggleExactType,
  toggleGroupWildcard,
  unknownTokens,
  type GitHubFilterDraft,
  type GitHubScopeMode,
} from "../../lib/github-event-selection.ts";

type GitHubFilterEditorProps = {
  draft: GitHubFilterDraft;
  onChange: (draft: GitHubFilterDraft) => void;
  scopeMode: GitHubScopeMode;
  upgradeConfirmed: boolean;
  onUpgradeChange: (confirmed: boolean) => void;
};

export function GitHubFilterEditor({
  draft,
  onChange,
  scopeMode,
  upgradeConfirmed,
  onUpgradeChange,
}: GitHubFilterEditorProps) {
  const [customInput, setCustomInput] = useState("");
  const [customError, setCustomError] = useState<string | null>(null);

  const legacy = isLegacyScope(scopeMode);
  const legacyExactOnly = legacy && !upgradeConfirmed;
  const legacyParts = legacyExactOnly ? splitLegacyTokens(scopeMode, draft.types) : null;
  const customTokens = unknownTokens(draft.types);

  const handleAddCustom = () => {
    const result = addCustomTypes(draft, customInput);
    if (!result.ok) {
      setCustomError(result.error);
      return;
    }
    setCustomError(null);
    setCustomInput("");
    onChange(result.draft);
  };

  return (
    <div className="space-y-3 rounded border border-[var(--color-border)] p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-xs font-bold">GitHub 事件筛选</div>
        <span className="ec-badge ec-badge-soft font-mono-code">{scopeMode}</span>
      </div>

      {legacy && (
        <div className="ec-alert space-y-1 text-xs" role="note">
          <div className="font-bold">旧版兼容作用域（{scopeMode}）：仅精确匹配</div>
          <p>
            通配符 * 与 github.&lt;event&gt;.* 在旧作用域下不生效，旧接收器只允许以下类型：
            {legacyAllowedTypes(scopeMode).join("、")}
            ；payload.draft 为 true 的 github.release.published 被排除。
          </p>
          {upgradeConfirmed ? (
            <p>
              升级后：保存时发送 upgrade_scope，改为当前 GitHub 作用域；通配符将生效，旧类型限制解除，已有通配符（如
              github.pull_request.*）会立即匹配更多事件。
            </p>
          ) : (
            <p>
              未确认升级：保存会保留 {scopeMode} 标记与旧精确语义，不发送 upgrade_scope。
            </p>
          )}
          <label className="flex items-start gap-2 pt-1">
            <input
              type="checkbox"
              name="upgrade_scope"
              checked={upgradeConfirmed}
              onChange={(e) => onUpgradeChange(e.target.checked)}
            />
            <span>我确认升级到当前 GitHub 作用域（upgrade_scope）：解除旧类型限制并让通配符生效，可能扩大匹配范围</span>
          </label>
        </div>
      )}

      <fieldset className="space-y-1">
        <legend className="text-xs font-bold">匹配模式</legend>
        <label className="flex items-center gap-2 text-xs">
          <input
            type="radio"
            name="github-selection-mode"
            value="selected"
            checked={draft.mode === "selected"}
            onChange={() => onChange(setSelectionMode(draft, "selected"))}
          />
          <span>选择事件类型</span>
        </label>
        <label className="flex items-center gap-2 text-xs">
          <input
            type="radio"
            name="github-selection-mode"
            value="all"
            checked={draft.mode === "all"}
            onChange={() => onChange(setSelectionMode(draft, "all"))}
          />
          <span>
            {legacyExactOnly
              ? "全部事件（旧作用域允许的类型）"
              : "全部事件（当前作用域内全部，包括未来新增类型）"}
          </span>
        </label>
      </fieldset>

      {draft.mode === "all" ? (
        <p className="text-xs text-[var(--color-muted)]">
          {draft.types[0] === "*"
            ? "全部事件：保留已存的通配符 *，匹配当前作用域内全部事件。"
            : "全部事件：保存时显式发送 types: []。空的选择不会被静默当成全部事件。"}
        </p>
      ) : legacyExactOnly && legacyParts ? (
        <div className="space-y-3">
          <div>
            <div className="text-xs font-bold mb-1">旧作用域允许的精确类型（可多选）</div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-1">
              {legacyAllowedTypes(scopeMode).map((token) => (
                <label key={token} className="flex items-center gap-2 text-xs">
                  <input
                    type="checkbox"
                    value={token}
                    checked={draft.types.includes(token)}
                    onChange={() => onChange(toggleExactType(draft, token))}
                  />
                  <span className="font-mono-code">{token}</span>
                </label>
              ))}
            </div>
          </div>
          {legacyParts.otherExact.length > 0 && (
            <div>
              <div className="text-xs font-bold mb-1">其它已存精确类型（旧作用域下不匹配）</div>
              <div className="flex flex-wrap gap-1">
                {legacyParts.otherExact.map((token) => (
                  <span key={token} className="ec-badge ec-badge-outline-warning font-mono-code">
                    <span>{token}</span>
                    <button
                      type="button"
                      aria-label={`移除 ${token}`}
                      className="ml-1"
                      onClick={() => onChange(removeTypeToken(draft, token))}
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
              <div className="flex flex-wrap gap-1">
                {legacyParts.wildcards.map((token) => (
                  <span key={token} className="ec-badge ec-badge-outline-warning font-mono-code">
                    <span>{token}</span>
                    <button
                      type="button"
                      aria-label={`移除 ${token}`}
                      className="ml-1"
                      onClick={() => onChange(removeTypeToken(draft, token))}
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-3">
          <div className="space-y-2">
            {GITHUB_EVENT_CATALOG.map((group) => {
              const wildcard = groupWildcardToken(group.event);
              const exactEvent = `github.${group.event}`;
              const groupChecked = group.wildcard && draft.types.includes(wildcard);
              return (
                <div key={group.event} className="rounded border border-[var(--color-border)] p-2">
                  {group.wildcard ? (
                    <label className="flex items-center gap-2 text-xs font-bold">
                      <input
                        type="checkbox"
                        value={wildcard}
                        checked={groupChecked}
                        onChange={() => onChange(toggleGroupWildcard(draft, group.event))}
                      />
                      <span>
                        {group.label} 全部动作（{wildcard}，含未来新增动作）
                      </span>
                    </label>
                  ) : (
                    <label className="flex items-center gap-2 text-xs font-bold">
                      <input
                        type="checkbox"
                        value={exactEvent}
                        checked={draft.types.includes(exactEvent)}
                        onChange={() => onChange(toggleExactType(draft, exactEvent))}
                      />
                      <span>
                        {group.label}（{exactEvent}）
                      </span>
                    </label>
                  )}
                  {group.actions.length > 0 && (
                    <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 pl-5">
                      {group.actions.map((action) => {
                        const token = `github.${group.event}.${action}`;
                        const checked = groupChecked || draft.types.includes(token);
                        return (
                          <label key={token} className="flex items-center gap-1 text-xs">
                            <input
                              type="checkbox"
                              value={token}
                              checked={checked}
                              disabled={groupChecked}
                              onChange={() => onChange(toggleExactType(draft, token))}
                            />
                            <span className="font-mono-code">{action}</span>
                          </label>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {customTokens.length > 0 && (
            <div>
              <div className="text-xs font-bold mb-1">自定义 / 未识别类型（原样保留）</div>
              <div className="flex flex-wrap gap-1">
                {customTokens.map((token) => (
                  <span key={token} className="ec-badge ec-badge-soft font-mono-code">
                    <span>{token}</span>
                    <button
                      type="button"
                      aria-label={`移除 ${token}`}
                      className="ml-1"
                      onClick={() => onChange(removeTypeToken(draft, token))}
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
            </div>
          )}

          <div>
            <label className="text-xs font-bold block mb-1" htmlFor="github-custom-types">
              自定义事件类型（精确类型或 github.&lt;event&gt;.*，逗号分隔）
            </label>
            <div className="flex gap-2">
              <input
                id="github-custom-types"
                className="ec-input font-mono-code text-xs"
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
              <button type="button" className="ec-btn ec-btn-sm" onClick={handleAddCustom}>
                添加自定义类型
              </button>
            </div>
            {customError && (
              <p role="alert" className="text-xs mt-1 text-[var(--color-error)]">
                {customError}
              </p>
            )}
          </div>
        </div>
      )}

      <div aria-label="筛选摘要" className="text-xs text-[var(--color-muted)]">
        {draft.mode === "all" ? (
          <span>将保存：全部事件{draft.types[0] === "*" ? "（*）" : "（types: []）"}</span>
        ) : (
          <span>
            将保存 {draft.types.length} 条规则：
            {draft.types.length > 0
              ? draft.types.map((token) => (
                  <code key={token} className="font-mono-code mr-1">
                    {token}
                  </code>
                ))
              : "（空选择，保存前必须选择类型或显式切换到全部事件）"}
          </span>
        )}
      </div>
    </div>
  );
}
