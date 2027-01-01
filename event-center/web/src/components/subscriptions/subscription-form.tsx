import type { Consumer, Source, Subscription, SubscriptionCondition } from "@event-center/sdk/generated";
import { Eye } from "lucide-react";
import { useRef, useState, type FormEvent } from "react";
import { formatTime, splitCSV } from "../../lib/format.ts";
import {
  buildGitHubFilter,
  buildGitHubPatchBody,
  buildGitHubPreviewRequest,
  collapseRulesToSingleDraft,
  convertDraftToRules,
  defaultGitHubDraft,
  draftFromGitHubFilter,
  draftFromSubscriptionConditions,
  draftFromSubscriptionRules,
  hasSubscriptionRules,
  newRuleDraft,
  serializeConditions,
  serializeGenericRules,
  type ConditionDraft,
  type GitHubFilterDraft,
  type GitHubRuleDraft,
  type GitHubScopeMode,
  type PreviewRequestBody,
  type SubscriptionPreview,
  type SubscriptionRule,
} from "../../lib/github-event-selection.ts";
import {
  MAX_INSTRUCTIONS_CODE_POINTS,
  instructionCodePointLength,
  instructionsSourceLabel,
  isInstructionsConflict,
  readSubscriptionInstructions,
  validateInstructionsDraft,
} from "../../lib/subscription-instructions.ts";
import { normalizeSubscriptionTitleDraft } from "../../lib/subscription-title.ts";
import { ProblemAlert, Select } from "../ui/primitives.tsx";
import { ConditionEditor } from "./condition-editor.tsx";
import { GenericRulesEditor } from "./generic-rules-editor.tsx";
import { GitHubFilterEditor } from "./github-filter-editor.tsx";
import { SubscriptionPreviewPanel } from "./subscription-preview.tsx";

export type SubscriptionFilterBody = {
  types?: string[];
  exclude_actors?: string[];
  conditions?: SubscriptionCondition[];
  rules?: SubscriptionRule[];
};

export function buildSubscriptionFilterFromForm(params: {
  types: readonly string[];
  excludeActors: readonly string[];
  conditions?: readonly ConditionDraft[];
  rules?: readonly GitHubRuleDraft[] | null;
}):
  | { ok: true; filter: SubscriptionFilterBody }
  | { ok: false; error: string } {
  const actors = params.excludeActors.map((actor) => actor.trim()).filter(Boolean);
  if (params.rules !== undefined && params.rules !== null) {
    const serializedRules = serializeGenericRules(params.rules);
    if (!serializedRules.ok) return serializedRules;
    return {
      ok: true,
      filter: {
        rules: serializedRules.rules,
        ...(actors.length > 0 ? { exclude_actors: actors } : {}),
      },
    };
  }
  const serialized = serializeConditions(params.conditions ?? []);
  if (!serialized.ok) return serialized;
  const types = params.types.map((type) => type.trim()).filter(Boolean);
  return {
    ok: true,
    filter: {
      ...(types.length > 0 ? { types } : {}),
      ...(actors.length > 0 ? { exclude_actors: actors } : {}),
      ...(serialized.conditions.length > 0 ? { conditions: serialized.conditions } : {}),
    },
  };
}

export type SaveSubscriptionPayload =
  | {
      kind: "create";
      body: {
        consumer_id: string;
        source_id: string;
        title: string;
        enabled: boolean;
        filter: SubscriptionFilterBody;
        instructions?: string;
      };
    }
  | {
      kind: "patch";
      id: string;
      body: {
        title?: string;
        filter?: SubscriptionFilterBody;
        upgrade_scope?: true;
        instructions?: string;
        expected_revision?: number;
      };
    };

type SubscriptionFormProps = {
  mode: "create" | "edit";
  consumers: Consumer[];
  sources: Source[];
  catalogLoading?: boolean;
  initialConsumerId?: string;
  initialSourceId?: string;
  subscription?: Subscription;
  editSource?: Source;
  onCancel: () => void;
  onGoToSources?: () => void;
  onGoToConsumers?: () => void;
  onSave: (payload: SaveSubscriptionPayload) => Promise<void>;
  onRefreshSubscription?: (id: string) => Promise<Subscription>;
  onPreview?: (body: PreviewRequestBody) => Promise<SubscriptionPreview>;
};

