import { Tabs } from "@base-ui/react";
import { ShieldAlert } from "lucide-react";
import { useState, type ReactNode } from "react";
import {
  describeDuplicateCount,
  downloadRawEvent,
  eventActionLabel,
  eventCategoryLabel,
  isGitHubWebhookSource,
  parseEventTypeParts,
  type ReplaySourceLike,
} from "../../lib/github-history.ts";
import { formatTime } from "../../lib/format.ts";
import { CopyButton } from "../ui/primitives.tsx";

export type HistoryEventLike = {
  id: string;
  type: string;
  external_id: string;
  subject?: string | null;
  received_at: string;
  duplicate_count?: number | null;
};

export function SourceEventsHistory({
  items,
  loading,
  renderEventLink,
}: {
  items: readonly HistoryEventLike[];
  loading?: boolean;
  renderEventLink?: (event: HistoryEventLike, content: ReactNode, className: string) => ReactNode;
}) {
  return (
    <div className="space-y-2.5">
      <div className="space-y-1">
        <h3 className="text-xs font-bold">实际收到的事件（真实入库记录，非模拟匹配）</h3>
        <p className="text-xs leading-relaxed text-[var(--color-muted)]">
          仅展示 Event Center 实际收到并入库的事件类别与动作。上游 Hook 注册类别：未知（Event Center 不读取 GitHub Hook 实际订阅的类别，未收到的类别不会出现在历史中）。
        </p>
      </div>
      {items.length === 0 ? (
        <div className="text-xs text-[var(--color-muted)] py-6 text-center">
          {loading ? "加载中…" : "暂无事件记录"}
        </div>
      ) : (
        <ul className="space-y-2">
          {items.map((ev) => {
            const parts = parseEventTypeParts(ev.type);
            const content = (
              <div className="flex flex-wrap items-center justify-between gap-2 w-full min-w-0">
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="ec-badge ec-badge-soft font-mono-code">{ev.type}</span>
                    <span className="text-xs text-[var(--color-muted)]">
                      类别：{eventCategoryLabel(parts)} · 动作：{eventActionLabel(parts)}
                    </span>
                  </div>
                  <div className="text-xs text-[var(--color-muted)] flex flex-wrap items-center gap-x-3 gap-y-1">
                    <span>重复次数：{describeDuplicateCount(ev.duplicate_count)}</span>
                    <span>真实投递与下游状态见事件详情</span>
                    <span className="font-mono-code truncate">{ev.subject || ev.external_id}</span>
                  </div>
                </div>
                <span className="text-xs font-mono-code text-[var(--color-muted)] whitespace-nowrap">
                  {formatTime(ev.received_at)}
                </span>
              </div>
            );
            const linkClass =
              "ec-card-soft p-3 no-underline text-inherit hover:border-[var(--color-border-strong)] flex";
            return (
              <li key={ev.id} className="text-inherit">
                {renderEventLink ? (
                  renderEventLink(ev, content, linkClass)
                ) : (
                  <a href={`/events/${ev.id}`} className={linkClass}>
                    {content}
                  </a>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

export function EventHistoryFacts({
  event,
  source,
  deliveryCount,
}: {
  event: { id: string; type: string; duplicate_count?: number | null };
  source?: { kind?: string; provider?: string } | null;
  deliveryCount: number | null;
}) {
  const parts = parseEventTypeParts(event.type);
  const sourceLabel = source ? `${source.kind ?? "未知"} · ${source.provider ?? "未知"}` : "正在加载…";
  return (
    <section aria-label="事件历史摘要" className="ec-card p-4 space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-bold">实际收到与真实投递</h3>
        <span className="ec-badge ec-badge-soft font-mono-code">{sourceLabel}</span>
      </div>
      <dl className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
        <div className="ec-card-soft p-3">
          <dt className="text-[var(--color-muted)] mb-1">实际收到的类别与动作（入库事件类型）</dt>
          <dd className="font-mono-code font-bold break-all">
            实际收到类别：{eventCategoryLabel(parts)} · 实际收到动作：{eventActionLabel(parts)}
          </dd>
          <dd className="mt-1 text-[var(--color-muted)] font-mono-code break-all">{event.type}</dd>
        </div>
        <div className="ec-card-soft p-3">
          <dt className="text-[var(--color-muted)] mb-1">重复次数（去重到达）</dt>
          <dd className="font-bold break-words">重复次数：{describeDuplicateCount(event.duplicate_count)}</dd>
          <dd className="mt-1 text-[var(--color-muted)] leading-relaxed">
            重复到达的请求不会刷新接收时间或原始请求体保留期限。
          </dd>
        </div>
        <div className="ec-card-soft p-3">
          <dt className="text-[var(--color-muted)] mb-1">上游 Hook 注册类别</dt>
          <dd className="font-bold">上游 Hook 注册类别：未知</dd>
          <dd className="mt-1 text-[var(--color-muted)] leading-relaxed">
            Event Center 不读取或修改 GitHub Hook 的注册配置；这里仅展示实际收到的事件类型。
          </dd>
        </div>
        <div className="ec-card-soft p-3">
          <dt className="text-[var(--color-muted)] mb-1">真实投递记录（实际分发）</dt>
          <dd className="font-bold">
            真实投递记录：{deliveryCount === null ? "—" : `${deliveryCount} 条`}
          </dd>
          <dd className="mt-1 text-[var(--color-muted)] leading-relaxed">
            真实投递记录来自实际分发，不代表模拟匹配结果，也不代表下游执行成功或卡片创建。
          </dd>
        </div>
      </dl>
    </section>
  );
}

export function EventPayloadPanel({
  cloudJson,
  payloadJson,
}: {
  cloudJson: string;
  payloadJson: string;
}) {
  return (
    <div className="ec-card p-5 space-y-3">
      <div className="ec-alert ec-alert-info-solid !py-2 !px-3 text-xs">
        <ShieldAlert className="w-4 h-4 shrink-0" aria-hidden="true" />
        <span>
          外部事件属于不可信数据，仅用于观测排查与投递确认。CloudEvent 与标准化摘要均为 Event Center 归一化后的数据，不是 GitHub 原始请求体；原始请求体仅在点击下载后返回。
        </span>
      </div>
      <Tabs.Root defaultValue="cloudevent">
        <div className="flex items-center justify-between gap-2 border-b border-[var(--color-border)] pb-1">
          <Tabs.List className="ec-tablist border-b-0">
            <Tabs.Tab value="cloudevent" className="ec-tab">CloudEvent 1.0</Tabs.Tab>
            <Tabs.Tab value="payload" className="ec-tab">标准化摘要（非原始请求体）</Tabs.Tab>
          </Tabs.List>
        </div>
        <Tabs.Panel value="cloudevent" className="pt-3 space-y-2">
          <div className="flex justify-end"><CopyButton value={cloudJson} label="复制 JSON" /></div>
          <pre className="ec-code-block p-4 overflow-x-auto text-xs font-mono-code leading-relaxed m-0">{cloudJson}</pre>
        </Tabs.Panel>
        <Tabs.Panel value="payload" className="pt-3 space-y-2">
          <div className="text-xs leading-relaxed text-[var(--color-muted)]">
            标准化摘要（Payload）：Event Center 归一化后的载荷摘要，非 GitHub 原始请求体；原始请求体仅在点击“下载原始请求体”后返回。
          </div>
          <div className="flex justify-end"><CopyButton value={payloadJson} label="复制 JSON" /></div>
          <pre className="ec-code-block p-4 overflow-x-auto text-xs font-mono-code leading-relaxed m-0">{payloadJson}</pre>
        </Tabs.Panel>
      </Tabs.Root>
    </div>
  );
}

export function RawEventDownloadPanel({
  source,
  eventId,
  fetchRaw,
}: {
  source: ReplaySourceLike;
  eventId: string;
  fetchRaw?: (eventId: string) => Promise<Blob | string>;
}) {
  const [phase, setPhase] = useState<"idle" | "loading" | "success" | "error">("idle");
  const [message, setMessage] = useState("");
  if (!isGitHubWebhookSource(source)) return null;

  const handleDownload = async () => {
    if (!fetchRaw || phase === "loading") return;
    setPhase("loading");
    setMessage("");
    const result = await downloadRawEvent({ eventId, fetchRaw });
    if (result.ok) {
      setPhase("success");
      setMessage(`已下载 ${result.filename}`);
    } else {
      setPhase("error");
      setMessage(result.error);
    }
  };

  return (
    <section aria-label="原始请求体下载" className="ec-card p-4 space-y-2.5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h3 className="text-sm font-bold">原始请求体（Raw）</h3>
          <p className="text-xs leading-relaxed text-[var(--color-muted)]">
            原始请求体仅在点击后下载，不会自动获取；需要管理员权限，读取会被审计（不记录内容）。原始请求体按接收时间保留 30 天，过期或旧事件返回 404，此时事件摘要仍可查看。
          </p>
        </div>
        <button
          type="button"
          className="ec-btn ec-btn-sm shrink-0"
          disabled={!fetchRaw || phase === "loading"}
          onClick={() => void handleDownload()}
        >
          {phase === "loading" ? "正在下载…" : "下载原始请求体"}
        </button>
      </div>
      {phase === "error" && (
        <div className="ec-alert ec-alert-error-soft" role="alert">
          <span className="text-xs leading-relaxed break-words">{message}</span>
        </div>
      )}
      {phase === "success" && (
        <div className="text-xs text-[var(--color-muted)]" role="status">
          {message}
        </div>
      )}
    </section>
  );
}
