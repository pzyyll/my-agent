import type { Consumer, Source, Subscription } from "@event-center/sdk/generated";
import { Eye } from "lucide-react";
import { useRef, useState, type FormEvent } from "react";
import { splitCSV } from "../../lib/format.ts";
import {
  buildGitHubFilter,
  buildGitHubPatchBody,
  buildGitHubPreviewRequest,
  defaultGitHubDraft,
  draftFromGitHubFilter,
  type GitHubFilterDraft,
  type GitHubScopeMode,
  type PreviewRequestBody,
  type SubscriptionPreview,
} from "../../lib/github-event-selection.ts";
import { ProblemAlert } from "../ui/primitives.tsx";
import { GitHubFilterEditor } from "./github-filter-editor.tsx";
import { SubscriptionPreviewPanel } from "./subscription-preview.tsx";

export type SubscriptionFilterBody = {
  types?: string[];
  exclude_actors?: string[];
};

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
  initialConsumerId?: string;
  initialSourceId?: string;
  subscription?: Subscription;
  editSource?: Source;
  onCancel: () => void;
  onSave: (payload: SaveSubscriptionPayload) => Promise<void>;
  onPreview?: (body: PreviewRequestBody) => Promise<SubscriptionPreview>;
};

function normalizeScopeMode(mode: string | undefined): GitHubScopeMode {
  return mode === "legacy_v1" || mode === "legacy_v2" ? mode : "current";
}

export function SubscriptionForm({
  mode,
  consumers,
  sources,
  initialConsumerId,
  initialSourceId,
  subscription,
  editSource,
  onCancel,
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

  if (!resolvedSource) {
    return (
      <div className="flex flex-col flex-1 min-h-0">
        <div className="flex-1 overflow-y-auto p-5">
          <div role="status" className="ec-card p-3 text-xs text-[var(--color-muted)]">
            {editing ? "正在加载实际订阅的 Source…" : "正在加载 Source…"}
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

  const handlePreview = async () => {
    if (!onPreview || !isGitHubWebhook) return;
    setFormError(null);
    const built = buildGitHubPreviewRequest({
      sourceId: activeSourceId,
      draft: githubDraft,
      excludeActors: splitCSV(excludeRaw),
      scopeMode,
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
          const built = buildGitHubFilter(githubDraft, exclude);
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

      const types = splitCSV(genericTypesRaw);
      const filter: SubscriptionFilterBody = {
        ...(types.length > 0 ? { types } : {}),
        ...(exclude.length > 0 ? { exclude_actors: exclude } : {}),
      };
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
            <select
              id="sub-con"
              className="ec-select"
              value={activeConsumerId}
              disabled={editing}
              onChange={(e) => setConsumerId(e.target.value)}
            >
              {consumers.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="text-xs font-bold block mb-1.5" htmlFor="sub-src">
              Source
            </label>
            <select
              id="sub-src"
              className="ec-select"
              value={activeSourceId}
              disabled={editing}
              onChange={(e) => handleSourceChange(e.target.value)}
            >
              {sources.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.kind === "webhook" && s.provider === "github" ? `${s.name} (GitHub)` : s.name}
                </option>
              ))}
            </select>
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