export type CreateSubscriptionBlock =
  | { kind: "loading" }
  | { kind: "missing"; sources: boolean; consumers: boolean }
  | { kind: "ready" };

export function createSubscriptionBlock(input: {
  editing: boolean;
  catalogLoading: boolean;
  sourceCount: number;
  consumerCount: number;
}): CreateSubscriptionBlock {
  if (input.editing) return { kind: "ready" };
  if (input.catalogLoading) return { kind: "loading" };
  const missingSources = input.sourceCount === 0;
  const missingConsumers = input.consumerCount === 0;
  if (missingSources || missingConsumers) {
    return { kind: "missing", sources: missingSources, consumers: missingConsumers };
  }
  return { kind: "ready" };
}

function normalizeScopeMode(mode: string | undefined): GitHubScopeMode {
  return mode === "legacy_v1" || mode === "legacy_v2" ? mode : "current";
}

export function SubscriptionForm({
  mode,
  consumers,
  sources,
  catalogLoading = false,
  initialConsumerId,
  initialSourceId,
  subscription,
  editSource,
  onCancel,
  onGoToSources,
  onGoToConsumers,
  onSave,
  onRefreshSubscription,
  onPreview,
}: SubscriptionFormProps) {
  const editing = mode === "edit" && subscription !== undefined;
  const initialSource = subscription?.source_id ?? initialSourceId ?? sources[0]?.id ?? "";
  const initialConsumer = subscription?.consumer_id ?? initialConsumerId ?? consumers[0]?.id ?? "";
  const scopeMode = normalizeScopeMode(subscription?.scope_mode);

  const [consumerId, setConsumerId] = useState(initialConsumer);
  const [sourceId, setSourceId] = useState(initialSource);
  const [githubDraft, setGithubDraft] = useState<GitHubFilterDraft>(() =>
    editing ? draftFromGitHubFilter(subscription.filter, scopeMode) : defaultGitHubDraft(),
  );
  const [upgradeConfirmed, setUpgradeConfirmed] = useState(false);
  const [genericTypesRaw, setGenericTypesRaw] = useState(() =>
    editing ? (subscription.filter.types ?? []).join(", ") : "github.issue.opened, github.pull_request.opened",
  );
  const [excludeRaw, setExcludeRaw] = useState(() =>
    editing ? (subscription.filter.exclude_actors ?? []).join(", ") : "dependabot[bot]",
  );
  const [conditions, setConditions] = useState<ConditionDraft[]>(() =>
    editing && !hasSubscriptionRules(subscription.filter)
      ? draftFromSubscriptionConditions(subscription.filter)
      : [],
  );
  const [genericRules, setGenericRules] = useState<GitHubRuleDraft[] | null>(() =>
    editing
      ? hasSubscriptionRules(subscription.filter)
        ? draftFromSubscriptionRules(subscription.filter)
        : null
      : [newRuleDraft()],
  );
  const [formError, setFormError] = useState<unknown>(null);
  const [saving, setSaving] = useState(false);
  const [previewResult, setPreviewResult] = useState<SubscriptionPreview | null>(null);
  const [previewError, setPreviewError] = useState<unknown>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const initialInstructions = readSubscriptionInstructions(subscription);
  const [serverInstructions, setServerInstructions] = useState(initialInstructions);
  const [instructionsDraft, setInstructionsDraft] = useState(initialInstructions.instructions);
  const initialTitle = typeof subscription?.title === "string" ? subscription.title : "";
  const [titleDraft, setTitleDraft] = useState(initialTitle);
  const [serverTitle, setServerTitle] = useState(initialTitle);
  const [conflictNotice, setConflictNotice] = useState<
    | { kind: "refreshing" }
    | { kind: "refreshed"; revision: number }
    | { kind: "refresh_failed"; detail: string }
    | null
  >(null);
  const [filterDirty, setFilterDirty] = useState(false);
  const previewSeq = useRef(0);

  const activeConsumerId = consumerId || consumers[0]?.id || "";
  const activeSourceId = sourceId || sources[0]?.id || "";
  const resolvedSource = editing ? editSource : sources.find((s) => s.id === activeSourceId);
  const isGitHubWebhook = resolvedSource?.kind === "webhook" && resolvedSource.provider === "github";
  const createBlock = createSubscriptionBlock({
    editing,
    catalogLoading,
    sourceCount: sources.length,
    consumerCount: consumers.length,
  });

  if (createBlock.kind !== "ready") {
    return (
      <SubscriptionCreateBlocked
        block={createBlock}
        onCancel={onCancel}
        onGoToSources={onGoToSources}
        onGoToConsumers={onGoToConsumers}
      />
    );
  }

  if (!resolvedSource) {
    return (
      <div className="flex flex-col flex-1 min-h-0">
        <div className="flex-1 overflow-y-auto p-5">
          <div role="status" className="ec-card p-3 text-xs text-[var(--color-muted)]">
            {editing ? "正在加载实际订阅的 Source…" : "找不到所选 Source。"}
          </div>
        </div>
        <footer className="px-5 py-3.5 bg-[var(--color-base-200)] border-t border-[var(--color-border)] shrink-0 flex justify-end gap-2">
          <button type="button" className="ec-btn" onClick={onCancel}>
            取消
          </button>
        </footer>
      </div>
    );
  }

  const resetPreview = () => {
    previewSeq.current += 1;
    setPreviewResult(null);
    setPreviewError(null);
    setPreviewLoading(false);
  };

  const handleDraftChange = (next: GitHubFilterDraft) => {
    setGithubDraft(next);
    setFilterDirty(true);
    setFormError(null);
    resetPreview();
  };

  const handleUpgradeChange = (confirmed: boolean) => {
    setUpgradeConfirmed(confirmed);
    setFilterDirty(true);
    setFormError(null);
    resetPreview();
  };

  const handleSourceChange = (next: string) => {
    setSourceId(next);
    setFormError(null);
    resetPreview();
  };

  const handleExcludeChange = (next: string) => {
    setExcludeRaw(next);
    setFilterDirty(true);
    setFormError(null);
    resetPreview();
  };

  const handleConditionsChange = (next: ConditionDraft[]) => {
    setConditions(next);
    setFilterDirty(true);
    setFormError(null);
    resetPreview();
  };

  const genericRulesMode = genericRules !== null;
  const genericSingleTypes = splitCSV(genericTypesRaw);
  const genericCollapse = genericRulesMode && genericRules ? collapseRulesToSingleDraft(genericRules) : null;
  const canSwitchGenericToRules = !genericRulesMode && genericSingleTypes.length > 0;

  const handleGenericTypesRawChange = (next: string) => {
    setGenericTypesRaw(next);
    setFilterDirty(true);
    setFormError(null);
    resetPreview();
  };

  const handleGenericRulesChange = (next: GitHubRuleDraft[]) => {
    setGenericRules(next);
    setFilterDirty(true);
    setFormError(null);
    resetPreview();
  };

  const handleSwitchGenericToRules = () => {
    if (genericRulesMode || genericSingleTypes.length === 0) return;
    const converted = convertDraftToRules({ mode: "selected", types: genericSingleTypes }, conditions);
    if (!converted.ok || converted.draft.mode !== "rules") return;
    setConditions([]);
    setGenericRules(converted.draft.rules);
    setFilterDirty(true);
    setFormError(null);
    resetPreview();
  };

  const handleSwitchGenericToSingle = () => {
    if (!genericRules) return;
    const collapsed = collapseRulesToSingleDraft(genericRules);
    if (!collapsed.ok) return;
    setGenericTypesRaw(collapsed.draft.mode === "selected" ? collapsed.draft.types.join(", ") : "");
    setConditions(collapsed.conditions);
    setGenericRules(null);
    setFilterDirty(true);
    setFormError(null);
    resetPreview();
  };

  const handlePreview = async () => {
    if (!onPreview || !isGitHubWebhook) return;
    setFormError(null);
    const built = buildGitHubPreviewRequest({
      sourceId: activeSourceId,
      draft: githubDraft,
      excludeActors: splitCSV(excludeRaw),
      scopeMode,
      conditions,
      ...(editing ? { subscriptionId: subscription.id } : {}),
      upgradeConfirmed,
    });
    if (!built.ok) {
      setFormError(new Error(built.error));
      return;
    }
    const seq = ++previewSeq.current;
    setPreviewLoading(true);
    setPreviewResult(null);
    setPreviewError(null);
    try {
      const result = await onPreview(built.body);
      if (seq === previewSeq.current) setPreviewResult(result);
    } catch (err) {
      if (seq === previewSeq.current) setPreviewError(err);
    } finally {
      if (seq === previewSeq.current) setPreviewLoading(false);
    }
  };

  const handleInstructionsConflict = async (id: string) => {
    setConflictNotice({ kind: "refreshing" });
    try {
      if (!onRefreshSubscription) throw new Error("当前界面无法刷新订阅");
      const fresh = await onRefreshSubscription(id);
      const freshInstructions = readSubscriptionInstructions(fresh);
      setServerInstructions(freshInstructions);
      if (typeof fresh?.title === "string") setServerTitle(fresh.title);
      setConflictNotice({ kind: "refreshed", revision: freshInstructions.instructions_revision });
    } catch (refreshError) {
      const detail = refreshError instanceof Error ? refreshError.message : "未知错误";
      setConflictNotice({ kind: "refresh_failed", detail });
    }
  };

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setFormError(null);
    setConflictNotice(null);
    const normalizedTitle = normalizeSubscriptionTitleDraft(titleDraft);
    if (!normalizedTitle.ok) {
      setFormError(new Error(normalizedTitle.error));
      return;
    }
    const title = normalizedTitle.title;
    const titleChanged = editing ? title !== serverTitle : true;
    const titleWrite: { title?: string } = titleChanged ? { title } : {};
    const instructionsChanged = editing
      ? instructionsDraft !== serverInstructions.instructions
      : instructionsDraft !== "";
    if (instructionsChanged) {
      const validationError = validateInstructionsDraft(instructionsDraft);
      if (validationError) {
        setFormError(new Error(validationError));
        return;
      }
    }
    const instructionWrite: { instructions?: string; expected_revision?: number } = instructionsChanged
      ? { instructions: instructionsDraft, expected_revision: serverInstructions.instructions_revision }
      : {};
    const exclude = splitCSV(excludeRaw);
    const saveWithConflictHandling = async (payload: SaveSubscriptionPayload) => {
      setSaving(true);
      try {
        await onSave(payload);
      } catch (err) {
        if (payload.kind === "patch" && isInstructionsConflict(err)) {
          await handleInstructionsConflict(payload.id);
        } else {
          setFormError(err);
        }
      } finally {
        setSaving(false);
      }
    };
    try {
      if (isGitHubWebhook) {
        if (editing) {
          const sendFilter = filterDirty || (!titleChanged && !instructionsChanged);
          let body: {
            title?: string;
            filter?: SubscriptionFilterBody;
            upgrade_scope?: true;
            instructions?: string;
            expected_revision?: number;
          } = { ...titleWrite, ...instructionWrite };
          if (sendFilter) {
            const built = buildGitHubPatchBody({
              draft: githubDraft,
              excludeActors: exclude,
              scopeMode,
              upgradeConfirmed,
              conditions,
            });
            if (!built.ok) {
              setFormError(new Error(built.error));
              return;
            }
            body = { ...titleWrite, ...built.body, ...instructionWrite };
          }
          await saveWithConflictHandling({ kind: "patch", id: subscription.id, body });
        } else {
          const built = buildGitHubFilter(githubDraft, exclude, conditions);
          if (!built.ok) {
            setFormError(new Error(built.error));
            return;
          }
          if (!activeConsumerId || !activeSourceId) {
            setFormError(new Error("请选择 Consumer 和 Source"));
            return;
          }
          await saveWithConflictHandling({
            kind: "create",
            body: {
              consumer_id: activeConsumerId,
              source_id: activeSourceId,
              title,
              enabled: true,
              filter: built.filter,
              ...(instructionsChanged ? { instructions: instructionsDraft } : {}),
            },
          });
        }
        return;
      }

      if (editing) {
        const sendFilter = filterDirty || (!titleChanged && !instructionsChanged);
        let body: {
          title?: string;
          filter?: SubscriptionFilterBody;
          instructions?: string;
          expected_revision?: number;
        } = { ...titleWrite, ...instructionWrite };
        if (sendFilter) {
          const built = buildSubscriptionFilterFromForm({
            types: splitCSV(genericTypesRaw),
            excludeActors: exclude,
            conditions,
            ...(genericRules !== null ? { rules: genericRules } : {}),
          });
          if (!built.ok) {
            setFormError(new Error(built.error));
            return;
          }
          body = { ...titleWrite, filter: built.filter, ...instructionWrite };
        }
        await saveWithConflictHandling({ kind: "patch", id: subscription.id, body });
        return;
      }

      const built = buildSubscriptionFilterFromForm({
        types: splitCSV(genericTypesRaw),
        excludeActors: exclude,
        conditions,
        ...(genericRules !== null ? { rules: genericRules } : {}),
      });
      if (!built.ok) {
        setFormError(new Error(built.error));
        return;
      }
      if (!activeConsumerId || !activeSourceId) {
        setFormError(new Error("请选择 Consumer 和 Source"));
        return;
      }
      await saveWithConflictHandling({
        kind: "create",
        body: {
          consumer_id: activeConsumerId,
          source_id: activeSourceId,
          title,
          enabled: true,
          filter: built.filter,
          ...(instructionsChanged ? { instructions: instructionsDraft } : {}),
        },
      });
    } catch (err) {
      setFormError(err);
    }
  };

  const excludeActors = splitCSV(excludeRaw);

  return (
    <form className="flex flex-col flex-1 min-h-0" onSubmit={(e) => void handleSubmit(e)}>
      <div className="flex-1 overflow-y-auto px-5 py-4 space-y-3">
        <div>
          <label className="text-xs font-bold block mb-1" htmlFor="sub-title">
            标题
          </label>
          <input
            id="sub-title"
            data-testid="subscription-title"
            className="ec-input"
            type="text"
            value={titleDraft}
            required
            autoComplete="off"
            aria-describedby="sub-title-help"
            onChange={(e) => {
              setTitleDraft(e.target.value);
              setFormError(null);
            }}
          />
          <p id="sub-title-help" className="text-[11px] text-[var(--color-muted)] mt-1 mb-0">
            列表显示的短标题，1-120 个字符，单行纯文本；保存时自动去除首尾空白。
          </p>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label className="text-xs font-bold block mb-1" htmlFor="sub-con">
              Consumer
            </label>
            <Select
              id="sub-con"
              value={activeConsumerId}
              onValueChange={setConsumerId}
              disabled={editing}
              searchable
              searchPlaceholder="搜索 Consumer…"
              options={consumers.map((c) => ({
                value: c.id,
                label: c.name,
                meta: c.status !== "active" ? c.status : undefined,
              }))}
            />
          </div>
          <div>
            <label className="text-xs font-bold block mb-1" htmlFor="sub-src">
              Source
            </label>
            <Select
              id="sub-src"
              value={activeSourceId}
              onValueChange={handleSourceChange}
              disabled={editing}
              searchable
              searchPlaceholder="搜索 Source…"
              options={sources.map((s) => ({
                value: s.id,
                label: s.name,
                meta: s.kind === "webhook" && s.provider === "github" ? "GitHub" : s.kind,
              }))}
            />
          </div>
        </div>

        {isGitHubWebhook ? (
          <GitHubFilterEditor
            draft={githubDraft}
            onChange={handleDraftChange}
            scopeMode={scopeMode}
            upgradeConfirmed={upgradeConfirmed}
            onUpgradeChange={handleUpgradeChange}
            conditions={conditions}
            onConditionsChange={handleConditionsChange}
          />
        ) : (
          <div className="space-y-2.5">
            <fieldset className="rounded-[var(--radius-field)] border border-[var(--color-border)] bg-[var(--color-base-200)]/60 px-3 py-2 flex flex-wrap items-center justify-between gap-2 m-0">
              <legend className="sr-only">规则模式</legend>
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs font-bold text-[var(--color-muted)]" aria-hidden="true">
                  规则模式
                </span>
                <div className="ec-segmented">
                  <label
                    className="ec-segmented-option"
                    data-checked={!genericRulesMode ? "true" : undefined}
                    data-disabled={genericRulesMode && genericCollapse !== null && !genericCollapse.ok ? "true" : undefined}
                  >
                    <input
                      type="radio"
                      name="generic-rule-mode"
                      id="generic-rule-mode-single"
                      className="sr-only"
                      value="single"
                      checked={!genericRulesMode}
                      disabled={genericRulesMode && genericCollapse !== null && !genericCollapse.ok}
                      onChange={handleSwitchGenericToSingle}
                    />
                    <span>统一规则</span>
                  </label>
                  <label
                    className="ec-segmented-option"
                    data-checked={genericRulesMode ? "true" : undefined}
                    data-disabled={!genericRulesMode && !canSwitchGenericToRules ? "true" : undefined}
                  >
                    <input
                      type="radio"
                      name="generic-rule-mode"
                      id="generic-rule-mode-rules"
                      className="sr-only"
                      value="rules"
                      checked={genericRulesMode}
                      disabled={!genericRulesMode && !canSwitchGenericToRules}
                      onChange={handleSwitchGenericToRules}
                    />
                    <span>事件规则（每条一个事件类型，可加条件）</span>
                  </label>
                </div>
              </div>
              {!genericRulesMode && !canSwitchGenericToRules && (
                <p role="note" data-testid="generic-rules-from-all-blocked" className="text-xs m-0 basis-full text-[var(--color-muted)]">
                  空类型匹配全部事件，不能直接切换为事件规则；请先填写至少一个事件类型。
                </p>
              )}
              {genericRulesMode && genericCollapse && !genericCollapse.ok && (
                <p
                  role="note"
                  data-testid="generic-rule-collapse-blocked"
                  className="text-xs m-0 basis-full"
                  style={{ color: "light-dark(var(--color-warning-content), var(--color-warning))" }}
                >
                  {genericCollapse.error}
                </p>
              )}
            </fieldset>
            {genericRulesMode && genericRules ? (
              <GenericRulesEditor rules={genericRules} onChange={handleGenericRulesChange} />
            ) : (
              <div>
                <label className="text-xs font-bold block mb-1.5" htmlFor="sub-types">
                  事件类型白名单（逗号分隔，留空匹配全部）
                </label>
                <input
                  id="sub-types"
                  className="ec-input font-mono-code text-xs"
                  value={genericTypesRaw}
                  onChange={(e) => handleGenericTypesRawChange(e.target.value)}
                />
              </div>
            )}
          </div>
        )}

        <div className="rounded-[var(--radius-field)] border border-[var(--color-border)] bg-[var(--color-base-100)] px-3 py-2.5 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <label className="text-xs font-bold" htmlFor="sub-ex">
                排除作者（逗号分隔）
              </label>
              <span className="ec-badge ec-badge-soft !min-h-[1.2rem] !px-2 !text-[11px]">
                全局生效
              </span>
            </div>
            <span className="text-[11px] text-[var(--color-muted)]">应用于所有规则</span>
          </div>
          <input
            id="sub-ex"
            className="ec-input !min-h-[1.875rem] !py-1 font-mono-code text-xs"
            placeholder="dependabot[bot], renovate[bot]"
            value={excludeRaw}
            onChange={(e) => handleExcludeChange(e.target.value)}
          />
          {excludeActors.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {excludeActors.map((actor) => (
                <span
                  key={actor}
                  className="ec-badge ec-badge-soft font-mono-code !min-h-[1.35rem] !px-2 !text-[11px]"
                >
                  <span>{actor}</span>
                  <button
                    type="button"
                    aria-label={`移除排除作者 ${actor}`}
                    className="ml-0.5 text-[var(--color-muted)] hover:text-[var(--color-base-content)] cursor-pointer"
                    onClick={() => handleExcludeChange(excludeActors.filter((a) => a !== actor).join(", "))}
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          )}
        </div>

        {!((isGitHubWebhook && githubDraft.mode === "rules") || (!isGitHubWebhook && genericRulesMode)) && (
          <ConditionEditor conditions={conditions} onChange={handleConditionsChange} />
        )}

        <div
          className="rounded-[var(--radius-field)] border border-[var(--color-border)] bg-[var(--color-base-100)] px-3 py-2.5 space-y-2"
          data-testid="instructions-section"
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0">
              <label className="text-xs font-bold block" htmlFor="sub-instructions">
                订阅指令
              </label>
              <p className="text-[11px] text-[var(--color-muted)] m-0 mt-0.5 leading-relaxed">
                事件触发时，会话会按这段说明处理。支持 Markdown，最多 {MAX_INSTRUCTIONS_CODE_POINTS} 个字符。
              </p>
            </div>
            <button
              type="button"
              className="ec-btn ec-btn-sm"
              data-testid="clear-instructions"
              disabled={instructionsDraft.length === 0 || saving}
              onClick={() => {
                setInstructionsDraft("");
                setFormError(null);
              }}
            >
              清空
            </button>
          </div>
          {editing && (
            <div
              className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-[var(--color-muted)]"
              data-testid="instructions-meta"
            >
              <span>
                版本 <span className="tabular-nums font-semibold">{serverInstructions.instructions_revision}</span>
              </span>
              <span>
                最近修改：
                <time dateTime={serverInstructions.instructions_updated_at ?? undefined}>
                  {formatTime(serverInstructions.instructions_updated_at)}
                </time>
              </span>
              <span>来源：{instructionsSourceLabel(serverInstructions.instructions_updated_by)}</span>
            </div>
          )}
          <textarea
            id="sub-instructions"
            data-testid="subscription-instructions"
            className="ec-input min-h-[7rem] font-mono-code text-xs leading-relaxed"
            rows={6}
            value={instructionsDraft}
            spellCheck={false}
            aria-describedby="sub-instructions-help"
            onChange={(e) => {
              setInstructionsDraft(e.target.value);
              setFormError(null);
            }}
          />
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--color-muted)]">
            <span id="sub-instructions-help">修改只对之后收到的事件生效。</span>
            <span
              data-testid="instructions-count"
              className={`tabular-nums ${
                instructionCodePointLength(instructionsDraft) > MAX_INSTRUCTIONS_CODE_POINTS ? "font-bold" : ""
              }`}
              style={
                instructionCodePointLength(instructionsDraft) > MAX_INSTRUCTIONS_CODE_POINTS
                  ? { color: "var(--color-error, #b91c1c)" }
                  : undefined
              }
            >
              {instructionCodePointLength(instructionsDraft)}/{MAX_INSTRUCTIONS_CODE_POINTS}
            </span>
          </div>
        </div>

        {isGitHubWebhook && onPreview && (previewLoading || previewResult !== null || previewError !== null) && (
          <SubscriptionPreviewPanel
            result={previewResult}
            loading={previewLoading}
            error={previewError}
            onDismissError={() => setPreviewError(null)}
          />
        )}

        {conflictNotice && (
          <div
            className="ec-alert ec-alert-warning-dashed"
            role="alert"
            data-testid="instructions-conflict"
          >
            <div className="min-w-0 flex-1 space-y-2">
              <div className="text-xs leading-relaxed">
                {conflictNotice.kind === "refreshing"
                  ? "版本冲突：订阅指令已被其他修改更新，正在刷新最新版本，草稿已保留。"
                  : conflictNotice.kind === "refreshed"
                    ? `版本冲突：订阅指令已被其他修改更新，已刷新到最新版本（版本 ${conflictNotice.revision}），草稿已保留。请对照服务器当前正文合并后重新保存。`
                    : `版本冲突：订阅指令已被其他修改更新，草稿已保留，但刷新最新版本失败：${conflictNotice.detail}。请稍后重试。`}
              </div>
              {conflictNotice.kind === "refreshed" && (
                <div
                  className="rounded-[var(--radius-field)] border border-[var(--color-border)] bg-[var(--color-base-100)] px-2.5 py-2 space-y-1"
                  data-testid="instructions-latest-panel"
                >
                  <div className="text-[11px] font-semibold text-[var(--color-muted)]">
                    服务器当前正文（版本{" "}
                    <span className="tabular-nums">{serverInstructions.instructions_revision}</span>，只读）
                  </div>
                  <pre
                    data-testid="instructions-latest"
                    data-readonly="true"
                    aria-label="服务器最新指令正文（只读）"
                    className="font-mono-code text-xs whitespace-pre-wrap break-words m-0"
                  >{serverInstructions.instructions}</pre>
                  {serverInstructions.instructions.length === 0 && (
                    <div className="text-[11px] text-[var(--color-muted)]" data-testid="instructions-latest-empty">
                      （服务器当前指令为空）
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        )}

        <ProblemAlert error={formError} onDismiss={() => setFormError(null)} />
      </div>

      <footer className="px-5 py-3.5 bg-[var(--color-base-200)] border-t border-[var(--color-border)] shrink-0 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          {isGitHubWebhook && onPreview && (
            <button
              type="button"
              className="ec-btn"
              data-testid="preview-subscription"
              disabled={previewLoading || saving}
              onClick={() => void handlePreview()}
            >
              <Eye className="w-4 h-4" aria-hidden="true" />
              <span>{previewLoading ? "正在预览…" : "预览匹配"}</span>
            </button>
          )}
          {isGitHubWebhook && (
            <span
              aria-label="筛选摘要"
              data-testid="filter-summary"
              className="text-xs font-semibold text-[var(--color-muted)] tabular-nums"
            >
              {githubDraft.mode === "rules"
                ? `将保存 ${githubDraft.rules.length} 条事件规则`
                : githubDraft.mode === "all"
                  ? `将保存：全部事件${githubDraft.types[0] === "*" ? "（*）" : "（types: []）"}`
                  : `将保存 ${githubDraft.types.length} 条规则`}
            </span>
          )}
        </div>
        <div className="flex items-center gap-2 ml-auto">
          <button type="button" className="ec-btn" data-testid="cancel-subscription" onClick={onCancel}>
            取消
          </button>
          <button type="submit" className="ec-btn ec-btn-primary" data-testid="save-subscription" disabled={saving}>
            {editing ? "保存修改" : "创建订阅"}
          </button>
        </div>
      </footer>
    </form>
  );
}

function SubscriptionCreateBlocked({
  block,
  onCancel,
  onGoToSources,
  onGoToConsumers,
}: {
  block: Exclude<CreateSubscriptionBlock, { kind: "ready" }>;
  onCancel: () => void;
  onGoToSources?: () => void;
  onGoToConsumers?: () => void;
}) {
  const copy =
    block.kind === "loading"
      ? {
          title: "正在加载 Consumer 与 Source…",
          body: "列表返回后才能判断能否创建订阅。",
        }
      : block.sources && block.consumers
        ? {
            title: "还不能创建订阅",
            body: "当前没有 Source，也没有 Consumer。请先创建事件源和消费者，再回来绑定。",
          }
        : block.sources
          ? {
              title: "还没有可用的 Source",
              body: "创建订阅需要至少一个事件源。请先创建 Source，再回来绑定 Consumer。",
            }
          : {
              title: "还没有可用的 Consumer",
              body: "已有 Source，但还没有消费者可以接收事件。请先创建 Consumer，再回来绑定。",
            };
  const onlySources = block.kind === "missing" && block.sources && !block.consumers;
  const onlyConsumers = block.kind === "missing" && block.consumers && !block.sources;

  return (
    <div className="flex flex-col flex-1 min-h-0">
      <div className="flex-1 overflow-y-auto p-5">
        <div role="status" className="ec-card p-4 space-y-1.5">
          <p className="text-sm font-bold">{copy.title}</p>
          <p className="text-xs text-[var(--color-muted)]">{copy.body}</p>
        </div>
      </div>
      <footer className="px-5 py-3.5 bg-[var(--color-base-200)] border-t border-[var(--color-border)] shrink-0 flex justify-end gap-2">
        {block.kind === "missing" && block.sources && onGoToSources && (
          <button type="button" className={onlySources ? "ec-btn ec-btn-primary" : "ec-btn"} onClick={onGoToSources}>
            前往 Sources
          </button>
        )}
        {block.kind === "missing" && block.consumers && onGoToConsumers && (
          <button
            type="button"
            className={onlyConsumers || (block.sources && block.consumers) ? "ec-btn ec-btn-primary" : "ec-btn"}
            onClick={onGoToConsumers}
          >
            前往 Consumers
          </button>
        )}
        <button type="button" className="ec-btn" onClick={onCancel}>
          取消
        </button>
      </footer>
    </div>
  );
}
