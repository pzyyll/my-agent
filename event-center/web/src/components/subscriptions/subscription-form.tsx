import type { Consumer, Source, Subscription, SubscriptionCondition } from "@event-center/sdk/generated";
import { Eye } from "lucide-react";
import { useRef, useState, type FormEvent } from "react";
import { splitCSV } from "../../lib/format.ts";
import {
  buildGitHubFilter,
  buildGitHubPatchBody,
  buildGitHubPreviewRequest,
  defaultGitHubDraft,
  draftFromGitHubFilter,
  draftFromSubscriptionConditions,
  serializeConditions,
  type ConditionDraft,
  type GitHubFilterDraft,
  type GitHubScopeMode,
  type PreviewRequestBody,
  type SubscriptionPreview,
} from "../../lib/github-event-selection.ts";
import { ProblemAlert, Select } from "../ui/primitives.tsx";
import { ConditionEditor } from "./condition-editor.tsx";
import { GitHubFilterEditor } from "./github-filter-editor.tsx";
import { SubscriptionPreviewPanel } from "./subscription-preview.tsx";

export type SubscriptionFilterBody = {
  types?: string[];
  exclude_actors?: string[];
  conditions?: SubscriptionCondition[];
};

export function buildSubscriptionFilterFromForm(params: {
  types: readonly string[];
  excludeActors: readonly string[];
  conditions?: readonly ConditionDraft[];
}):
  | { ok: true; filter: SubscriptionFilterBody }
  | { ok: false; error: string } {
  const serialized = serializeConditions(params.conditions ?? []);
  if (!serialized.ok) return serialized;
  const types = params.types.map((type) => type.trim()).filter(Boolean);
  const actors = params.excludeActors.map((actor) => actor.trim()).filter(Boolean);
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
        enabled: boolean;
        filter: SubscriptionFilterBody;
      };
    }
  | {
      kind: "patch";
      id: string;
      body: {
        filter: SubscriptionFilterBody;
        upgrade_scope?: true;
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
    editing ? draftFromSubscriptionConditions(subscription.filter) : [],
  );
  const [formError, setFormError] = useState<unknown>(null);
  const [saving, setSaving] = useState(false);
  const [previewResult, setPreviewResult] = useState<SubscriptionPreview | null>(null);
  const [previewError, setPreviewError] = useState<unknown>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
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
            {editing ? "找不到该订阅绑定的 Source。" : "找不到所选 Source。"}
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
    setFormError(null);
    resetPreview();
  };

  const handleUpgradeChange = (confirmed: boolean) => {
    setUpgradeConfirmed(confirmed);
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
    setFormError(null);
    resetPreview();
  };

  const handleConditionsChange = (next: ConditionDraft[]) => {
    setConditions(next);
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

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setFormError(null);
    const exclude = splitCSV(excludeRaw);
    try {
      if (isGitHubWebhook) {
        if (editing) {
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
          setSaving(true);
          try {
            await onSave({ kind: "patch", id: subscription.id, body: built.body });
          } finally {
            setSaving(false);
          }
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
          setSaving(true);
          try {
            await onSave({
              kind: "create",
              body: { consumer_id: activeConsumerId, source_id: activeSourceId, enabled: true, filter: built.filter },
            });
          } finally {
            setSaving(false);
          }
        }
        return;
      }

      const built = buildSubscriptionFilterFromForm({
        types: splitCSV(genericTypesRaw),
        excludeActors: exclude,
        conditions,
      });
      if (!built.ok) {
        setFormError(new Error(built.error));
        return;
      }
      const filter = built.filter;
      if (editing) {
        setSaving(true);
        try {
          await onSave({ kind: "patch", id: subscription.id, body: { filter } });
        } finally {
          setSaving(false);
        }
      } else {
        if (!activeConsumerId || !activeSourceId) {
          setFormError(new Error("请选择 Consumer 和 Source"));
          return;
        }
        setSaving(true);
        try {
          await onSave({
            kind: "create",
            body: { consumer_id: activeConsumerId, source_id: activeSourceId, enabled: true, filter },
          });
        } finally {
          setSaving(false);
        }
      }
    } catch (err) {
      setFormError(err);
    }
  };

  return (
    <form className="flex flex-col flex-1 min-h-0" onSubmit={(e) => void handleSubmit(e)}>
      <div className="flex-1 overflow-y-auto p-5 space-y-3.5">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
          <div>
            <label className="text-xs font-bold block mb-1.5" htmlFor="sub-con">
              Consumer
            </label>
            <Select
              id="sub-con"
              value={activeConsumerId}
              onValueChange={setConsumerId}
              disabled={editing}
              options={consumers.map((c) => ({
                value: c.id,
                label: c.name,
                meta: c.status !== "active" ? c.status : undefined,
              }))}
            />
          </div>
          <div>
            <label className="text-xs font-bold block mb-1.5" htmlFor="sub-src">
              Source
            </label>
            <Select
              id="sub-src"
              value={activeSourceId}
              onValueChange={handleSourceChange}
              disabled={editing}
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
          />
        ) : (
          <div>
            <label className="text-xs font-bold block mb-1.5" htmlFor="sub-types">
              事件类型白名单（逗号分隔，留空匹配全部）
            </label>
            <input
              id="sub-types"
              className="ec-input font-mono-code text-xs"
              value={genericTypesRaw}
              onChange={(e) => {
                setGenericTypesRaw(e.target.value);
                setFormError(null);
              }}
            />
          </div>
        )}

        <div>
          <label className="text-xs font-bold block mb-1.5" htmlFor="sub-ex">
            排除作者（逗号分隔）
          </label>
          <input
            id="sub-ex"
            className="ec-input font-mono-code text-xs"
            placeholder="dependabot[bot], renovate[bot]"
            value={excludeRaw}
            onChange={(e) => handleExcludeChange(e.target.value)}
          />
        </div>

        <ConditionEditor conditions={conditions} onChange={handleConditionsChange} />

        {isGitHubWebhook && onPreview && (previewLoading || previewResult !== null || previewError !== null) && (
          <SubscriptionPreviewPanel
            result={previewResult}
            loading={previewLoading}
            error={previewError}
            onDismissError={() => setPreviewError(null)}
          />
        )}

        <ProblemAlert error={formError} onDismiss={() => setFormError(null)} />
      </div>

      <footer className="px-5 py-3.5 bg-[var(--color-base-200)] border-t border-[var(--color-border)] shrink-0 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          {isGitHubWebhook && onPreview && (
            <button
              type="button"
              className="ec-btn"
              disabled={previewLoading || saving}
              onClick={() => void handlePreview()}
            >
              <Eye className="w-4 h-4" aria-hidden="true" />
              <span>{previewLoading ? "正在预览…" : "预览匹配"}</span>
            </button>
          )}
          {isGitHubWebhook && (
            <span aria-label="筛选摘要" className="text-xs font-semibold text-[var(--color-muted)] tabular-nums">
              {githubDraft.mode === "all"
                ? `将保存：全部事件${githubDraft.types[0] === "*" ? "（*）" : "（types: []）"}`
                : `将保存 ${githubDraft.types.length} 条规则`}
            </span>
          )}
        </div>
        <div className="flex items-center gap-2 ml-auto">
          <button type="button" className="ec-btn" onClick={onCancel}>
            取消
          </button>
          <button type="submit" className="ec-btn ec-btn-primary" disabled={saving}>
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
