import {
  createSubscription,
  deleteSubscription,
  listConsumers,
  listSources,
  listSubscriptions,
  patchSubscription,
} from "@event-center/sdk/generated";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import {
  ConfirmDialog,
  Modal,
  ProblemAlert,
  ToggleSwitch,
  useToast,
} from "../components/ui/primitives.tsx";
import { unwrap } from "../lib/api.ts";
import { splitCSV } from "../lib/format.ts";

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

  const [createOpen, setCreateOpen] = useState(false);
  const [consumerId, setConsumerId] = useState("");
  const [sourceId, setSourceId] = useState("");
  const [typesRaw, setTypesRaw] = useState("github.issue.opened, github.pull_request.opened");
  const [excludeRaw, setExcludeRaw] = useState("dependabot[bot]");
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);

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

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const types = splitCSV(typesRaw);
    const exclude = splitCSV(excludeRaw);
    try {
      unwrap(
        await createSubscription({
          body: {
            consumer_id: consumerId || consumersQuery.data?.items[0]?.id || "",
            source_id: sourceId || sourcesQuery.data?.items[0]?.source.id || "",
            enabled: true,
            filter: {
              ...(types.length ? { types } : {}),
              ...(exclude.length ? { exclude_actors: exclude } : {}),
            },
          },
        }),
      );
      setCreateOpen(false);
      await qc.invalidateQueries({ queryKey: ["subscriptions"] });
      await qc.invalidateQueries({ queryKey: ["overview"] });
      toast.push("订阅已创建", "success");
    } catch (err) {
      setError(err);
    }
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
      <ProblemAlert error={error} />
      <div className="ec-card p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <select
            className="ec-select !w-auto"
            aria-label="按 Consumer 筛选"
            value={search.consumer_id ?? ""}
            onChange={(e) => updateFilter({ consumer_id: e.target.value, source_id: search.source_id })}
          >
            <option value="">全部 Consumer</option>
            {consumersQuery.data?.items.map((c) => (
              <option key={c.id} value={c.id}>{c.name}</option>
            ))}
          </select>
          <select
            className="ec-select !w-auto"
            aria-label="按 Source 筛选"
            value={search.source_id ?? ""}
            onChange={(e) => updateFilter({ consumer_id: search.consumer_id, source_id: e.target.value })}
          >
            <option value="">全部 Source</option>
            {sourcesQuery.data?.items.map((s) => (
              <option key={s.source.id} value={s.source.id}>{s.source.name}</option>
            ))}
          </select>
        </div>
        <button type="button" className="ec-btn ec-btn-primary" onClick={() => setCreateOpen(true)}>
          <Plus className="w-4 h-4" aria-hidden="true" />
          新建订阅
        </button>
      </div>

      <div className="ec-card overflow-hidden">
        <div tabIndex={0} role="region" aria-label="订阅列表" className="ec-table-region">
          <table className="ec-table ec-stack">
            <thead>
              <tr>
                <th>Consumer</th>
                <th>Source</th>
                <th>事件类型白名单</th>
                <th>排除作者</th>
                <th>启用</th>
                <th className="text-right">操作</th>
              </tr>
            </thead>
            <tbody>
              {subsQuery.data?.items.length ? (
                subsQuery.data.items.map((sub) => (
                  <tr key={sub.id}>
                    <td data-label="Consumer" className="font-mono-code font-bold text-xs">
                      {consumerMap.get(sub.consumer_id) ?? sub.consumer_id}
                    </td>
                    <td data-label="Source" className="font-semibold text-xs">
                      {sourceMap.get(sub.source_id) ?? sub.source_id}
                    </td>
                    <td data-label="事件类型">
                      <div className="flex flex-wrap gap-1">
                        {sub.filter.types?.length ? (
                          sub.filter.types.map((t) => (
                            <span key={t} className="ec-badge ec-badge-soft font-mono-code">{t}</span>
                          ))
                        ) : (
                          <span className="text-xs text-[var(--color-muted)]">全部类型</span>
                        )}
                      </div>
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
                  <td colSpan={6} className="text-center py-8 text-xs text-[var(--color-muted)]">
                    {subsQuery.isLoading ? "加载中…" : "暂无订阅"}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      <Modal open={createOpen} onOpenChange={setCreateOpen} title="新建订阅">
        <form className="space-y-3.5" onSubmit={handleCreate}>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="text-xs font-bold block mb-1" htmlFor="sub-con">Consumer</label>
              <select
                id="sub-con"
                className="ec-select"
                value={consumerId || consumersQuery.data?.items[0]?.id || ""}
                onChange={(e) => setConsumerId(e.target.value)}
              >
                {consumersQuery.data?.items.map((c) => (
                  <option key={c.id} value={c.id}>{c.name}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="text-xs font-bold block mb-1" htmlFor="sub-src">Source</label>
              <select
                id="sub-src"
                className="ec-select"
                value={sourceId || sourcesQuery.data?.items[0]?.source.id || ""}
                onChange={(e) => setSourceId(e.target.value)}
              >
                {sourcesQuery.data?.items.map((s) => (
                  <option key={s.source.id} value={s.source.id}>{s.source.name}</option>
                ))}
              </select>
            </div>
          </div>
          <div>
            <label className="text-xs font-bold block mb-1" htmlFor="sub-types">事件类型白名单（逗号分隔，留空匹配全部）</label>
            <input id="sub-types" className="ec-input font-mono-code text-xs" value={typesRaw} onChange={(e) => setTypesRaw(e.target.value)} />
          </div>
          <div>
            <label className="text-xs font-bold block mb-1" htmlFor="sub-ex">排除作者（逗号分隔）</label>
            <input id="sub-ex" className="ec-input font-mono-code text-xs" value={excludeRaw} onChange={(e) => setExcludeRaw(e.target.value)} />
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" className="ec-btn" onClick={() => setCreateOpen(false)}>取消</button>
            <button type="submit" className="ec-btn ec-btn-primary">创建订阅</button>
          </div>
        </form>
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
