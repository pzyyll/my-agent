import {
  getEvent,
  getEventRaw,
  getSource,
  listDeliveries,
  listSubscriptions,
  previewSubscription,
  replayDelivery,
  replayEvent,
  type Delivery,
  type Subscription,
} from "@event-center/sdk/generated";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useParams } from "@tanstack/react-router";
import { ArrowLeft } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  EventHistoryFacts,
  EventPayloadPanel,
  RawEventDownloadPanel,
} from "../../components/events/event-history.tsx";
import {
  EventDeliveriesPanel,
  EventReplayPanel,
  ReplayConfirmCard,
} from "../../components/events/event-replay.tsx";
import { ProblemAlert, useToast } from "../../components/ui/primitives.tsx";
import { unwrap } from "../../lib/api.ts";
import { assertSubscriptionRulesSupported } from "../../lib/subscription-rules.ts";
import { formatTime } from "../../lib/format.ts";
import type { SubscriptionPreview } from "../../lib/github-event-selection.ts";
import {
  buildReplayPreviewRequest,
  eligibleReplaySubscriptions,
  evaluateReplayMatch,
  initialTargetedReplayState,
  isGitHubWebhookSource,
  listAllSourceSubscriptions,
  pendingReplayConfirmForEvent,
  submitTargetedReplay,
  type PendingReplayConfirm,
  type TargetedReplayState,
} from "../../lib/github-history.ts";

