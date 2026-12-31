import { listDeliveries, replayDelivery, type Delivery } from "@event-center/sdk/generated";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { AlertTriangle, CheckCircle2, RotateCw } from "lucide-react";
import { useState } from "react";
import { Modal, ProblemAlert, useToast } from "../components/ui/primitives.tsx";
import { unwrap } from "../lib/api.ts";
import { runBatchReplay } from "../lib/format.ts";

export function DeadLettersPage() {
  const qc = useQueryClient();
  const toast = useToast();
  const query = useQuery({
    queryKey: ["deliveries", "dead_letter"],
    queryFn: async () => unwrap(await listDeliveries({ query: { status: "dead_letter", limit: 100 } })),
  });

  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [detail, setDetail] = useState<Delivery | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [batchBusy, setBatchBusy] = useState(false);

  const items = query.data?.items ?? [];
  const allChecked = items.length > 0 && items.every((d) => selected.has(d.id));
  const selectedIds = items.filter((d) => selected.has(d.id)).map((d) => d.id);

  const refreshAll = async () => {
    await qc.invalidateQueries({ queryKey: ["deliveries"] });
    await qc.invalidateQueries({ queryKey: ["overview"] });
  };

  const handleReplayOne = async (id: string) => {
    setError(null);
    try {
      unwrap(await replayDelivery({ path: { id } }));
      setSelected((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
      await refreshAll();
      toast.push(`已重放死信 ${id.slice(0, 8)}`, "success");
    } catch (err) {
      setError(err);
    }
  };

  const handleReplayBatch = async () => {
    if (!selectedIds.length) return;
    setError(null);
    setBatchBusy(true);
    try {
      const res = await runBatchReplay(selectedIds, async (id) => unwrap(await replayDelivery({ path: { id } })));
      setSelected(new Set(res.failed.map((f) => f.id)));
      await refreshAll();
      if (res.failed.length === 0) {
        toast.push(`批量重放完成：成功 ${res.succeeded.length} 条`, "success");
      } else {
        toast.push(`部分成功：成功 ${res.succeeded.length} 条，失败 ${res.failed.length} 条`, "warning");
        setError(new Error(`失败明细：${res.failed.map((f) => `${f.id.slice(0, 8)}: ${f.error}`).join("; ")}`));
      }
    } finally {
      setBatchBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <ProblemAlert error={error} onDismiss={() => setError(null)} />
      <div className={`ec-alert ${items.length ? "ec-alert-error-soft" : "ec-alert-success-outline"} justify-between items-center flex-wrap gap-3`}>
        <div className="flex items-start gap-2.5 text-xs">
          {items.length ? <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" /> : <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0" />}
          <div>
            <strong>{items.length ? `当前有 ${items.length} 条死信投递已停止自动重试` : "死信队列已清空"}</strong>
            <div className="opacity-85 mt-0.5">
              {items.length ? "确认下游消费端恢复正常后，可单条或勾选批量重放回 pending 状态。" : "所有投递重试均已正常收敛。"}
            </div>
          </div>
        </div>
        {selectedIds.length > 0 && (
          <button type="button" className="ec-btn ec-btn-primary ec-btn-sm" disabled={batchBusy} onClick={() => void handleReplayBatch()}>
            <RotateCw className="w-3.5 h-3.5" aria-hidden="true" />
            {batchBusy ? "重放中…" : `批量重放 (${selectedIds.length})`}
          </button>
        )}
      </div>

      <div className="ec-card overflow-hidden">
        <div tabIndex={0} role="region" aria-label="死信队列" className="ec-table-region">
          <table className="ec-table ec-stack">
            <thead>
              <tr>
                <th className="w-10">
                  <input
                    type="checkbox"
                    className="ec-check"
                    aria-label="全选死信"
                    checked={allChecked}
                    onChange={(e) => setSelected(e.target.checked ? new Set(items.map((d) => d.id)) : new Set())}
                  />
                </th>
                <th>投递 ID</th>
                <th>事件</th>
                <th>尝试次数</th>
                <th>最后错误原因</th>
                <th className="text-right">操作</th>
              </tr>
            </thead>
            <tbody>
              {items.length ? (
                items.map((d) => (
                  <tr key={d.id}>
                    <td data-label="选择">
                      <input
                        type="checkbox"
                        className="ec-check"
                        aria-label={`选择 ${d.id}`}
                        checked={selected.has(d.id)}
                        onChange={(e) => {
                          setSelected((prev) => {
                            const next = new Set(prev);
                            if (e.target.checked) next.add(d.id);
                            else next.delete(d.id);
                            return next;
                          });
                        }}
                      />
                    </td>
                    <td data-label="投递 ID" className="font-mono-code font-bold text-xs">{d.id.slice(0, 8)}…</td>
                    <td data-label="事件">
                      <Link to="/events/$eventId" params={{ eventId: d.event_id }} className="font-mono-code text-xs underline">
                        {d.event_id.slice(0, 8)}…
                      </Link>
                    </td>
                    <td data-label="尝试次数" className="font-mono-code tabular-nums text-xs">{d.attempt_count} / {d.max_attempts}</td>
                    <td data-label="错误原因" className="text-xs max-w-[300px] truncate">{d.last_error || "—"}</td>
                    <td data-label="操作" className="text-right">
                      <div className="inline-flex gap-1.5">
                        <button type="button" className="ec-btn ec-btn-sm" onClick={() => setDetail(d)}>详情</button>
                        <button type="button" className="ec-btn ec-btn-primary ec-btn-sm" onClick={() => void handleReplayOne(d.id)}>
                          <RotateCw className="w-3.5 h-3.5" aria-hidden="true" />
                          重放
                        </button>
                      </div>
                    </td>
                  </tr>
                ))
              ) : (
                <tr>
                  <td colSpan={6} className="text-center py-10 text-xs text-[var(--color-muted)]">
                    {query.isLoading ? "加载中…" : "死信队列为空"}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      <Modal open={detail !== null} onOpenChange={(open) => { if (!open) setDetail(null); }} title={`死信错误详情 · ${detail?.id.slice(0, 8) ?? ""}`}>
        {detail && (
          <div className="space-y-3 text-xs">
            <div className="ec-card-soft p-3 font-mono-code">
              attempt_count: {detail.attempt_count} / {detail.max_attempts} · event_id: {detail.event_id}
            </div>
            <pre className="ec-code-block p-4 overflow-x-auto font-mono-code whitespace-pre-wrap m-0">
              {detail.last_error || "（无错误详情）"}
            </pre>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" className="ec-btn" onClick={() => setDetail(null)}>关闭</button>
              <button type="button" className="ec-btn ec-btn-primary" onClick={() => { const id = detail.id; setDetail(null); void handleReplayOne(id); }}>
                立即重放
              </button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
