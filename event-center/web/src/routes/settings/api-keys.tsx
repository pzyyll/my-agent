import { createApiKey, deleteApiKey, listApiKeys, revokeApiKey } from "@event-center/sdk/generated";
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

const GLOBAL_CONSUME_SCOPE = "deliveries:consume";

const ALL_SCOPES = [
  "sources:read",
  "sources:write",
  "subscriptions:read",
  "subscriptions:write",
  "consumers:read",
  "consumers:write",
  "events:read",
  GLOBAL_CONSUME_SCOPE,
  "deliveries:replay",
  "keys:manage",
  "audit:read",
  "settings:read",
];

function ApiKeyScopes({ scopes }: { scopes: readonly string[] }) {
  return (
    <div className="flex flex-wrap gap-1 max-w-[420px]">
      {scopes.map((scope) => (
        <span key={scope} className="ec-badge ec-badge-soft font-mono-code">{scope}</span>
      ))}
    </div>
  );
}

export function ApiKeyCreateForm({
  name,
  onNameChange,
  scopes,
  onToggleScope,
  createError,
  onDismissError,
  onCancel,
  onSubmit,
}: {
  name: string;
  onNameChange: (value: string) => void;
  scopes: readonly string[];
  onToggleScope: (scope: string) => void;
  createError: unknown;
  onDismissError: () => void;
  onCancel: () => void;
  onSubmit: (event: React.FormEvent) => void;
}) {
  return (
    <form className="space-y-3.5" onSubmit={onSubmit}>
      <div>
        <label className="text-xs font-bold block mb-1" htmlFor="key-name">名称</label>
        <input
          id="key-name"
          className="ec-input"
          required
          placeholder="automation-agent-key"
          value={name}
          onChange={(e) => onNameChange(e.target.value)}
        />
      </div>
      <div>
        <div className="text-xs font-bold mb-1.5">授予 Scopes</div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs p-3 ec-card-soft">
          {ALL_SCOPES.map((scope) => (
            <label key={scope} className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                className="ec-check"
                checked={scopes.includes(scope)}
                onChange={() => onToggleScope(scope)}
              />
              <span className="font-mono-code">{scope}</span>
            </label>
          ))}
        </div>
      </div>
      <ProblemAlert error={createError} onDismiss={onDismissError} />
      <div className="flex justify-end gap-2 pt-2">
        <button type="button" className="ec-btn" onClick={onCancel}>取消</button>
        <button type="submit" className="ec-btn ec-btn-primary" disabled={scopes.length === 0}>签发 API Key</button>
      </div>
    </form>
  );
}

export function ApiKeysPage() {
  const qc = useQueryClient();
  const toast = useToast();
  const query = useQuery({
    queryKey: ["api-keys"],
    queryFn: async () => unwrap(await listApiKeys({ query: { limit: 100 } })),
  });

  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<string[]>(ALL_SCOPES.filter((s) => s !== GLOBAL_CONSUME_SCOPE));
  const [createdKey, setCreatedKey] = useState<string | null>(null);
  const [pendingKey, setPendingKey] = useState<{ id: string; action: "revoke" | "delete" } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [createError, setCreateError] = useState<unknown>(null);

  const toggleScope = (sc: string) => {
    setScopes((prev) => (prev.includes(sc) ? prev.filter((x) => x !== sc) : [...prev, sc]));
  };

  const openCreate = () => {
    setError(null);
    setCreateError(null);
    setScopes((prev) => prev.filter((scope) => scope !== GLOBAL_CONSUME_SCOPE));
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

  const handleDelete = async (id: string) => {
    setError(null);
    try {
      unwrap(await deleteApiKey({ path: { id } }));
      await qc.invalidateQueries({ queryKey: ["api-keys"] });
      toast.push("API Key 已删除", "warning");
    } catch (err) {
      setError(err);
    }
  };

  return (
    <div className="space-y-4">
      <ProblemAlert error={error} onDismiss={() => setError(null)} />
      <div className="flex justify-end">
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
                    <td data-label="Scopes">
                      <ApiKeyScopes scopes={k.scopes} />
                    </td>
                    <td data-label="最近使用" className="text-xs font-mono-code text-[var(--color-muted)]">{formatTime(k.last_used_at)}</td>
                    <td data-label="状态"><StatusBadge status={k.revoked ? "revoked" : "active"} /></td>
                    <td data-label="操作" className="text-right">
                      {k.revoked ? (
                        <button
                          type="button"
                          className="ec-btn ec-btn-sm ec-btn-error"
                          aria-label={`删除 ${k.name}`}
                          onClick={() => setPendingKey({ id: k.id, action: "delete" })}
                        >
                          删除
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="ec-btn ec-btn-sm ec-btn-error"
                          aria-label={`撤销 ${k.name}`}
                          onClick={() => setPendingKey({ id: k.id, action: "revoke" })}
                        >
                          撤销
                        </button>
                      )}
                    </td>
                  </tr>
                ))
              ) : (
                <tr>
                  <td colSpan={5} className="text-center py-8 text-xs text-[var(--color-muted)]">
                    {query.isLoading ? "加载中…" : "暂无 API Key"}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      <Modal open={createOpen} onOpenChange={handleCreateOpenChange} title="创建 API Key" wide>
        <ApiKeyCreateForm
          name={name}
          onNameChange={setName}
          scopes={scopes}
          onToggleScope={toggleScope}
          createError={createError}
          onDismissError={() => setCreateError(null)}
          onCancel={() => handleCreateOpenChange(false)}
          onSubmit={handleCreate}
        />
      </Modal>

      <ConfirmDialog
        open={pendingKey !== null}
        onOpenChange={(open) => { if (!open) setPendingKey(null); }}
        title={pendingKey?.action === "delete" ? "删除 API Key" : "撤销 API Key"}
        message={pendingKey?.action === "delete"
          ? "删除后该 API Key 记录将从列表中移除，且不可恢复。确认继续吗？"
          : "撤销后该 API Key 将立即失效。撤销后可以再将其完整删除。确认继续吗？"}
        confirmLabel={pendingKey?.action === "delete" ? "确认删除" : "确认撤销"}
        destructive
        onConfirm={() => {
          if (!pendingKey) return;
          if (pendingKey.action === "delete") void handleDelete(pendingKey.id);
          else void handleRevoke(pendingKey.id);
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
