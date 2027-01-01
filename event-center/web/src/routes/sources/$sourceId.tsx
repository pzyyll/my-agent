import { Tabs } from "@base-ui/react";
import {
  checkWatcher,
  deleteSource,
  getSource,
  listEvents,
  listSubscriptions,
  patchSource,
  patchWatcher,
  rotateWebhookSecret,
  verifyWebhook,
} from "@event-center/sdk/generated";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { AlertTriangle, ArrowLeft, Pause, Play, RefreshCw, RotateCw, ShieldCheck, Trash2 } from "lucide-react";
import { useState } from "react";
import { SourceEventsHistory } from "../../components/events/event-history.tsx";
import { SubscriptionFilterSummary } from "../../components/subscriptions/subscription-filter-summary.tsx";
import {
  ConfirmDialog,
  CopyButton,
  ProblemAlert,
  SecretRevealModal,
  StatusBadge,
  ToggleSwitch,
  useToast,
} from "../../components/ui/primitives.tsx";
import { ApiProblemError, unwrap } from "../../lib/api.ts";
import { formatTime } from "../../lib/format.ts";
import { withoutSource } from "../../lib/source-list.ts";

function sourceIsGone(error: unknown): boolean {
  return error instanceof ApiProblemError && error.status === 404;
}

export function SourceDetailPage() {
  const { sourceId } = useParams({ strict: false }) as { sourceId: string };
  const qc = useQueryClient();
  const navigate = useNavigate();
  const toast = useToast();

  const [deleted, setDeleted] = useState(false);
  const sourceQuery = useQuery({
    queryKey: ["sources", sourceId],
    queryFn: async () => unwrap(await getSource({ path: { id: sourceId } })),
    enabled: !deleted,
    retry: (failureCount, error) => !sourceIsGone(error) && failureCount < 3,
  });
  const subsQuery = useQuery({
    queryKey: ["subscriptions", "by-source", sourceId],
    queryFn: async () => unwrap(await listSubscriptions({ query: { source_id: sourceId, limit: 50 } })),
  });
  const eventsQuery = useQuery({
    queryKey: ["events", "by-source", sourceId],
    queryFn: async () => unwrap(await listEvents({ query: { source_id: sourceId, limit: 20 } })),
  });

  const [error, setError] = useState<unknown>(null);
  const [rotatedSecret, setRotatedSecret] = useState<string | null>(null);
  const [confirmRotate, setConfirmRotate] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [intervalInput, setIntervalInput] = useState<number | null>(null);
  const [preInput, setPreInput] = useState<boolean | null>(null);

  const item = sourceQuery.data;
  const gone = deleted || sourceIsGone(sourceQuery.error);
  if (gone || !item) {
    return (
      <div className="space-y-4">
        <ProblemAlert error={gone ? null : sourceQuery.error} />
        <div className="ec-card p-6 space-y-3 text-xs text-[var(--color-muted)]">
          <p>
            {gone
              ? "事件源已删除或不存在。"
              : sourceQuery.isError
                ? "事件源详情加载失败。"
                : "加载事件源详情…"}
          </p>
          {(gone || sourceQuery.isError) && (
            <Link to="/sources" className="ec-btn ec-btn-sm no-underline">
              返回列表
            </Link>
          )}
        </div>
      </div>
    );
  }
  const s = item.source;
  const effectiveInterval = intervalInput ?? item.watcher?.interval_seconds ?? 900;
  const effectivePre = preInput ?? item.watcher?.config.include_prereleases ?? false;

  const refreshSource = async () => {
    await qc.invalidateQueries({ queryKey: ["sources", sourceId] });
    await qc.invalidateQueries({ queryKey: ["sources"] });
    await qc.invalidateQueries({ queryKey: ["overview"] });
  };

  const handleToggleStatus = async () => {
    setError(null);
    try {
      unwrap(await patchSource({ path: { id: s.id }, body: { status: s.status === "active" ? "paused" : "active" } }));
      await refreshSource();
      toast.push("事件源状态已更新", "success");
    } catch (err) {
      setError(err);
    }
  };

  const handleVerify = async () => {
    setError(null);
    try {
      unwrap(await verifyWebhook({ path: { id: s.id } }));
      await refreshSource();
      toast.push("已刷新验证状态", "success");
    } catch (err) {
      setError(err);
    }
  };

  const handleRotate = async () => {
    setError(null);
    try {
      const res = unwrap(await rotateWebhookSecret({ path: { id: s.id } }));
      setRotatedSecret(res.secret);
      await refreshSource();
    } catch (err) {
      setError(err);
    }
  };

  const handleCheckWatcher = async () => {
    setError(null);
    try {
      const res = unwrap(await checkWatcher({ path: { id: s.id } }));
      await refreshSource();
      await qc.invalidateQueries({ queryKey: ["events", "by-source", sourceId] });
      toast.push(`检查完成：新增 ${res.new_events} 条事件`, "success");
    } catch (err) {
      setError(err);
    }
  };

  const handleSaveWatcher = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      unwrap(
        await patchWatcher({
          path: { id: s.id },
          body: { interval_seconds: effectiveInterval, include_prereleases: effectivePre },
        }),
      );
      await refreshSource();
      toast.push("Watcher 规则已保存", "success");
    } catch (err) {
      setError(err);
    }
  };

  const handleDelete = async () => {
    setError(null);
    const id = s.id;
    try {
      unwrap(await deleteSource({ path: { id } }));
    } catch (err) {
      setError(err);
      return;
    }
    qc.setQueriesData({ queryKey: ["sources"] }, (current) => withoutSource(current, id));
    setDeleted(true);
    toast.push("事件源已删除", "warning");
    await navigate({ to: "/sources" });
    void qc.invalidateQueries({ queryKey: ["sources"] });
    void qc.invalidateQueries({ queryKey: ["subscriptions"] });
    void qc.invalidateQueries({ queryKey: ["events"] });
    void qc.invalidateQueries({ queryKey: ["deliveries"] });
    void qc.invalidateQueries({ queryKey: ["overview"] });
  };

  return (
    <div className="space-y-4">
      <ProblemAlert error={error} onDismiss={() => setError(null)} />
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <Link to="/sources" className="ec-btn ec-btn-sm no-underline">
            <ArrowLeft className="w-3.5 h-3.5" aria-hidden="true" />
            返回列表
          </Link>
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h2 className="text-lg font-extrabold truncate">{s.name}</h2>
              <StatusBadge status={s.status} />
              <span className="ec-badge ec-badge-soft">{s.kind} · {s.provider}</span>
            </div>
            <p className="text-xs font-mono-code text-[var(--color-muted)]">id: {s.id}</p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {s.status !== "archived" && (
            <button type="button" className="ec-btn ec-btn-sm" onClick={() => void handleToggleStatus()}>
              {s.status === "active" ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
              {s.status === "active" ? "暂停" : "恢复"}
            </button>
          )}
          {s.kind === "watcher" && (
            <button type="button" className="ec-btn ec-btn-primary ec-btn-sm" onClick={() => void handleCheckWatcher()}>
              <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
              立即检查
            </button>
          )}
          {s.kind === "webhook" && (
            <button type="button" className="ec-btn ec-btn-primary ec-btn-sm" onClick={() => setConfirmRotate(true)}>
              <RotateCw className="w-3.5 h-3.5" aria-hidden="true" />
              轮换密钥
            </button>
          )}
          <button type="button" className="ec-btn ec-btn-error ec-btn-sm" onClick={() => setConfirmDelete(true)}>
            <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
            删除
          </button>
        </div>
      </div>

      <div className="ec-card overflow-hidden">
        <Tabs.Root defaultValue="config">
          <div className="px-4 pt-2 border-b border-[var(--color-border)]">
            <Tabs.List className="ec-tablist border-b-0">
              <Tabs.Tab value="config" className="ec-tab">接入配置</Tabs.Tab>
              <Tabs.Tab value="subs" className="ec-tab">关联订阅 ({subsQuery.data?.items.length ?? 0})</Tabs.Tab>
              <Tabs.Tab value="events" className="ec-tab">最近事件 ({eventsQuery.data?.items.length ?? 0})</Tabs.Tab>
            </Tabs.List>
          </div>

          <div className="p-5">
            <Tabs.Panel value="config">
              {item.webhook && (
                <div className="space-y-4">
                  <div>
                    <label className="text-xs font-bold text-[var(--color-muted)] block mb-1.5">公网接收 URL</label>
                    <div className="flex gap-2">
                      <input className="ec-input font-mono-code text-xs" readOnly value={item.webhook.url} />
                      <CopyButton value={item.webhook.url} />
                    </div>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
                    <div className="ec-card-soft p-3">
                      <div className="text-[var(--color-muted)] mb-1">验签方式</div>
                      <div className="font-mono-code font-bold">{item.webhook.verification_type}</div>
                    </div>
                    <div className="ec-card-soft p-3">
                      <div className="text-[var(--color-muted)] mb-1">首次验证</div>
                      <div className="font-bold">{item.webhook.verified_at ? formatTime(item.webhook.verified_at) : "待验证"}</div>
                    </div>
                    <div className="ec-card-soft p-3">
                      <div className="text-[var(--color-muted)] mb-1">最近请求</div>
                      <div className="font-bold">{formatTime(item.webhook.last_received_at)}</div>
                    </div>
                  </div>
                  <button type="button" className="ec-btn ec-btn-sm" onClick={() => void handleVerify()}>
                    <ShieldCheck className="w-3.5 h-3.5" aria-hidden="true" />
                    刷新验证状态
                  </button>
                </div>
              )}

              {item.watcher && (
                <div className="space-y-4">
                  {item.watcher.last_error && (
                    <div className="ec-alert ec-alert-warning-dashed">
                      <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
                      <span className="text-xs"><strong>最近错误：</strong>{item.watcher.last_error}</span>
                    </div>
                  )}
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
                    <div className="ec-card-soft p-3">
                      <div className="text-[var(--color-muted)] mb-1">目标仓库</div>
                      <div className="font-mono-code font-bold">{item.watcher.config.repository}</div>
                    </div>
                    <div className="ec-card-soft p-3">
                      <div className="text-[var(--color-muted)] mb-1">已知版本基线</div>
                      <div className="font-mono-code font-bold tabular-nums">{item.watcher.known_count ?? 0}</div>
                    </div>
                    <div className="ec-card-soft p-3">
                      <div className="text-[var(--color-muted)] mb-1">下次检查</div>
                      <div className="font-bold">{formatTime(item.watcher.next_check_at)}</div>
                    </div>
                  </div>
                  <form className="grid grid-cols-1 sm:grid-cols-3 gap-4 items-end pt-3 border-t border-[var(--color-border)]" onSubmit={handleSaveWatcher}>
                    <div>
                      <label className="text-xs font-bold block mb-1.5" htmlFor="w-int">检查周期（秒）</label>
                      <input
                        id="w-int"
                        type="number"
                        min={30}
                        max={86400}
                        className="ec-input tabular-nums"
                        value={effectiveInterval}
                        onChange={(e) => setIntervalInput(Number(e.target.value))}
                      />
                    </div>
                    <div className="flex items-center justify-between p-2.5 ec-card-soft">
                      <span className="text-xs font-semibold">包含预发布版本</span>
                      <ToggleSwitch checked={effectivePre} onCheckedChange={setPreInput} />
                    </div>
                    <div>
                      <button type="submit" className="ec-btn ec-btn-primary">保存配置</button>
                    </div>
                  </form>
                </div>
              )}
            </Tabs.Panel>

            <Tabs.Panel value="subs">
              <div className="space-y-2.5">
                {subsQuery.data?.items.length ? (
                  subsQuery.data.items.map((sub) => (
                    <div key={sub.id} className="flex flex-wrap items-center justify-between gap-3 p-3 ec-card-soft text-xs">
                      <div>
                        <div className="font-bold" data-testid="subscription-list-title">{sub.title}</div>
                        <div className="font-mono-code font-bold">consumer: {sub.consumer_id}</div>
                        <div className="mt-1">
                          <SubscriptionFilterSummary filter={sub.filter} scopeMode={sub.scope_mode} />
                        </div>
                      </div>
                      <span className={`ec-badge ${sub.enabled ? "ec-badge-success" : "ec-badge-soft"}`}>
                        {sub.enabled ? "已启用" : "已停用"}
                      </span>
                    </div>
                  ))
                ) : (
                  <div className="text-xs text-[var(--color-muted)] py-6 text-center">暂无关联订阅</div>
                )}
              </div>
            </Tabs.Panel>

            <Tabs.Panel value="events">
              <SourceEventsHistory
                items={eventsQuery.data?.items ?? []}
                loading={eventsQuery.isLoading}
                renderEventLink={(ev, content, className) => (
                  <Link
                    to="/events/$eventId"
                    params={{ eventId: ev.id }}
                    className={className}
                  >
                    {content}
                  </Link>
                )}
              />
            </Tabs.Panel>
          </div>
        </Tabs.Root>
      </div>

      <ConfirmDialog
        open={confirmRotate}
        onOpenChange={setConfirmRotate}
        title="轮换 Webhook 签名密钥"
        message="旧密钥将立即失效，请及时更新外部发送方的 Secret 配置。确认轮换吗？"
        confirmLabel="确认轮换"
        onConfirm={() => void handleRotate()}
      />
      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title="删除事件源"
        message={`确认删除事件源 “${s.name}” 吗？事件源及其 Webhook 或 Watcher、已接收事件、关联订阅和投递记录将一并删除，且不可恢复。`}
        confirmLabel="确认删除"
        destructive
        onConfirm={() => void handleDelete()}
      />
      <SecretRevealModal
        secret={rotatedSecret}
        title="新 Webhook 签名密钥（仅展示一次）"
        warning="旧密钥已失效，请立即复制到外部发送方配置中。"
        label="Webhook Secret"
        onClose={() => setRotatedSecret(null)}
      />
    </div>
  );
}
