import { getOverview, listEvents, listSources } from "@event-center/sdk/generated";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  Inbox,
  Send,
  Webhook,
} from "lucide-react";
import { StatusBadge } from "../components/ui/primitives.tsx";
import { unwrap } from "../lib/api.ts";
import { formatTime } from "../lib/format.ts";

export function DashboardPage() {
  const overviewQuery = useQuery({
    queryKey: ["overview"],
    queryFn: async () => unwrap(await getOverview()),
    refetchInterval: 20_000,
  });
  const eventsQuery = useQuery({
    queryKey: ["events", "recent"],
    queryFn: async () => unwrap(await listEvents({ query: { limit: 6 } })),
  });
  const sourcesQuery = useQuery({
    queryKey: ["sources", "overview"],
    queryFn: async () => unwrap(await listSources({ query: { limit: 50 } })),
  });

  const ov = overviewQuery.data;
  const dl = ov?.deliveries;
  const totalDlv = dl ? dl.pending + dl.leased + dl.retry + dl.acknowledged + dl.dead_letter : 0;
  const healthPct = totalDlv > 0 ? Math.round(((totalDlv - (dl?.dead_letter ?? 0)) / totalDlv) * 1000) / 10 : 100;
  const ringR = 27;
  const ringCirc = 2 * Math.PI * ringR;
  const ringOffset = ringCirc * (1 - healthPct / 100);
  const failingWatchers = (sourcesQuery.data?.items ?? []).filter((it) => Boolean(it.watcher?.last_error));

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        <div className="ec-card p-4 flex flex-col justify-between gap-2">
          <div className="flex items-center justify-between text-xs font-semibold text-[var(--color-muted)]">
            <span>活跃事件源</span>
            <span className="ec-badge ec-badge-soft !min-h-7 !h-7 !w-7 !p-0"><Webhook className="w-3.5 h-3.5" aria-hidden="true" /></span>
          </div>
          <div className="flex items-end justify-between gap-2">
            <div className="text-3xl font-extrabold tabular-nums">
              {ov?.sources.active ?? "—"}
              <span className="text-base font-semibold text-[var(--color-muted)]"> / {ov?.sources.total ?? "—"}</span>
            </div>
            <span className="ec-badge ec-badge-outline-success">
              <CheckCircle2 className="w-3 h-3" aria-hidden="true" />
              运行中
            </span>
          </div>
          <div className="text-xs text-[var(--color-muted)]">
            paused: {ov?.sources.paused ?? 0} · archived: {ov?.sources.archived ?? 0}
          </div>
        </div>

        <div className="ec-card p-4 flex flex-col justify-between gap-2">
          <div className="flex items-center justify-between text-xs font-semibold text-[var(--color-muted)]">
            <span>24h 接收事件</span>
            <span className="ec-badge ec-badge-soft !min-h-7 !h-7 !w-7 !p-0"><Activity className="w-3.5 h-3.5" aria-hidden="true" /></span>
          </div>
          <div className="text-3xl font-extrabold tabular-nums">{ov?.events_24h ?? "—"}</div>
          <div className="text-xs text-[var(--color-muted)]">
            Consumers 活跃: {ov?.consumers.active ?? 0} / {ov?.consumers.total ?? 0}
          </div>
        </div>

        <div className="ec-card p-4 flex flex-col justify-between gap-2">
          <div className="flex items-center justify-between text-xs font-semibold text-[var(--color-muted)]">
            <span>投递健康评分</span>
            <span className="ec-badge ec-badge-soft !min-h-7 !h-7 !w-7 !p-0"><Send className="w-3.5 h-3.5" aria-hidden="true" /></span>
          </div>
          <div className="flex items-center justify-between gap-2">
            <div>
              <div className="text-3xl font-extrabold tabular-nums">
                {healthPct}
                <span className="text-base font-semibold text-[var(--color-muted)]">%</span>
              </div>
              <div className="text-xs text-[var(--color-muted)]">订阅启用: {ov?.subscriptions.enabled ?? 0}</div>
            </div>
            <svg width="64" height="64" viewBox="0 0 64 64" className="shrink-0" aria-hidden="true">
              <circle cx="32" cy="32" r={ringR} fill="none" stroke="var(--color-base-300)" strokeWidth="6" />
              <circle
                cx="32"
                cy="32"
                r={ringR}
                fill="none"
                stroke="var(--color-base-content)"
                strokeWidth="6"
                strokeLinecap="round"
                strokeDasharray={ringCirc}
                strokeDashoffset={ringOffset}
                transform="rotate(-90 32 32)"
              />
              <text x="32" y="36" textAnchor="middle" fill="var(--color-base-content)" fontSize="13" fontWeight="800">
                {Math.round(healthPct)}
              </text>
            </svg>
          </div>
        </div>

        <Link
          to="/dead-letters"
          className="ec-card p-4 text-left flex flex-col justify-between gap-2 hover:border-[var(--color-error)] transition-colors no-underline text-inherit"
        >
          <div className="flex items-center justify-between text-xs font-semibold text-[var(--color-muted)]">
            <span>死信队列 (Dead Letter)</span>
            <span className={`ec-badge ${(dl?.dead_letter ?? 0) > 0 ? "ec-badge-error" : "ec-badge-success"} !min-h-7 !h-7 !w-7 !p-0`}>
              <Inbox className="w-3.5 h-3.5" aria-hidden="true" />
            </span>
          </div>
          <div className="flex items-end justify-between gap-2">
            <div className="text-3xl font-extrabold tabular-nums">{dl?.dead_letter ?? 0}</div>
            <span className={`ec-badge ${(dl?.dead_letter ?? 0) > 0 ? "ec-badge-outline-error" : "ec-badge-outline-success"}`}>
              {(dl?.dead_letter ?? 0) > 0 ? "待排查重放" : "队列清空"}
            </span>
          </div>
          <div className="text-xs text-[var(--color-muted)]">点击进入死信专页 →</div>
        </Link>
      </div>

      {failingWatchers.length > 0 && (
        <div className="ec-alert ec-alert-warning-dashed justify-between items-center flex-wrap gap-3">
          <div className="flex items-start gap-2.5 min-w-0">
            <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
            <div className="min-w-0 text-xs">
              <strong>{failingWatchers.length} 个 Watcher 存在采集错误：</strong>
              <span className="truncate block">
                {failingWatchers[0]?.source.name} — {failingWatchers[0]?.watcher?.last_error}
              </span>
            </div>
          </div>
          <Link
            to="/sources/$sourceId"
            params={{ sourceId: failingWatchers[0]!.source.id }}
            className="ec-btn ec-btn-sm shrink-0 no-underline"
          >
            排查
          </Link>
        </div>
      )}

      <div className="grid grid-cols-1 xl:grid-cols-12 gap-4">
        <div className="ec-card xl:col-span-7 overflow-hidden">
          <div className="p-4 border-b border-[var(--color-border)] flex items-center justify-between gap-2">
            <h2 className="text-sm font-bold flex items-center gap-2">
              <Activity className="w-4 h-4" aria-hidden="true" />
              最近事件
            </h2>
            <Link to="/events" className="ec-btn ec-btn-ghost ec-btn-sm no-underline">
              查看全部 <ChevronRight className="w-3.5 h-3.5" aria-hidden="true" />
            </Link>
          </div>
          <div tabIndex={0} role="region" aria-label="最近事件" className="ec-table-region">
            <table className="ec-table ec-stack">
              <thead>
                <tr>
                  <th>事件类型</th>
                  <th>Subject</th>
                  <th>接收时间</th>
                </tr>
              </thead>
              <tbody>
                {eventsQuery.data?.items.length ? (
                  eventsQuery.data.items.map((ev) => (
                    <tr key={ev.id}>
                      <td data-label="事件类型">
                        <Link
                          to="/events/$eventId"
                          params={{ eventId: ev.id }}
                          className="ec-badge ec-badge-soft font-mono-code no-underline hover:underline"
                        >
                          {ev.type}
                        </Link>
                      </td>
                      <td data-label="Subject" className="font-mono-code text-xs truncate max-w-[200px]">
                        {ev.subject || ev.external_id}
                      </td>
                      <td data-label="接收时间" className="font-mono-code text-xs text-[var(--color-muted)] whitespace-nowrap">
                        {formatTime(ev.received_at)}
                      </td>
                    </tr>
                  ))
                ) : (
                  <tr>
                    <td colSpan={3} className="text-center py-8 text-xs text-[var(--color-muted)]">
                      暂无事件记录
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>

        <div className="ec-card p-5 xl:col-span-5 space-y-3">
          <h2 className="text-sm font-bold">投递队列状态分布</h2>
          <div className="space-y-2.5 text-xs">
            {(
              [
                ["pending", dl?.pending ?? 0],
                ["leased", dl?.leased ?? 0],
                ["retry", dl?.retry ?? 0],
                ["acknowledged", dl?.acknowledged ?? 0],
                ["dead_letter", dl?.dead_letter ?? 0],
              ] as const
            ).map(([status, count]) => (
              <div
                key={status}
                className="flex items-center justify-between gap-3 p-2.5 rounded-[var(--radius-field)] border border-[var(--color-border)] bg-[var(--color-base-200)]"
              >
                <StatusBadge status={status} />
                <span className="text-sm font-extrabold tabular-nums">{count}</span>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
