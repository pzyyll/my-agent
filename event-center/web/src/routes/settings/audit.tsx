import { listAuditLogs } from "@event-center/sdk/generated";
import { useQuery } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { Select } from "../../components/ui/primitives.tsx";
import { unwrap } from "../../lib/api.ts";
import { formatTime } from "../../lib/format.ts";

export function AuditLogsPage() {
  const navigate = useNavigate();
  const search = useSearch({ strict: false }) as { resource?: string; status_min?: string; cursor?: string };

  const query = useQuery({
    queryKey: ["audit-logs", search.resource ?? "", search.status_min ?? "", search.cursor ?? ""],
    queryFn: async () =>
      unwrap(
        await listAuditLogs({
          query: {
            limit: 50,
            ...(search.resource ? { resource: search.resource } : {}),
            ...(search.status_min ? { status_min: Number(search.status_min) } : {}),
            ...(search.cursor ? { cursor: search.cursor } : {}),
          },
        }),
      ),
  });

  const updateFilter = (next: { resource?: string; status_min?: string; cursor?: string }) => {
    void navigate({
      to: "/settings/audit",
      search: {
        ...(next.resource ? { resource: next.resource } : {}),
        ...(next.status_min ? { status_min: next.status_min } : {}),
        ...(next.cursor ? { cursor: next.cursor } : {}),
      } as never,
    });
  };

  return (
    <div className="space-y-4">
      <div className="ec-card p-4 flex flex-wrap items-center gap-2">
        <Select
          className="!w-auto min-w-[9.5rem]"
          ariaLabel="按资源筛选"
          value={search.resource ?? ""}
          onValueChange={(resource) => updateFilter({ resource, status_min: search.status_min })}
          options={[
            { value: "", label: "全部资源" },
            ...["auth", "sources", "consumers", "subscriptions", "keys", "deliveries"].map((r) => ({
              value: r,
              label: r,
            })),
          ]}
        />
        <Select
          className="!w-auto min-w-[10rem]"
          ariaLabel="按状态码筛选"
          value={search.status_min ?? ""}
          onValueChange={(status_min) => updateFilter({ resource: search.resource, status_min })}
          options={[
            { value: "", label: "全部状态码" },
            { value: "400", label: "仅 4xx / 5xx" },
          ]}
        />
      </div>

      <div className="ec-card overflow-hidden">
        <div tabIndex={0} role="region" aria-label="审计日志" className="ec-table-region">
          <table className="ec-table ec-stack">
            <thead>
              <tr>
                <th>时间 (UTC)</th>
                <th>操作者</th>
                <th>动作</th>
                <th>资源</th>
                <th>状态码</th>
                <th>Request ID</th>
              </tr>
            </thead>
            <tbody>
              {query.data?.items.length ? (
                query.data.items.map((l) => (
                  <tr key={l.id}>
                    <td data-label="时间" className="font-mono-code text-xs text-[var(--color-muted)] whitespace-nowrap">{formatTime(l.at)}</td>
                    <td data-label="操作者" className="font-mono-code text-xs font-semibold">{l.actor_name}</td>
                    <td data-label="动作" className="font-mono-code text-xs">{l.action}</td>
                    <td data-label="资源">
                      <span className="ec-badge ec-badge-soft font-mono-code">
                        {l.resource_type}{l.resource_id ? `:${l.resource_id.slice(0, 8)}` : ""}
                      </span>
                    </td>
                    <td data-label="状态码">
                      <span className={`ec-badge ${l.status >= 400 ? "ec-badge-error" : "ec-badge-success"} tabular-nums`}>
                        {l.status}
                      </span>
                    </td>
                    <td data-label="Request ID" className="font-mono-code text-xs text-[var(--color-muted)]">{l.request_id || "—"}</td>
                  </tr>
                ))
              ) : (
                <tr>
                  <td colSpan={6} className="text-center py-8 text-xs text-[var(--color-muted)]">
                    {query.isLoading ? "加载中…" : "暂无审计记录"}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        {(query.data?.next_cursor || search.cursor) && (
          <div className="p-3 border-t border-[var(--color-border)] flex justify-end gap-2">
            {search.cursor && (
              <button type="button" className="ec-btn ec-btn-sm" onClick={() => updateFilter({ resource: search.resource, status_min: search.status_min })}>
                返回首页
              </button>
            )}
            {query.data?.next_cursor && (
              <button type="button" className="ec-btn ec-btn-sm" onClick={() => updateFilter({ resource: search.resource, status_min: search.status_min, cursor: query.data?.next_cursor })}>
                下一页
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
