import { createApiKey, listApiKeys, revokeApiKey } from "@event-center/sdk/generated";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { useState } from "react";
import {
  ConfirmDialog,
  Modal,
  ProblemAlert,
  SecretRevealModal,
  StatusBadge,
  useToast,
} from "../../components/ui/primitives.tsx";
import { unwrap } from "../../lib/api.ts";
import { formatTime } from "../../lib/format.ts";

const ALL_SCOPES = [
  "sources:read",
  "sources:write",
  "subscriptions:read",
  "subscriptions:write",
  "consumers:read",
  "consumers:write",
  "events:read",
  "deliveries:consume",
  "deliveries:replay",
  "keys:manage",
  "audit:read",
  "settings:read",
];

export function ApiKeysPage() {
  const qc = useQueryClient();
  const toast = useToast();
  const query = useQuery({
    queryKey: ["api-keys"],
    queryFn: async () => unwrap(await listApiKeys({ query: { limit: 100 } })),
  });

  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<string[]>(ALL_SCOPES.filter((s) => s !== "deliveries:consume"));
  const [createdKey, setCreatedKey] = useState<string | null>(null);
  const [revokeId, setRevokeId] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [createError, setCreateError] = useState<unknown>(null);

  const toggleScope = (sc: string) => {
    setScopes((prev) => (prev.includes(sc) ? prev.filter((x) => x !== sc) : [...prev, sc]));
  };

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
      const res = unwrap(await createApiKey({ body: { name: name.trim(), scopes } }));
      setCreateOpen(false);
      setCreateError(null);
      setName("");
      setCreatedKey(res.key);
      await qc.invalidateQueries({ queryKey: ["api-keys"] });
    } catch (err) {
      setCreateError(err);
    }
  };

  const handleRevoke = async (id: string) => {
    setError(null);
    try {
      unwrap(await revokeApiKey({ path: { id } }));
      await qc.invalidateQueries({ queryKey: ["api-keys"] });
      toast.push("API Key 已撤销", "warning");
    } catch (err) {
      setError(err);
    }
  };

  return (
    <div className="space-y-4">
      <ProblemAlert error={error} onDismiss={() => setError(null)} />
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-xs text-[var(--color-muted)]">
          API Key 明文仅在创建时返回一次；列表接口永远不返回明文或 <code className="font-mono-code">key_hash</code>。
        </p>
        <button type="button" className="ec-btn ec-btn-primary" onClick={openCreate}>
          <Plus className="w-4 h-4" aria-hidden="true" />
          创建 API Key
        </button>
      </div>

      <div className="ec-card overflow-hidden">
        <div tabIndex={0} role="region" aria-label="API Keys 列表" className="ec-table-region">
          <table className="ec-table ec-stack">
            <thead>
              <tr>
                <th>名称 / 前缀</th>
                <th>类型</th>
                <th>Scopes</th>
                <th>最近使用</th>
                <th>状态</th>
                <th className="text-right">操作</th>
              </tr>
            </thead>
            <tbody>
              {query.data?.items.length ? (
                query.data.items.map((k) => (
                  <tr key={k.id}>
                    <td data-label="名称">
                      <div className="font-bold text-xs">{k.name}</div>
                      <div className="font-mono-code text-xs text-[var(--color-muted)]">{k.prefix}••••••••</div>
                    </td>
                    <td data-label="类型">
                      {k.consumer_id ? (
                        <span className="ec-badge ec-badge-outline-info"><span>Consumer</span></span>
                      ) : (
                        <span className="ec-badge ec-badge-neutral"><span>Admin / Agent</span></span>
                      )}
                    </td>
                    <td data-label="Scopes">
                      <div className="flex flex-wrap gap-1 max-w-[280px]">
                        {k.scopes.slice(0, 3).map((sc) => (
                          <span key={sc} className="ec-badge ec-badge-soft font-mono-code"><span>{sc}</span></span>
                        ))}
                        {k.scopes.length > 3 && <span className="ec-badge ec-badge-soft"><span>+{k.scopes.length - 3}</span></span>}
                      </div>
                    </td>
                    <td data-label="最近使用" className="text-xs font-mono-code text-[var(--color-muted)]">{formatTime(k.last_used_at)}</td>
                    <td data-label="状态"><StatusBadge status={k.revoked ? "revoked" : "active"} /></td>
                    <td data-label="操作" className="text-right">
                      <button
                        type="button"
                        className={`ec-btn ec-btn-sm ${k.revoked ? "" : "ec-btn-error"}`}
                        disabled={k.revoked}
                        onClick={() => setRevokeId(k.id)}
                      >
                        撤销
                      </button>
                    </td>
                  </tr>
                ))
              ) : (
                <tr>
                  <td colSpan={6} className="text-center py-8 text-xs text-[var(--color-muted)]">
                    {query.isLoading ? "加载中…" : "暂无 API Key"}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      <Modal open={createOpen} onOpenChange={handleCreateOpenChange} title="创建管理 / Agent API Key" wide>
        <form className="space-y-3.5" onSubmit={handleCreate}>
          <div>
            <label className="text-xs font-bold block mb-1" htmlFor="key-name">名称</label>
            <input id="key-name" className="ec-input" required placeholder="automation-agent-key" value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <div>
            <div className="text-xs font-bold mb-1.5">授予 Scopes</div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs p-3 ec-card-soft">
              {ALL_SCOPES.map((sc) => (
                <label key={sc} className="flex items-center gap-2 cursor-pointer">
                  <input type="checkbox" className="ec-check" checked={scopes.includes(sc)} onChange={() => toggleScope(sc)} />
                  <span className="font-mono-code">{sc}</span>
                </label>
              ))}
            </div>
          </div>
          <ProblemAlert error={createError} onDismiss={() => setCreateError(null)} />
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" className="ec-btn" onClick={() => handleCreateOpenChange(false)}>取消</button>
            <button type="submit" className="ec-btn ec-btn-primary" disabled={scopes.length === 0}>签发 API Key</button>
          </div>
        </form>
      </Modal>

      <ConfirmDialog
        open={revokeId !== null}
        onOpenChange={(open) => { if (!open) setRevokeId(null); }}
        title="撤销 API Key"
        message="撤销后该 API Key 将立即失效且不可恢复。确认继续吗？"
        confirmLabel="确认撤销"
        destructive
        onConfirm={() => {
          if (revokeId) void handleRevoke(revokeId);
        }}
      />

      <SecretRevealModal
        secret={createdKey}
        title="API Key 已创建"
        warning="该明文 Key 仅展示这一次，服务端仅保存 SHA-256 哈希。"
        label="Bearer API Key"
        onClose={() => setCreatedKey(null)}
      />
    </div>
  );
}
