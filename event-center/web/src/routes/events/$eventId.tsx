import { Tabs } from "@base-ui/react";
import { getEvent, listDeliveries, replayDelivery } from "@event-center/sdk/generated";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useParams } from "@tanstack/react-router";
import { ArrowLeft, RotateCw, ShieldAlert } from "lucide-react";
import { useState } from "react";
import { CopyButton, ProblemAlert, StatusBadge, useToast } from "../../components/ui/primitives.tsx";
import { unwrap } from "../../lib/api.ts";
import { formatTime } from "../../lib/format.ts";

export function EventDetailPage() {
  const { eventId } = useParams({ strict: false }) as { eventId: string };
  const qc = useQueryClient();
  const toast = useToast();
  const [error, setError] = useState<unknown>(null);

  const eventQuery = useQuery({
    queryKey: ["events", eventId],
    queryFn: async () => unwrap(await getEvent({ path: { id: eventId } })),
  });
  const deliveriesQuery = useQuery({
    queryKey: ["deliveries", "by-event", eventId],
    queryFn: async () => unwrap(await listDeliveries({ query: { event_id: eventId, limit: 100 } })),
  });

  const ev = eventQuery.data;
  if (!ev) {
    return (
      <div className="space-y-4">
        <ProblemAlert error={eventQuery.error} />
        <div className="ec-card p-6 text-xs text-[var(--color-muted)]">加载事件详情…</div>
      </div>
    );
  }

  const cloudJson = JSON.stringify(ev.cloudevent, null, 2);
  const payloadJson = JSON.stringify(ev.payload, null, 2);

  const handleReplay = async (id: string) => {
    setError(null);
    try {
      unwrap(await replayDelivery({ path: { id } }));
      await qc.invalidateQueries({ queryKey: ["deliveries", "by-event", eventId] });
      await qc.invalidateQueries({ queryKey: ["deliveries"] });
      await qc.invalidateQueries({ queryKey: ["overview"] });
      toast.push(`已重放投递 ${id.slice(0, 8)}`, "success");
    } catch (err) {
      setError(err);
    }
  };

  return (
    <div className="space-y-4">
      <ProblemAlert error={error} />
      <div className="flex flex-wrap items-center gap-3">
        <Link to="/events" className="ec-btn ec-btn-sm no-underline">
          <ArrowLeft className="w-3.5 h-3.5" aria-hidden="true" />
          返回事件列表
        </Link>
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <h2 className="text-base font-extrabold">{ev.subject || ev.external_id}</h2>
            <span className="ec-badge ec-badge-soft font-mono-code">{ev.type}</span>
          </div>
          <p className="text-xs font-mono-code text-[var(--color-muted)]">
            id: {ev.id} · external_id: {ev.external_id} · received: {formatTime(ev.received_at)}
          </p>
        </div>
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-12 gap-4">
        <div className="ec-card p-5 xl:col-span-7 space-y-3">
          <div className="ec-alert ec-alert-info-solid !py-2 !px-3 text-xs">
            <ShieldAlert className="w-4 h-4 shrink-0" aria-hidden="true" />
            <span>外部事件属于不可信数据，仅用于观测排查与投递确认。</span>
          </div>
          <Tabs.Root defaultValue="cloudevent">
            <div className="flex items-center justify-between gap-2 border-b border-[var(--color-border)] pb-1">
              <Tabs.List className="ec-tablist border-b-0">
                <Tabs.Tab value="cloudevent" className="ec-tab">CloudEvent 1.0</Tabs.Tab>
                <Tabs.Tab value="payload" className="ec-tab">原始 Payload</Tabs.Tab>
              </Tabs.List>
            </div>
            <Tabs.Panel value="cloudevent" className="pt-3 space-y-2">
              <div className="flex justify-end"><CopyButton value={cloudJson} label="复制 JSON" /></div>
              <pre className="ec-code-block p-4 overflow-x-auto text-xs font-mono-code leading-relaxed m-0">{cloudJson}</pre>
            </Tabs.Panel>
            <Tabs.Panel value="payload" className="pt-3 space-y-2">
              <div className="flex justify-end"><CopyButton value={payloadJson} label="复制 JSON" /></div>
              <pre className="ec-code-block p-4 overflow-x-auto text-xs font-mono-code leading-relaxed m-0">{payloadJson}</pre>
            </Tabs.Panel>
          </Tabs.Root>
        </div>

        <div className="ec-card p-5 xl:col-span-5 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-bold">关联投递记录</h2>
            <span className="ec-badge ec-badge-neutral tabular-nums">{deliveriesQuery.data?.items.length ?? 0}</span>
          </div>
          <div className="space-y-3">
            {deliveriesQuery.data?.items.length ? (
              deliveriesQuery.data.items.map((d) => (
                <div key={d.id} className="ec-card-soft p-3.5 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono-code text-xs font-bold">{d.id.slice(0, 8)}…</span>
                    <StatusBadge status={d.status} />
                  </div>
                  <div className="text-xs text-[var(--color-muted)] flex flex-wrap justify-between gap-2">
                    <span>尝试次数：<strong className="text-[var(--color-base-content)] tabular-nums">{d.attempt_count} / {d.max_attempts}</strong></span>
                    <span>下次尝试：{formatTime(d.next_attempt_at)}</span>
                  </div>
                  {d.last_error && (
                    <div className="ec-alert ec-alert-error-soft !py-2 !px-2.5 text-xs">{d.last_error}</div>
                  )}
                  <div className="flex justify-end">
                    <button
                      type="button"
                      className={`ec-btn ec-btn-sm ${d.status === "dead_letter" ? "ec-btn-primary" : ""}`}
                      disabled={d.status === "leased"}
                      onClick={() => void handleReplay(d.id)}
                    >
                      <RotateCw className="w-3.5 h-3.5" aria-hidden="true" />
                      Replay
                    </button>
                  </div>
                </div>
              ))
            ) : (
              <div className="text-xs text-[var(--color-muted)] py-6 text-center">此事件暂未命中任何订阅</div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
