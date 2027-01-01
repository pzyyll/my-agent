import {
  createSubscription,
  deleteSubscription,
  getSource,
  getSubscription,
  listConsumers,
  listSources,
  listSubscriptions,
  patchSubscription,
  previewSubscription,
  type Subscription,
} from "@event-center/sdk/generated";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { Pencil, Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { SubscriptionFilterSummary } from "../components/subscriptions/subscription-filter-summary.tsx";
import { SubscriptionForm, type SaveSubscriptionPayload } from "../components/subscriptions/subscription-form.tsx";
import {
  ConfirmDialog,
  Modal,
  ProblemAlert,
  Select,
  ToggleSwitch,
  useToast,
} from "../components/ui/primitives.tsx";
import { unwrap } from "../lib/api.ts";
import { formatTime } from "../lib/format.ts";
import type { PreviewRequestBody, SubscriptionPreview } from "../lib/github-event-selection.ts";
import {
  instructionsSourceLabel,
  readSubscriptionInstructions,
} from "../lib/subscription-instructions.ts";
import { assertSubscriptionRulesSupported, type HealthFetcher } from "../lib/subscription-rules.ts";

type CreateSubscriptionPayload = Extract<SaveSubscriptionPayload, { kind: "create" }>;
type PatchSubscriptionPayload = Extract<SaveSubscriptionPayload, { kind: "patch" }>;

export type SubscriptionRouteDeps = {
  fetchHealthz?: HealthFetcher;
  createSubscription?: (input: { body: CreateSubscriptionPayload["body"] }) => Promise<unknown>;
  patchSubscription?: (input: { path: { id: string }; body: PatchSubscriptionPayload["body"] }) => Promise<unknown>;
  previewSubscription?: (input: { body: PreviewRequestBody }) => Promise<unknown>;
  getSubscription?: (input: { path: { id: string } }) => Promise<unknown>;
};

export async function submitSubscriptionRefresh(
  id: string,
  deps: SubscriptionRouteDeps = {},
): Promise<Subscription> {
  const result = deps.getSubscription
    ? await deps.getSubscription({ path: { id } })
    : await getSubscription({ path: { id } });
  return unwrap<Subscription>(
    result as { data?: Subscription; error?: unknown; response?: Response },
  );
}

export async function submitSubscriptionSave(
  payload: SaveSubscriptionPayload,
  deps: SubscriptionRouteDeps = {},
): Promise<void> {
  await assertSubscriptionRulesSupported(payload.body.filter, deps.fetchHealthz);
  if (payload.kind === "create") {
    const result = deps.createSubscription
      ? await deps.createSubscription({ body: payload.body })
      : await createSubscription({ body: payload.body });
    unwrap(result as { data?: unknown; error?: unknown; response?: Response });
  } else {
    const result = deps.patchSubscription
      ? await deps.patchSubscription({ path: { id: payload.id }, body: payload.body })
      : await patchSubscription({ path: { id: payload.id }, body: payload.body });
    unwrap(result as { data?: unknown; error?: unknown; response?: Response });
  }
}

export async function submitSubscriptionPreview(
  body: PreviewRequestBody,
  deps: SubscriptionRouteDeps = {},
): Promise<SubscriptionPreview> {
  await assertSubscriptionRulesSupported(body.filter, deps.fetchHealthz);
  const result = deps.previewSubscription
    ? await deps.previewSubscription({ body })
    : await previewSubscription({ body });
  return unwrap<SubscriptionPreview>(
    result as { data?: SubscriptionPreview; error?: unknown; response?: Response },
  );
}

export function SubscriptionsPage() {
  const qc = useQueryClient();
  const toast = useToast();
  const navigate = useNavigate();
  const search = useSearch({ strict: false }) as { consumer_id?: string; source_id?: string };

  const consumersQuery = useQuery({
    queryKey: ["consumers"],
    queryFn: async () => unwrap(await listConsumers({ query: { limit: 100 } })),
  });
  const sourcesQuery = useQuery({
    queryKey: ["sources", "all-select"],
    queryFn: async () => unwrap(await listSources({ query: { limit: 100 } })),
  });
  const subsQuery = useQuery({
    queryKey: ["subscriptions", search.consumer_id ?? "", search.source_id ?? ""],
    queryFn: async () =>
      unwrap(
        await listSubscriptions({
          query: {
            limit: 100,
            ...(search.consumer_id ? { consumer_id: search.consumer_id } : {}),
            ...(search.source_id ? { source_id: search.source_id } : {}),
          },
        }),
      ),
  });

  const [formTarget, setFormTarget] = useState<{ mode: "create" } | { mode: "edit"; subscription: Subscription } | null>(null);
  const [formKey, setFormKey] = useState(0);
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);

  const editSourceId = formTarget?.mode === "edit" ? formTarget.subscription.source_id : "";
  const editSourceQuery = useQuery({
    queryKey: ["sources", "detail", editSourceId],
    queryFn: async () => unwrap(await getSource({ path: { id: editSourceId } })),
    enabled: editSourceId !== "",
  });

  const consumerMap = new Map((consumersQuery.data?.items ?? []).map((c) => [c.id, c.name]));
  const sourceMap = new Map((sourcesQuery.data?.items ?? []).map((s) => [s.source.id, s.source.name]));

  const updateFilter = (next: { consumer_id?: string; source_id?: string }) => {
    void navigate({
      to: "/subscriptions",
      search: {
        ...(next.consumer_id ? { consumer_id: next.consumer_id } : {}),
        ...(next.source_id ? { source_id: next.source_id } : {}),
      } as never,
    });
  };

  const openCreate = () => {
    setFormKey((k) => k + 1);
    setFormTarget({ mode: "create" });
  };

  const openEdit = (subscription: Subscription) => {
    setFormKey((k) => k + 1);
    setFormTarget({ mode: "edit", subscription });
  };

  const handleSave = async (payload: SaveSubscriptionPayload) => {
    await submitSubscriptionSave(payload);
    toast.push(payload.kind === "create" ? "订阅已创建" : "订阅已更新", "success");
    setFormTarget(null);
    await qc.invalidateQueries({ queryKey: ["subscriptions"] });
    await qc.invalidateQueries({ queryKey: ["overview"] });
  };

  const handleRefreshSubscription = async (id: string): Promise<Subscription> => {
    const fresh = await submitSubscriptionRefresh(id);
    setFormTarget((current) =>
      current?.mode === "edit" && current.subscription.id === id
        ? { mode: "edit", subscription: fresh }
        : current,
    );
    void qc.invalidateQueries({ queryKey: ["subscriptions"] });
    return fresh;
  };

  const handlePreview = async (body: PreviewRequestBody): Promise<SubscriptionPreview> => {
    return submitSubscriptionPreview(body);
  };

  const handleToggle = async (id: string, enabled: boolean) => {
    setError(null);
    try {
      unwrap(await patchSubscription({ path: { id }, body: { enabled: !enabled } }));
      await qc.invalidateQueries({ queryKey: ["subscriptions"] });
      await qc.invalidateQueries({ queryKey: ["overview"] });
    } catch (err) {
      setError(err);
    }
  };

  const handleDelete = async (id: string) => {
    setError(null);
    try {
      unwrap(await deleteSubscription({ path: { id } }));
      await qc.invalidateQueries({ queryKey: ["subscriptions"] });
      await qc.invalidateQueries({ queryKey: ["overview"] });
      toast.push("订阅已取消", "info");
    } catch (err) {
      setError(err);
    }
  };

  return (
    <div className="space-y-4">
      <ProblemAlert error={error} onDismiss={() => setError(null)} />
      <div className="ec-card p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <Select
            className="!w-auto min-w-[10.5rem]"
            ariaLabel="按 Consumer 筛选"
            value={search.consumer_id ?? ""}
            onValueChange={(consumer_id) => updateFilter({ consumer_id, source_id: search.source_id })}
            options={[
              { value: "", label: "全部 Consumer" },
              ...(consumersQuery.data?.items.map((c) => ({
                value: c.id,
                label: c.name,
                meta: c.status !== "active" ? c.status : undefined,
              })) ?? []),
            ]}
          />
          <Select
            className="!w-auto min-w-[10.5rem]"
            ariaLabel="按 Source 筛选"
            value={search.source_id ?? ""}
            onValueChange={(source_id) => updateFilter({ consumer_id: search.consumer_id, source_id })}
            options={[
              { value: "", label: "全部 Source" },
              ...(sourcesQuery.data?.items.map((s) => ({
                value: s.source.id,
                label: s.source.name,
                meta: s.source.kind === "webhook" && s.source.provider === "github" ? "GitHub" : s.source.kind,
              })) ?? []),
            ]}
          />
        </div>
        <button type="button" className="ec-btn ec-btn-primary" onClick={openCreate}>
          <Plus className="w-4 h-4" aria-hidden="true" />
          新建订阅
        </button>
      </div>

      <div className="ec-card overflow-hidden">
        <div tabIndex={0} role="region" aria-label="订阅列表" className="ec-table-region">
          <table className="ec-table ec-stack">
            <thead>
              <tr>
                <th>标题</th>
                <th>Consumer</th>
                <th>Source</th>
                <th>筛选规则</th>
                <th>排除作者</th>
                <th>订阅指令</th>
                <th>启用</th>
                <th className="text-right">操作</th>
              </tr>
            </thead>
            <tbody>
              {subsQuery.data?.items.length ? (
                subsQuery.data.items.map((sub) => (
                  <tr key={sub.id}>
                    <td data-label="标题" className="font-semibold text-xs" data-testid="subscription-title-cell">
                      {sub.title}
                    </td>
                    <td data-label="Consumer" className="font-mono-code font-bold text-xs">
                      {consumerMap.get(sub.consumer_id) ?? sub.consumer_id}
                    </td>
                    <td data-label="Source" className="font-semibold text-xs">
                      {sourceMap.get(sub.source_id) ?? sub.source_id}
                    </td>
                    <td data-label="筛选规则">
                      <SubscriptionFilterSummary filter={sub.filter} scopeMode={sub.scope_mode} />
                    </td>
                    <td data-label="排除作者">
                      <div className="flex flex-wrap gap-1">
                        {sub.filter.exclude_actors?.length ? (
                          sub.filter.exclude_actors.map((a) => (
                            <span key={a} className="ec-badge ec-badge-outline-warning font-mono-code">{a}</span>
                          ))
                        ) : (
                          <span className="text-xs text-[var(--color-muted)]">无</span>
                        )}
                      </div>
                    </td>
                    <td data-label="订阅指令">
                      {(() => {
                        const instr = readSubscriptionInstructions(sub);
                        return (
                          <div className="space-y-0.5 max-w-[20rem]" data-testid="subscription-instructions-cell">
                            {instr.instructions ? (
                              <div
                                className="text-xs whitespace-pre-wrap break-words"
                                style={{
                                  display: "-webkit-box",
                                  WebkitLineClamp: 3,
                                  WebkitBoxOrient: "vertical",
                                  overflow: "hidden",
                                }}
                              >
                                {instr.instructions}
                              </div>
                            ) : (
                              <span className="text-xs text-[var(--color-muted)]">无</span>
                            )}
                            <div className="text-[11px] text-[var(--color-muted)]">
                              v{instr.instructions_revision} · {formatTime(instr.instructions_updated_at)} ·{" "}
                              {instructionsSourceLabel(instr.instructions_updated_by)}
                            </div>
                          </div>
                        );
                      })()}
                    </td>
                    <td data-label="启用">
                      <ToggleSwitch
                        checked={sub.enabled}
                        ariaLabel="切换订阅启用状态"
                        onCheckedChange={() => void handleToggle(sub.id, sub.enabled)}
                      />
                    </td>
                    <td data-label="操作" className="text-right">
                      <button
                        type="button"
                        className="ec-btn ec-btn-ghost ec-btn-sm"
                        aria-label="编辑订阅"
                        onClick={() => openEdit(sub)}
                      >
                        <Pencil className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className="ec-btn ec-btn-ghost ec-btn-sm"
                        aria-label="取消订阅"
                        onClick={() => setDeleteTarget(sub.id)}
                      >
                        <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>
                    </td>
                  </tr>
                ))
              ) : (
                <tr>
                  <td colSpan={8} className="text-center py-8 text-xs text-[var(--color-muted)]">
                    {subsQuery.isLoading ? "加载中…" : "暂无订阅"}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      <Modal
        open={formTarget !== null}
        onOpenChange={(open) => { if (!open) setFormTarget(null); }}
        title={formTarget?.mode === "edit" ? "编辑订阅" : "新建订阅"}
        description={
          formTarget?.mode === "edit"
            ? "保存会更新筛选规则与订阅指令；也可单独修改标题；指令修改采用版本校验，旧作用域升级需要显式确认，且不会自动回放历史事件。"
            : "绑定 Consumer 与 Source，并按事件类型与动作过滤投递规则"
        }
        wide
        flushBody
      >
        {formTarget?.mode === "edit" ? (
          editSourceQuery.isError ? (
            <div className="p-5 space-y-3">
              <ProblemAlert error={editSourceQuery.error} />
              <div className="flex justify-end gap-2">
                <button type="button" className="ec-btn" onClick={() => setFormTarget(null)}>
                  关闭
                </button>
              </div>
            </div>
          ) : !editSourceQuery.data?.source ? (
            <div className="p-5">
              <div role="status" className="ec-card p-4 text-xs text-[var(--color-muted)]">
                正在按 ID 加载实际订阅的 Source…
              </div>
            </div>
          ) : (
            <SubscriptionForm
              key={formKey}
              mode="edit"
              consumers={consumersQuery.data?.items ?? []}
              sources={[editSourceQuery.data.source]}
              editSource={editSourceQuery.data.source}
              subscription={formTarget.subscription}
              onCancel={() => setFormTarget(null)}
              onSave={handleSave}
              onRefreshSubscription={handleRefreshSubscription}
              onPreview={handlePreview}
            />
          )
        ) : formTarget ? (
          consumersQuery.isError || sourcesQuery.isError ? (
            <div className="p-5 space-y-3">
              <ProblemAlert error={consumersQuery.error ?? sourcesQuery.error} />
              <div className="flex justify-end">
                <button type="button" className="ec-btn" onClick={() => setFormTarget(null)}>
                  关闭
                </button>
              </div>
            </div>
          ) : (
            <SubscriptionForm
              key={formKey}
              mode="create"
              catalogLoading={consumersQuery.isPending || sourcesQuery.isPending}
              consumers={consumersQuery.data?.items ?? []}
              sources={(sourcesQuery.data?.items ?? []).map((s) => s.source)}
              onCancel={() => setFormTarget(null)}
              onGoToSources={() => {
                setFormTarget(null);
                void navigate({ to: "/sources" });
              }}
              onGoToConsumers={() => {
                setFormTarget(null);
                void navigate({ to: "/consumers" });
              }}
              onSave={handleSave}
              onPreview={handlePreview}
            />
          )
        ) : null}
      </Modal>

      <ConfirmDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => { if (!open) setDeleteTarget(null); }}
        title="取消订阅"
        message="确认删除该订阅关系吗？删除后新事件不再向此消费者投递。"
        confirmLabel="确认删除"
        destructive
        onConfirm={() => {
          if (deleteTarget) void handleDelete(deleteTarget);
        }}
      />
    </div>
  );
}
