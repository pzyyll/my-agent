import {
  createConsumer,
  deleteConsumer,
  listConsumers,
  patchConsumer,
} from "@event-center/sdk/generated";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, Trash2 } from "lucide-react";
import { useState } from "react";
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

export function ConsumersPage() {
  const qc = useQueryClient();
  const toast = useToast();
  const query = useQuery({
    queryKey: ["consumers"],
    queryFn: async () => unwrap(await listConsumers({ query: { limit: 100 } })),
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
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-xs text-[var(--color-muted)]">每个 Consumer 拥有独立的订阅关系与投递队列；消费请求通过 consumer_id 选择目标，API Key 在 API Keys 中统一按 Scopes 授权。</p>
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
