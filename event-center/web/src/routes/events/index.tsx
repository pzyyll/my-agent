import { listEvents, listSources } from "@event-center/sdk/generated";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { Select } from "../../components/ui/primitives.tsx";
import { unwrap } from "../../lib/api.ts";
import { formatTime } from "../../lib/format.ts";

export function EventsPage() {
  const navigate = useNavigate();
  const search = useSearch({ strict: false }) as { source_id?: string; type?: string; cursor?: string };

  const sourcesQuery = useQuery({
    queryKey: ["sources", "all-select"],
    queryFn: async () => unwrap(await listSources({ query: { limit: 100 } })),
  });
  const eventsQuery = useQuery({
    queryKey: ["events", search.source_id ?? "", search.type ?? "", search.cursor ?? ""],
    queryFn: async () =>
      unwrap(
        await listEvents({
          query: {
            limit: 50,
            ...(search.source_id ? { source_id: search.source_id } : {}),
            ...(search.type ? { type: search.type } : {}),
            ...(search.cursor ? { cursor: search.cursor } : {}),
          },
        }),
      ),
  });

  const sourceMap = new Map((sourcesQuery.data?.items ?? []).map((s) => [s.source.id, s.source.name]));
  const updateFilter = (next: { source_id?: string; type?: string; cursor?: string }) => {
    void navigate({
      to: "/events",
      search: {
        ...(next.source_id ? { source_id: next.source_id } : {}),
        ...(next.type ? { type: next.type } : {}),
        ...(next.cursor ? { cursor: next.cursor } : {}),
      } as never,
    });
  };

  return (
    <div className="space-y-4">
      <div className="ec-card p-4 flex flex-wrap items-center gap-2">
        <Select
          className="!w-auto min-w-[10.5rem]"
          ariaLabel="按事件源筛选"
          value={search.source_id ?? ""}
          onValueChange={(source_id) => updateFilter({ source_id, type: search.type })}
          options={[
            { value: "", label: "全部事件源" },
            ...(sourcesQuery.data?.items.map((s) => ({
              value: s.source.id,
              label: s.source.name,
              meta: s.source.kind === "webhook" && s.source.provider === "github" ? "GitHub" : s.source.kind,
            })) ?? []),
          ]}
        />
        <input
          className="ec-input !w-auto min-w-[200px] font-mono-code text-xs"
          placeholder="事件类型精确过滤…"
          value={search.type ?? ""}
          onChange={(e) => updateFilter({ source_id: search.source_id, type: e.target.value })}
        />
      </div>

      <div className="ec-card overflow-hidden">
        <div tabIndex={0} role="region" aria-label="历史事件列表" className="ec-table-region">
          <table className="ec-table ec-stack">
            <thead>
              <tr>
                <th>事件 ID</th>
                <th>类型</th>
                <th>来源</th>
                <th>Subject</th>
                <th>接收时间 (UTC)</th>
              </tr>
            </thead>
            <tbody>
              {eventsQuery.data?.items.length ? (
                eventsQuery.data.items.map((ev) => (
                  <tr key={ev.id}>
                    <td data-label="事件 ID">
                      <Link
                        to="/events/$eventId"
                        params={{ eventId: ev.id }}
                        className="font-mono-code font-bold text-xs underline"
                      >
                        {ev.id.slice(0, 8)}…
                      </Link>
                    </td>
                    <td data-label="类型"><span className="ec-badge ec-badge-soft font-mono-code">{ev.type}</span></td>
                    <td data-label="来源" className="font-semibold text-xs">{sourceMap.get(ev.source_id) ?? ev.source_id.slice(0, 8)}</td>
                    <td data-label="Subject" className="font-mono-code text-xs truncate max-w-[220px]">{ev.subject || ev.external_id}</td>
                    <td data-label="接收时间" className="font-mono-code text-xs text-[var(--color-muted)] whitespace-nowrap">{formatTime(ev.received_at)}</td>
                  </tr>
                ))
              ) : (
                <tr>
                  <td colSpan={5} className="text-center py-8 text-xs text-[var(--color-muted)]">
                    {eventsQuery.isLoading ? "加载中…" : "暂无事件"}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        {(eventsQuery.data?.next_cursor || search.cursor) && (
          <div className="p-3 border-t border-[var(--color-border)] flex justify-end gap-2">
            {search.cursor && (
              <button type="button" className="ec-btn ec-btn-sm" onClick={() => updateFilter({ source_id: search.source_id, type: search.type })}>
                返回首页
              </button>
            )}
            {eventsQuery.data?.next_cursor && (
              <button
                type="button"
                className="ec-btn ec-btn-sm"
                onClick={() => updateFilter({ source_id: search.source_id, type: search.type, cursor: eventsQuery.data?.next_cursor })}
              >
                下一页
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
