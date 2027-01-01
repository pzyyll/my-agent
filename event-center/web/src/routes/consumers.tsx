import {
  createConsumer,
  createConsumerConnection,
  deleteConsumer,
  listConsumerConnections,
  listConsumers,
  patchConsumer,
  revokeConsumerConnection,
  type Consumer,
  type ConsumerConnection,
  type ConsumerConnectionStatus,
  type ConsumerConnectionCreated,
} from "@event-center/sdk/generated";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Copy, Plug, Plus, Trash2, Unplug } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  ConfirmDialog,
  CopyButton,
  Modal,
  ProblemAlert,
  StatusBadge,
  ToggleSwitch,
  useToast,
} from "../components/ui/primitives.tsx";
import { unwrap } from "../lib/api.ts";
import { formatTime } from "../lib/format.ts";

export function consumerDeleteMessage(name: string): string {
  return `确认删除 Consumer “${name}” 吗？其关联的订阅和投递记录将一并删除（API Key 不受影响），且不可恢复。`;
}

export function consumerConnectionsQueryKey(consumerId: string) {
  return ["consumer-connections", consumerId] as const;
}

export function connectionStatusLabel(status: ConsumerConnectionStatus): string {
  switch (status) {
    case "pending":
      return "待兑换";
    case "active":
      return "已配对";
    case "expired":
      return "已过期";
    case "revoked":
      return "已撤销";
  }
}

export function revokeConnectionMessage(status: ConsumerConnectionStatus): string {
  if (status === "pending") {
    return "确认撤销这个待兑换连接吗？一次性链接将立即失效，订阅和投递记录不会删除。";
  }
  if (status === "active") {
    return "确认撤销这个已配对连接吗？对应会话将立即失去接收权限，已接收消息不受影响；订阅和投递记录不会删除。";
  }
  return "确认撤销这个连接吗？撤销后连接立即失效，订阅和投递记录不会删除。";
}

// The one-time link is kept only in component memory for the reveal modal.
export function ConnectionLinkModal({
  link,
  onClose,
}: {
  link: ConsumerConnectionCreated | null;
  onClose: () => void;
}) {
  const toast = useToast();
  const [copying, setCopying] = useState(false);
  const currentLink = useRef(link);
  currentLink.current = link;

  useEffect(() => {
    if (!link) setCopying(false);
  }, [link]);

  const handleCopy = async () => {
    if (!link || copying) return;
    if (!navigator.clipboard || typeof navigator.clipboard.writeText !== "function") {
      toast.push("复制失败，请手动选中复制", "warning");
      return;
    }
    const target = link;
    setCopying(true);
    try {
      await navigator.clipboard.writeText(target.connection_url);
      // A link can be copied only once: close the reveal to drop it from state and the DOM.
      if (currentLink.current === target) onClose();
      toast.push("链接已复制，并已从页面清除", "success");
    } catch {
      toast.push("复制失败，请手动选中复制", "warning");
    } finally {
      setCopying(false);
    }
  };

  return (
    <Modal
      open={link !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title="配对链接"
      description="链接只显示一次；复制或关闭后立即从页面清除，服务端不会再次返回。"
    >
      {link && (
        <div className="space-y-4">
          <div className="ec-alert ec-alert-warning-dashed">
            <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
            <span className="text-xs leading-relaxed">
              10 分钟内有效，仅可兑换一次。请直接交给对应 Pi 会话完成配对，不要写入日志、公开对话或持久存储。
            </span>
          </div>
          <div className="text-xs text-[var(--color-muted)]">
            兑换截止：{formatTime(link.expires_at)} · 连接 ID：
            <span className="font-mono-code">{link.id}</span>
          </div>
          <div>
            <div className="text-xs font-semibold text-[var(--color-muted)] mb-1.5">链接</div>
            <div className="ec-code-block p-3.5">
              <pre
                data-connection-link="true"
                className="font-mono-code text-xs break-all whitespace-pre-wrap select-all m-0"
              >
                {link.connection_url}
              </pre>
            </div>
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" className="ec-btn" onClick={onClose}>
              关闭
            </button>
            <button
              type="button"
              className="ec-btn ec-btn-primary"
              onClick={() => void handleCopy()}
              disabled={copying}
            >
              <Copy className="w-3.5 h-3.5" aria-hidden="true" />
              {copying ? "复制中…" : "复制链接"}
            </button>
          </div>
        </div>
      )}
    </Modal>
  );
}

export function ConsumerConnections({ consumer }: { consumer: Consumer }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <div className="pt-3 border-t border-[var(--color-border)] space-y-2.5" data-consumer-connections="true">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="text-xs font-bold">订阅连接</div>
          <div className="text-[11px] text-[var(--color-muted)]">
            Pi 会话用一次性链接绑定此 Consumer，绑定后新增的订阅自动生效。
          </div>
        </div>
        <button
          type="button"
          className="ec-btn ec-btn-sm shrink-0"
          aria-expanded={expanded}
          aria-label={`管理 ${consumer.name} 的订阅连接`}
          onClick={() => setExpanded((prev) => !prev)}
        >
          {expanded ? "收起连接" : "管理连接"}
        </button>
      </div>
      {expanded && <ConsumerConnectionsPanel consumer={consumer} />}
    </div>
  );
}

