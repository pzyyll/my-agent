import {
  createConsumer,
  createConsumerKey,
  deleteConsumer,
  listConsumers,
  patchConsumer,
} from "@event-center/sdk/generated";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { KeyRound, Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import {
  ConfirmDialog,
  Modal,
  ProblemAlert,
  SecretRevealModal,
  StatusBadge,
  ToggleSwitch,
  useToast,
} from "../components/ui/primitives.tsx";
import { unwrap } from "../lib/api.ts";
import { formatTime } from "../lib/format.ts";

export function ConsumersPage() {
  const qc = useQueryClient();
  const toast = useToast();
  const query = useQuery({
    queryKey: ["consumers"],
    queryFn: async () => unwrap(await listConsumers({ query: { limit: 100 } })),
  });

  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState("");
  const [keyFor, setKeyFor] = useState<{ id: string; name: string } | null>(null);
  const [keyName, setKeyName] = useState("");
  const [issuedKey, setIssuedKey] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; name: string } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [createError, setCreateError] = useState<unknown>(null);
  const [keyError, setKeyError] = useState<unknown>(null);

  const openCreate = () => {
    setError(null);
    setCreateError(null);
    setCreateOpen(true);
  };

  const handleCreateOpenChange = (open: boolean) => {
    setCreateOpen(open);
    if (!open) setCreateError(null);
  };

  const openIssueKey = (consumer: { id: string; name: string }) => {
    setError(null);
    setKeyError(null);
    setKeyFor(consumer);
    setKeyName(`${consumer.name}-key`);
  };

  const handleKeyOpenChange = (open: boolean) => {
    if (!open) {
      setKeyFor(null);
      setKeyError(null);
    }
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
      await qc.invalidateQueries({ queryKey: ["api-keys"] });
      await qc.invalidateQueries({ queryKey: ["deliveries"] });
    } catch (err) {
      setError(err);
    }
  };

  const handleIssueKey = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!keyFor) return;
    setKeyError(null);
    try {
      const res = unwrap(await createConsumerKey({ path: { id: keyFor.id }, body: { name: keyName.trim() || "consumer-key" } }));
      setKeyFor(null);
      setKeyError(null);
      setKeyName("");
      setIssuedKey(res.key);
      await qc.invalidateQueries({ queryKey: ["api-keys"] });
    } catch (err) {
      setKeyError(err);
    }
  };

  return (
    <div className="space-y-4">
      <ProblemAlert error={error} onDismiss={() => setError(null)} />
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-xs text-[var(--color-muted)]">每个 Consumer 拥有独立的订阅关系、长轮询租约与消费凭据。</p>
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
                    className="ec-btn ec-btn-sm"
                    onClick={() => openIssueKey({ id: c.id, name: c.name })}
                  >
                    <KeyRound className="w-3.5 h-3.5" aria-hidden="true" />
                    签发 Key
                  </button>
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

      <Modal
        open={keyFor !== null}
        onOpenChange={handleKeyOpenChange}
        title={`为 ${keyFor?.name ?? ""} 签发消费凭据`}
      >
        <form className="space-y-4" onSubmit={handleIssueKey}>
          <div>
            <label className="text-xs font-bold block mb-1" htmlFor="con-key-name">Key 名称</label>
            <input id="con-key-name" className="ec-input" required value={keyName} onChange={(e) => setKeyName(e.target.value)} />
          </div>
          <ProblemAlert error={keyError} onDismiss={() => setKeyError(null)} />
          <div className="flex justify-end gap-2">
            <button type="button" className="ec-btn" onClick={() => handleKeyOpenChange(false)}>取消</button>
            <button type="submit" className="ec-btn ec-btn-primary">签发</button>
          </div>
        </form>
      </Modal>

      <ConfirmDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => { if (!open) setDeleteTarget(null); }}
        title="删除 Consumer"
        message={`确认删除 Consumer “${deleteTarget?.name ?? ""}” 吗？其关联的订阅、投递记录和 API Key 将一并删除，且不可恢复。`}
        confirmLabel="确认删除"
        destructive
        onConfirm={() => {
          if (deleteTarget) void handleDelete(deleteTarget.id);
        }}
      />

      <SecretRevealModal
        secret={issuedKey}
        title="Consumer API Key 已签发"
        warning="该 Key 仅具备 deliveries:consume 权限，无法登录 Web Admin 后台；明文仅展示一次。"
        label="Bearer API Key"
        onClose={() => setIssuedKey(null)}
      />
    </div>
  );
}