export function EventDetailPage() {
  const { eventId } = useParams({ strict: false }) as { eventId: string };
  const qc = useQueryClient();
  const toast = useToast();
  const [error, setError] = useState<unknown>(null);
  const [legacySuccess, setLegacySuccess] = useState<{ eventId: string; deliveryId: string } | null>(null);

  const eventQuery = useQuery({
    queryKey: ["events", eventId],
    queryFn: async () => unwrap(await getEvent({ path: { id: eventId } })),
  });
  const deliveriesQuery = useQuery({
    queryKey: ["deliveries", "by-event", eventId],
    queryFn: async () => unwrap(await listDeliveries({ query: { event_id: eventId, limit: 100 } })),
  });
  const ev = eventQuery.data;
  const sourceId = ev?.source_id ?? "";
  const sourceQuery = useQuery({
    queryKey: ["sources", "detail", sourceId],
    queryFn: async () => unwrap(await getSource({ path: { id: sourceId } })),
    enabled: sourceId !== "",
  });
  const subsQuery = useQuery({
    queryKey: ["subscriptions", "by-source", sourceId, "for-replay"],
    queryFn: async () =>
      listAllSourceSubscriptions(sourceId, async (query) =>
        unwrap(await listSubscriptions({ query })),
      ),
    enabled: sourceId !== "",
  });

  const [selectedSubId, setSelectedSubId] = useState("");
  const [previewResult, setPreviewResult] = useState<SubscriptionPreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<unknown>(null);
  const previewSeq = useRef(0);

  const [replayState, setReplayState] = useState<TargetedReplayState>(() => initialTargetedReplayState());
  const replayStateRef = useRef<TargetedReplayState>(replayState);
  const updateReplayState = (next: TargetedReplayState) => {
    replayStateRef.current = next;
    setReplayState(next);
  };

  const [pendingConfirm, setPendingConfirm] = useState<PendingReplayConfirm | null>(null);
  const [legacySubmitting, setLegacySubmitting] = useState(false);
  const legacyBusyRef = useRef(false);

  useEffect(() => {
    previewSeq.current += 1;
    setSelectedSubId("");
    setPreviewLoading(false);
    setPreviewResult(null);
    setPreviewError(null);
    const reset = initialTargetedReplayState();
    replayStateRef.current = reset;
    setReplayState(reset);
    setPendingConfirm(null);
    setLegacySuccess(null);
    setError(null);
  }, [eventId]);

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
  const source = sourceQuery.data?.source ?? null;
  const isGitHubWebhook = isGitHubWebhookSource(source);
  const activeSubs = eligibleReplaySubscriptions(ev.source_id, subsQuery.data ?? []);
  const selectedSub = activeSubs.find((sub) => sub.id === selectedSubId) ?? null;
  const currentMatch = evaluateReplayMatch(previewResult, ev.id);
  const activeConfirm = pendingReplayConfirmForEvent(pendingConfirm, ev.id);
  const legacySuccessId =
    legacySuccess && legacySuccess.eventId === ev.id ? legacySuccess.deliveryId : null;

  const invalidateEventDeliveryQueries = async () => {
    await Promise.all([
      qc.invalidateQueries({ queryKey: ["deliveries", "by-event", eventId] }),
      qc.invalidateQueries({ queryKey: ["deliveries"] }),
      qc.invalidateQueries({ queryKey: ["overview"] }),
    ]);
  };

  const runPreviewFor = async (sub: Subscription) => {
    const seq = ++previewSeq.current;
    setPreviewLoading(true);
    setPreviewError(null);
    setPreviewResult(null);
    try {
      const body = buildReplayPreviewRequest({
        sourceId: ev.source_id,
        eventId: ev.id,
        subscription: sub,
      });
      await assertSubscriptionRulesSupported(body.filter);
      const result = unwrap<SubscriptionPreview>(await previewSubscription({ body }));
      if (seq === previewSeq.current) setPreviewResult(result);
    } catch (err) {
      if (seq === previewSeq.current) setPreviewError(err);
    } finally {
      if (seq === previewSeq.current) setPreviewLoading(false);
    }
  };

  const handleSelectSubscription = (subId: string) => {
    if (legacySubmitting || replayStateRef.current.status === "submitting") return;
    setSelectedSubId(subId);
    setPendingConfirm(null);
    previewSeq.current += 1;
    setPreviewLoading(false);
    setPreviewResult(null);
    setPreviewError(null);
    updateReplayState(initialTargetedReplayState());
    if (!subId) return;
    const sub = activeSubs.find((item) => item.id === subId);
    if (sub) void runPreviewFor(sub);
  };

  const handleRequestTargetedReplay = () => {
    if (!selectedSub || legacySubmitting || activeConfirm !== null) return;
    if (replayStateRef.current.status === "submitting") return;
    if (previewLoading || !currentMatch.matched) return;
    setPendingConfirm({ kind: "targeted", eventId: ev.id, subscriptionId: selectedSub.id });
  };

  const handleCancelConfirm = () => {
    if (legacyBusyRef.current || replayStateRef.current.status === "submitting") return;
    setPendingConfirm(null);
  };

  const handleConfirmTargetedReplay = async () => {
    const confirm = pendingReplayConfirmForEvent(pendingConfirm, ev.id);
    if (confirm?.kind !== "targeted" || !selectedSub) return;
    if (confirm.subscriptionId !== selectedSub.id) return;
    if (replayStateRef.current.status === "submitting") return;
    if (previewLoading || !currentMatch.matched) {
      setPendingConfirm(null);
      return;
    }
    setError(null);
    setPendingConfirm(null);
    const next = await submitTargetedReplay({
      eventId: ev.id,
      subscriptionId: selectedSub.id,
      state: replayStateRef.current,
      call: async ({ eventId: targetEventId, subscriptionId, idempotencyKey }) =>
        unwrap<Delivery>(
          await replayEvent({
            path: { id: targetEventId },
            body: { subscription_id: subscriptionId },
            headers: { "Idempotency-Key": idempotencyKey },
          }),
        ),
      onState: updateReplayState,
    });
    if (next.status === "success" && next.delivery) {
      await invalidateEventDeliveryQueries();
      toast.push(`已回放事件，投递 ID ${next.delivery.id}`, "success");
    }
  };

  const handleRequestLegacyReplay = (deliveryId: string) => {
    if (legacyBusyRef.current || activeConfirm !== null) return;
    if (replayStateRef.current.status === "submitting") return;
    setPendingConfirm({ kind: "legacy", eventId: ev.id, deliveryId });
  };

  const handleConfirmLegacyReplay = async () => {
    const confirm = pendingReplayConfirmForEvent(pendingConfirm, ev.id);
    if (confirm?.kind !== "legacy" || legacyBusyRef.current) return;
    const deliveryId = confirm.deliveryId;
    setPendingConfirm(null);
    setError(null);
    setLegacySuccess(null);
    legacyBusyRef.current = true;
    setLegacySubmitting(true);
    try {
      unwrap(await replayDelivery({ path: { id: deliveryId } }));
      await invalidateEventDeliveryQueries();
      setLegacySuccess({ eventId: ev.id, deliveryId });
      toast.push(`已重放投递 ${deliveryId}`, "success");
    } catch (err) {
      setError(err);
    } finally {
      legacyBusyRef.current = false;
      setLegacySubmitting(false);
    }
  };

  const fetchRaw = async (id: string) => unwrap(await getEventRaw({ path: { id } }));

  const legacyConfirmDeliveryId = activeConfirm?.kind === "legacy" ? activeConfirm.deliveryId : null;
  const deliveriesLocked = activeConfirm !== null || legacySubmitting || replayState.status === "submitting";
  const targetedConfirmOpen =
    activeConfirm?.kind === "targeted" && activeConfirm.subscriptionId === selectedSubId;

  return (
    <div className="space-y-4">
      <ProblemAlert error={error} onDismiss={() => setError(null)} />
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

      <EventHistoryFacts
        event={ev}
        source={source}
        deliveryCount={deliveriesQuery.data ? deliveriesQuery.data.items.length : null}
      />
      <ProblemAlert error={sourceQuery.error} />

      <div className="grid grid-cols-1 xl:grid-cols-12 gap-4">
        <div className="xl:col-span-7 space-y-4">
          <EventPayloadPanel cloudJson={cloudJson} payloadJson={payloadJson} />
          <RawEventDownloadPanel source={source} eventId={ev.id} fetchRaw={fetchRaw} />
        </div>

        <div className="xl:col-span-5 space-y-4">
          <EventDeliveriesPanel
            deliveries={deliveriesQuery.data?.items ?? []}
            loading={deliveriesQuery.isLoading}
            locked={deliveriesLocked}
            pendingReplayDeliveryId={legacyConfirmDeliveryId}
            onRequestLegacyReplay={handleRequestLegacyReplay}
          />
          {legacySuccessId && (
            <div role="status" className="ec-card-soft p-3 text-xs leading-relaxed">
              已重放投递 ID：<span className="font-mono-code break-all">{legacySuccessId}</span>
              （旧投递回放接口；仅表示投递记录已重新入队，不代表下游处理或卡片创建）。
            </div>
          )}
          {legacyConfirmDeliveryId && (
            <ReplayConfirmCard
              title="确认回放已有投递"
              eventLabel={`事件 ${ev.id}（${ev.type}）`}
              subscriptionLabel={`投递 ${legacyConfirmDeliveryId}`}
              warning="旧投递回放接口会重新入队该投递，消费方可能再次处理并产生重复效果（例如重复创建卡片或重复通知）。仅影响该投递所属订阅，不代表下游执行成功。"
              submitting={legacySubmitting}
              onCancel={handleCancelConfirm}
              onConfirm={() => void handleConfirmLegacyReplay()}
            />
          )}
        </div>
      </div>

      {source !== null && isGitHubWebhook && (
        <EventReplayPanel
          source={source}
          event={ev}
          subscriptions={activeSubs}
          selectedSubscriptionId={selectedSubId}
          onSelectSubscription={handleSelectSubscription}
          preview={previewResult}
          previewLoading={previewLoading}
          previewError={previewError}
          onDismissPreviewError={() => setPreviewError(null)}
          replayState={replayState}
          confirmOpen={targetedConfirmOpen}
          locked={legacySubmitting || (activeConfirm !== null && activeConfirm.kind !== "targeted")}
          onRequestReplay={handleRequestTargetedReplay}
          onCancelConfirm={handleCancelConfirm}
          onConfirmReplay={() => void handleConfirmTargetedReplay()}
        />
      )}
    </div>
  );
}