export function ConsumerConnectionsPanel({ consumer }: { consumer: Consumer }) {
  const qc = useQueryClient();
  const toast = useToast();
  const queryKey = consumerConnectionsQueryKey(consumer.id);
  const query = useQuery({
    queryKey,
    queryFn: async () => unwrap(await listConsumerConnections({ path: { id: consumer.id } })),
  });

  const [issuing, setIssuing] = useState(false);
  const [issueError, setIssueError] = useState<unknown>(null);
  const [actionError, setActionError] = useState<unknown>(null);
  const [issued, setIssued] = useState<ConsumerConnectionCreated | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<ConsumerConnection | null>(null);
  const [revoking, setRevoking] = useState(false);
  const hasIssued = issued !== null;

  // A window close or reload discards the reveal; clear it eagerly as well.
  useEffect(() => {
    if (!hasIssued) return;
    const clearIssued = () => setIssued(null);
    window.addEventListener("pagehide", clearIssued);
    window.addEventListener("beforeunload", clearIssued);
    return () => {
      window.removeEventListener("pagehide", clearIssued);
      window.removeEventListener("beforeunload", clearIssued);
    };
  }, [hasIssued]);

  const handleIssue = async () => {
    setIssueError(null);
    setIssuing(true);
    try {
      const created = unwrap(await createConsumerConnection({ path: { id: consumer.id } }));
      // Keep the one-time URL in local reveal state only; the query cache stores list metadata.
      setIssued(created);
      await qc.invalidateQueries({ queryKey });
    } catch (err) {
      setIssueError(err);
    } finally {
      setIssuing(false);
    }
  };

  const handleRevoke = async (target: ConsumerConnection) => {
    if (revoking) return;
    setActionError(null);
    setRevoking(true);
    try {
      unwrap(
        await revokeConsumerConnection({
          path: { id: consumer.id, connection_id: target.id },
        }),
      );
      toast.push("连接已撤销", "warning");
      await qc.invalidateQueries({ queryKey });
    } catch (err) {
      setActionError(err);
    } finally {
      setRevoking(false);
    }
  };

  const connections = query.data?.items ?? [];

  return (
    <div className="space-y-2.5" data-connection-panel="true">
      <div className="flex items-start justify-between gap-2">
        <p className="text-[11px] text-[var(--color-muted)] leading-relaxed">
          一个 Consumer 只绑定一个会话；多个接收方会竞争领取同一队列，不能当作广播。
        </p>
        <button
          type="button"
          className="ec-btn ec-btn-sm ec-btn-primary shrink-0"
          aria-label={`为 ${consumer.name} 签发连接`}
          onClick={() => void handleIssue()}
          disabled={issuing}
        >
          <Plus className="w-3.5 h-3.5" aria-hidden="true" />
          {issuing ? "签发中…" : "签发连接"}
        </button>
      </div>
      <ProblemAlert error={issueError} onDismiss={() => setIssueError(null)} />
      <ProblemAlert error={actionError} onDismiss={() => setActionError(null)} />
      {query.isLoading ? (
        <div className="text-[11px] text-[var(--color-muted)]">连接加载中…</div>
      ) : query.isError ? (
        <ProblemAlert error={query.error} />
      ) : connections.length === 0 ? (
        <div className="text-[11px] text-[var(--color-muted)]">暂无连接，签发链接后在 Pi 会话中完成配对。</div>
      ) : (
        <ul className="space-y-2">
          {connections.map((conn) => {
            const revocable = conn.status === "pending" || conn.status === "active";
            return (
              <li key={conn.id} data-connection-id={conn.id} className="ec-card-soft p-2.5 text-xs space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <StatusBadge status={conn.status} />
                    <span className="text-[11px] text-[var(--color-muted)]">{connectionStatusLabel(conn.status)}</span>
                  </div>
                  {revocable && (
                    <button
                      type="button"
                      className="ec-btn ec-btn-sm ec-btn-error shrink-0"
                      aria-label={`撤销连接 ${conn.id}`}
                      onClick={() => setRevokeTarget(conn)}
                      disabled={revoking}
                    >
                      撤销
                    </button>
                  )}
                </div>
                <div className="font-mono-code text-[11px] break-all text-[var(--color-muted)]">{conn.id}</div>
                <div className="text-[11px] text-[var(--color-muted)]">
                  创建于 {formatTime(conn.created_at)} · 兑换截止 {formatTime(conn.expires_at)}
                </div>
                {conn.paired_at && (
                  <div className="text-[11px] text-[var(--color-muted)]">配对于 {formatTime(conn.paired_at)}</div>
                )}
                {conn.revoked_at && (
                  <div className="text-[11px] text-[var(--color-muted)]">撤销于 {formatTime(conn.revoked_at)}</div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <ConnectionLinkModal link={issued} onClose={() => setIssued(null)} />
      <ConfirmDialog
        open={revokeTarget !== null}
        onOpenChange={(open) => {
          if (!open) setRevokeTarget(null);
        }}
        title="撤销连接"
        message={revokeConnectionMessage(revokeTarget?.status ?? "pending")}
        confirmLabel="确认撤销"
        destructive
        onConfirm={() => {
          if (revokeTarget) void handleRevoke(revokeTarget);
        }}
      />
    </div>
  );
}

// Matches the server's refresh cadence, so a dropped client shows up without a manual reload.
const PRESENCE_REFETCH_MS = 15_000;

// Client presence is separate from both the enabled state and the pairing state.
export function ConsumerPresence({ consumer }: { consumer: Consumer }) {
  const { online, last_seen_at: lastSeenAt } = consumer;
  const Icon = online ? Plug : Unplug;
  const offlineClass = consumer.status === "active" ? "ec-badge-outline-warning" : "ec-badge-soft";
  return (
    <div className="flex flex-wrap items-center gap-2" data-consumer-presence={online ? "online" : "offline"}>
      <span className={`ec-badge ${online ? "ec-badge-outline-success" : offlineClass}`}>
        <Icon className="w-3 h-3" aria-hidden="true" />
        <span>{online ? "客户端已连接" : "无客户端连接"}</span>
      </span>
      <span className="text-[11px] text-[var(--color-muted)]">
        {lastSeenAt ? `最近在线 ${formatTime(lastSeenAt)}` : "暂无连接记录"}
      </span>
    </div>
  );
}

export function ConsumersPage() {
  const qc = useQueryClient();
  const toast = useToast();
  const query = useQuery({
    queryKey: ["consumers"],
    queryFn: async () => unwrap(await listConsumers({ query: { limit: 100 } })),
    refetchInterval: PRESENCE_REFETCH_MS,
  });

  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; name: string } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [createError, setCreateError] = useState<unknown>(null);

  const openCreate = () => {
    setError(null);
    setCreateError(null);
    setCreateOpen(true);
  };

  const handleCreateOpenChange = (open: boolean) => {
    setCreateOpen(open);
    if (!open) setCreateError(null);
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreateError(null);
    try {
      unwrap(await createConsumer({ body: { name: name.trim() } }));
      setCreateOpen(false);
      setCreateError(null);
      setName("");
      await qc.invalidateQueries({ queryKey: ["consumers"] });
      await qc.invalidateQueries({ queryKey: ["overview"] });
      toast.push("已创建 Consumer", "success");
    } catch (err) {
      setCreateError(err);
    }
  };

  const handleToggle = async (id: string, current: string) => {
    setError(null);
    try {
      unwrap(await patchConsumer({ path: { id }, body: { status: current === "active" ? "disabled" : "active" } }));
      await qc.invalidateQueries({ queryKey: ["consumers"] });
      await qc.invalidateQueries({ queryKey: ["overview"] });
    } catch (err) {
      setError(err);
    }
  };

  const handleDelete = async (id: string) => {
    setError(null);
    try {
      unwrap(await deleteConsumer({ path: { id } }));
      toast.push("Consumer 已删除", "warning");
      await qc.invalidateQueries({ queryKey: ["consumers"] });
      await qc.invalidateQueries({ queryKey: ["overview"] });
      await qc.invalidateQueries({ queryKey: ["subscriptions"] });
      await qc.invalidateQueries({ queryKey: ["deliveries"] });
    } catch (err) {
      setError(err);
    }
  };

  return (
    <div className="space-y-4">
      <ProblemAlert error={error} onDismiss={() => setError(null)} />
      <ProblemAlert error={query.error} />
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-xs text-[var(--color-muted)]">每个 Consumer 拥有独立的订阅关系与投递队列；Pi 会话通过一次性连接链接自动绑定对应 Consumer，且只能接收其自身订阅（不再用 consumer_id 选择目标）。API Key 在 API Keys 中按 Scopes 授权。</p>
        <button type="button" className="ec-btn ec-btn-primary" onClick={openCreate}>
          <Plus className="w-4 h-4" aria-hidden="true" />
          创建 Consumer
        </button>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
        {query.data?.items.length ? (
          query.data.items.map((c) => (
            <div key={c.id} className="ec-card p-5 flex flex-col gap-4">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <h2 className="text-base font-extrabold font-mono-code truncate">{c.name}</h2>
                  <div className="text-xs text-[var(--color-muted)] mt-0.5">创建于 {formatTime(c.created_at)}</div>
                </div>
                <StatusBadge status={c.status} />
              </div>
              <ConsumerPresence consumer={c} />
              <div className="flex items-start gap-2 min-w-0">
                <div className="min-w-0 flex-1">
                  <div className="text-[11px] font-bold text-[var(--color-muted)]">consumer_id</div>
                  <div className="font-mono-code text-xs break-all">{c.id}</div>
                </div>
                <CopyButton value={c.id} label="复制" />
              </div>
              <div className="flex items-center justify-between gap-2 pt-3 border-t border-[var(--color-border)] mt-auto">
                <div className="flex items-center gap-2 text-xs font-semibold">
                  <ToggleSwitch
                    checked={c.status === "active"}
                    ariaLabel={`切换 ${c.name} 状态`}
                    onCheckedChange={() => void handleToggle(c.id, c.status)}
                  />
                  <span>{c.status === "active" ? "启用" : "已禁用"}</span>
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    className="ec-btn ec-btn-sm ec-btn-error"
                    aria-label={`删除 ${c.name}`}
                    onClick={() => setDeleteTarget({ id: c.id, name: c.name })}
                  >
                    <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                    删除
                  </button>
                </div>
              </div>
              <ConsumerConnections consumer={c} />
            </div>
          ))
        ) : (
          <div className="ec-card p-6 text-xs text-[var(--color-muted)] md:col-span-2 xl:col-span-3 text-center">
            {query.isLoading ? "加载中…" : "暂无 Consumer"}
          </div>
        )}
      </div>

      <Modal open={createOpen} onOpenChange={handleCreateOpenChange} title="创建 Consumer">
        <form className="space-y-4" onSubmit={handleCreate}>
          <div>
            <label className="text-xs font-bold block mb-1" htmlFor="con-name">消费者名称</label>
            <input id="con-name" className="ec-input font-mono-code" required placeholder="pi-roam-home" value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <ProblemAlert error={createError} onDismiss={() => setCreateError(null)} />
          <div className="flex justify-end gap-2">
            <button type="button" className="ec-btn" onClick={() => handleCreateOpenChange(false)}>取消</button>
            <button type="submit" className="ec-btn ec-btn-primary">创建</button>
          </div>
        </form>
      </Modal>

      <ConfirmDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => { if (!open) setDeleteTarget(null); }}
        title="删除 Consumer"
        message={consumerDeleteMessage(deleteTarget?.name ?? "")}
        confirmLabel="确认删除"
        destructive
        onConfirm={() => {
          if (deleteTarget) void handleDelete(deleteTarget.id);
        }}
      />
    </div>
  );
}
