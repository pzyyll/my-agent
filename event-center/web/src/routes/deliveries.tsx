import { listDeliveries, listSubscriptions, replayDelivery } from "@event-center/sdk/generated";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { RotateCw } from "lucide-react";
import { useState } from "react";
import { ProblemAlert, Select, StatusBadge, useToast } from "../components/ui/primitives.tsx";
import { unwrap } from "../lib/api.ts";
import { formatTime } from "../lib/format.ts";

export function DeliveriesPage() {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const toast = useToast();
  const search = useSearch({ strict: false }) as { status?: string; subscription_id?: string; cursor?: string };
  const [error, setError] = useState<unknown>(null);

  const subsQuery = useQuery({
    queryKey: ["subscriptions", "all-select"],
    queryFn: async () => unwrap(await listSubscriptions({ query: { limit: 100 } })),
  });
  const query = useQuery({
    queryKey: ["deliveries", search.status ?? "", search.subscription_id ?? "", search.cursor ?? ""],
    queryFn: async () =>
      unwrap(
        await listDeliveries({
          query: {
            limit: 50,
            ...(search.status ? { status: search.status as "pending" | "leased" | "retry" | "acknowledged" | "dead_letter" } : {}),
            ...(search.subscription_id ? { subscription_id: search.subscription_id } : {}),
            ...(search.cursor ? { cursor: search.cursor } : {}),
          },
        }),
      ),
  });

  const updateFilter = (next: { status?: string; subscription_id?: string; cursor?: string }) => {
    void navigate({
      to: "/deliveries",
      search: {
        ...(next.status ? { status: next.status } : {}),
        ...(next.subscription_id ? { subscription_id: next.subscription_id } : {}),
        ...(next.cursor ? { cursor: next.cursor } : {}),
      } as never,
    });
  };

  const handleReplay = async (id: string) => {
    setError(null);
    try {
      unwrap(await replayDelivery({ path: { id } }));
      await qc.invalidateQueries({ queryKey: ["deliveries"] });
      await qc.invalidateQueries({ queryKey: ["overview"] });
      toast.push(`已重放投递 ${id.slice(0, 8)}`, "success");
    } catch (err) {
      setError(err);
    }
  };

  return (
    <div className="space-y-4">
      <ProblemAlert error={error} onDismiss={() => setError(null)} />
      <div className="ec-card p-4 flex flex-wrap items-center gap-2">
        <Select
          className="!w-auto min-w-[9.5rem]"
          ariaLabel="按投递状态筛选"
          value={search.status ?? ""}
          onValueChange={(status) => updateFilter({ status, subscription_id: search.subscription_id })}
          options={[
            { value: "", label: "全部状态" },
            ...["pending", "leased", "retry", "acknowledged", "dead_letter"].map((st) => ({
              value: st,
              label: st,
            })),
          ]}
        />
        <Select
          className="!w-auto min-w-[10.5rem]"
          ariaLabel="按订阅筛选"
          value={search.subscription_id ?? ""}
          onValueChange={(subscription_id) => updateFilter({ status: search.status, subscription_id })}
          searchable={(subsQuery.data?.items.length ?? 0) > 8}
          searchPlaceholder="搜索订阅…"
          options={[
            { value: "", label: "全部订阅" },
            ...(subsQuery.data?.items.map((s) => ({
              value: s.id,
              label: `${s.id.slice(0, 8)}…`,
              keywords: s.id,
            })) ?? []),
          ]}
        />
      </div>

      <div className="ec-card overflow-hidden">
        <div tabIndex={0} role="region" aria-label="投递记录" className="ec-table-region">
          <table className="ec-table ec-stack">
            <thead>
              <tr>
                <th>投递 ID</th>
                <th>事件</th>
                <th>状态</th>
                <th>尝试次数</th>
                <th>下次尝试</th>
                <th>最后错误</th>
                <th className="text-right">操作</th>
              </tr>
            </thead>
            <tbody>
              {query.data?.items.length ? (
                query.data.items.map((d) => (
                  <tr key={d.id}>
                    <td data-label="投递 ID" className="font-mono-code font-bold text-xs">{d.id.slice(0, 8)}…</td>
                    <td data-label="事件">
                      <Link to="/events/$eventId" params={{ eventId: d.event_id }} className="font-mono-code text-xs underline">
                        {d.event_id.slice(0, 8)}…
                      </Link>
                    </td>
                    <td data-label="状态"><StatusBadge status={d.status} /></td>
                    <td data-label="尝试次数" className="font-mono-code tabular-nums text-xs">{d.attempt_count} / {d.max_attempts}</td>
                    <td data-label="下次尝试" className="text-xs font-mono-code text-[var(--color-muted)]">{formatTime(d.next_attempt_at)}</td>
                    <td data-label="错误" className="text-xs max-w-[240px] truncate">{d.last_error || "—"}</td>
                    <td data-label="操作" className="text-right">
                      <button
                        type="button"
                        className="ec-btn ec-btn-sm"
                        disabled={d.status === "leased"}
                        onClick={() => void handleReplay(d.id)}
                      >
                        <RotateCw className="w-3.5 h-3.5" aria-hidden="true" />
                        Replay
                      </button>
                    </td>
                  </tr>
                ))
              ) : (
                <tr>
                  <td colSpan={7} className="text-center py-8 text-xs text-[var(--color-muted)]">
                    {query.isLoading ? "加载中…" : "暂无投递记录"}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
