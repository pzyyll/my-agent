import {
  createSource,
  listSources,
  patchSource,
  type SourceConfig,
} from "@event-center/sdk/generated";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { Plus, Radar, Webhook } from "lucide-react";
import { useState } from "react";
import {
  Modal,
  ProblemAlert,
  SecretRevealModal,
  StatusBadge,
  ToggleSwitch,
  useToast,
} from "../../components/ui/primitives.tsx";
import { unwrap } from "../../lib/api.ts";
import { formatTime } from "../../lib/format.ts";

export function SourcesPage() {
  const qc = useQueryClient();
  const toast = useToast();
  const navigate = useNavigate();
  const search = useSearch({ strict: false }) as { kind?: "webhook" | "watcher"; status?: "active" | "paused" | "archived" };

  const query = useQuery({
    queryKey: ["sources", search.kind ?? "", search.status ?? ""],
    queryFn: async () =>
      unwrap(
        await listSources({
          query: {
            limit: 50,
            ...(search.kind ? { kind: search.kind } : {}),
            ...(search.status ? { status: search.status } : {}),
          },
        }),
      ),
  });

  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState("");
  const [kind, setKind] = useState<"webhook" | "watcher">("webhook");
  const [provider, setProvider] = useState<"github" | "generic">("github");
  const [externalId, setExternalId] = useState("");
  const [verificationType, setVerificationType] = useState<"hmac_sha256" | "bearer">("hmac_sha256");
  const [intervalSec, setIntervalSec] = useState(900);
  const [includePre, setIncludePre] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [createError, setCreateError] = useState<unknown>(null);
  const [createdSecret, setCreatedSecret] = useState<string | null>(null);

  const openCreate = () => {
    setError(null);
    setCreateError(null);
    setCreateOpen(true);
  };

  const handleCreateOpenChange = (open: boolean) => {
    setCreateOpen(open);
    if (!open) setCreateError(null);
  };

  const updateFilter = (next: { kind?: string; status?: string }) => {
    void navigate({
      to: "/sources",
      search: {
        ...(next.kind ? { kind: next.kind } : {}),
        ...(next.status ? { status: next.status } : {}),
      } as never,
    });
  };

  const handleToggle = async (id: string, current: string) => {
    setError(null);
    try {
      const nextStatus = current === "active" ? "paused" : "active";
      unwrap(await patchSource({ path: { id }, body: { status: nextStatus } }));
      await qc.invalidateQueries({ queryKey: ["sources"] });
      await qc.invalidateQueries({ queryKey: ["overview"] });
      toast.push(`事件源已切换为 ${nextStatus}`, "success");
    } catch (err) {
      setError(err);
    }
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreateError(null);
    const config: SourceConfig =
      kind === "webhook"
        ? { verification_type: verificationType }
        : { repository: externalId.trim(), interval_seconds: intervalSec, include_prereleases: includePre };
    try {
      const res = unwrap(
        await createSource({
          body: {
            name: name.trim(),
            kind,
            provider: kind === "watcher" ? "github" : provider,
            ...(externalId.trim() ? { external_id: externalId.trim() } : {}),
            config,
          },
        }),
      );
      setCreateOpen(false);
      setCreateError(null);
      setName("");
      setExternalId("");
      await qc.invalidateQueries({ queryKey: ["sources"] });
      await qc.invalidateQueries({ queryKey: ["overview"] });
      if (res.webhook_secret) {
        setCreatedSecret(res.webhook_secret);
      } else {
        toast.push(`已创建事件源 ${res.source.name}`, "success");
      }
    } catch (err) {
      setCreateError(err);
    }
  };

  return (
    <div className="space-y-4">
      <ProblemAlert error={error} onDismiss={() => setError(null)} />
      <div className="ec-card p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <select
            className="ec-select !w-auto"
            aria-label="按类型筛选"
            value={search.kind ?? ""}
            onChange={(e) => updateFilter({ kind: e.target.value, status: search.status })}
          >
            <option value="">全部类型</option>
            <option value="webhook">webhook</option>
            <option value="watcher">watcher</option>
          </select>
          <select
            className="ec-select !w-auto"
            aria-label="按状态筛选"
            value={search.status ?? ""}
            onChange={(e) => updateFilter({ kind: search.kind, status: e.target.value })}
          >
            <option value="">全部状态</option>
            <option value="active">active</option>
            <option value="paused">paused</option>
            <option value="archived">archived</option>
          </select>
        </div>
        <button type="button" className="ec-btn ec-btn-primary" onClick={openCreate}>
          <Plus className="w-4 h-4" aria-hidden="true" />
          新建事件源
        </button>
      </div>

      <div className="ec-card overflow-hidden">
        <div tabIndex={0} role="region" aria-label="事件源列表" className="ec-table-region">
          <table className="ec-table ec-stack">
            <thead>
              <tr>
                <th>名称</th>
                <th>类型</th>
                <th>状态</th>
                <th>最近活跃</th>
                <th>启用</th>
                <th className="text-right">操作</th>
              </tr>
            </thead>
            <tbody>
              {query.data?.items.length ? (
                query.data.items.map((item) => {
                  const s = item.source;
                  return (
                    <tr key={s.id}>
                      <td data-label="名称">
                        <Link
                          to="/sources/$sourceId"
                          params={{ sourceId: s.id }}
                          className="font-bold hover:underline text-inherit no-underline"
                        >
                          {s.name}
                        </Link>
                        <div className="text-xs font-mono-code text-[var(--color-muted)]">{s.external_id || "—"}</div>
                      </td>
                      <td data-label="类型">
                        <span className={`ec-badge ${s.kind === "webhook" ? "ec-badge-outline-info" : "ec-badge-soft"}`}>
                          {s.kind === "webhook" ? <Webhook className="w-3 h-3" aria-hidden="true" /> : <Radar className="w-3 h-3" aria-hidden="true" />}
                          {s.kind} · {s.provider}
                        </span>
                      </td>
                      <td data-label="状态"><StatusBadge status={s.status} /></td>
                      <td data-label="最近活跃" className="text-xs font-mono-code text-[var(--color-muted)]">
                        {formatTime(item.webhook?.last_received_at ?? item.watcher?.last_checked_at)}
                      </td>
                      <td data-label="启用">
                        <ToggleSwitch
                          checked={s.status === "active"}
                          disabled={s.status === "archived"}
                          ariaLabel={`切换 ${s.name} 状态`}
                          onCheckedChange={() => void handleToggle(s.id, s.status)}
                        />
                      </td>
                      <td data-label="操作" className="text-right">
                        <Link to="/sources/$sourceId" params={{ sourceId: s.id }} className="ec-btn ec-btn-sm no-underline">
                          详情
                        </Link>
                      </td>
                    </tr>
                  );
                })
              ) : (
                <tr>
                  <td colSpan={6} className="text-center py-8 text-xs text-[var(--color-muted)]">
                    {query.isLoading ? "加载中…" : "暂无事件源"}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      <Modal open={createOpen} onOpenChange={handleCreateOpenChange} title="新建事件源">
        <form className="space-y-3.5" onSubmit={handleCreate}>
          <div>
            <label className="text-xs font-bold block mb-1" htmlFor="src-name">显示名称</label>
            <input id="src-name" className="ec-input" required value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-xs font-bold block mb-1" htmlFor="src-kind">类型 (kind)</label>
              <select
                id="src-kind"
                className="ec-select"
                value={kind}
                onChange={(e) => setKind(e.target.value as "webhook" | "watcher")}
              >
                <option value="webhook">webhook</option>
                <option value="watcher">watcher</option>
              </select>
            </div>
            <div>
              <label className="text-xs font-bold block mb-1" htmlFor="src-provider">Provider</label>
              <select
                id="src-provider"
                className="ec-select"
                disabled={kind === "watcher"}
                value={kind === "watcher" ? "github" : provider}
                onChange={(e) => setProvider(e.target.value as "github" | "generic")}
              >
                <option value="github">github</option>
                <option value="generic">generic</option>
              </select>
            </div>
          </div>
          <div>
            <label className="text-xs font-bold block mb-1" htmlFor="src-ext">
              {kind === "watcher" ? "GitHub 仓库 (owner/repo)" : "外部标识 / 仓库（可选）"}
            </label>
            <input
              id="src-ext"
              className="ec-input font-mono-code text-xs"
              required={kind === "watcher"}
              placeholder="owner/repo"
              value={externalId}
              onChange={(e) => setExternalId(e.target.value)}
            />
          </div>
          {kind === "webhook" ? (
            <div>
              <label className="text-xs font-bold block mb-1" htmlFor="src-ver">验签方式</label>
              <select
                id="src-ver"
                className="ec-select"
                value={verificationType}
                onChange={(e) => setVerificationType(e.target.value as "hmac_sha256" | "bearer")}
              >
                <option value="hmac_sha256">hmac_sha256</option>
                <option value="bearer">bearer</option>
              </select>
            </div>
          ) : (
            <div className="space-y-3">
              <div>
                <label className="text-xs font-bold block mb-1" htmlFor="src-int">检查周期（秒，30–86400）</label>
                <input
                  id="src-int"
                  type="number"
                  min={30}
                  max={86400}
                  className="ec-input"
                  value={intervalSec}
                  onChange={(e) => setIntervalSec(Number(e.target.value))}
                />
              </div>
              <div className="flex items-center justify-between p-3 ec-card-soft">
                <span className="text-xs font-semibold">包含预发布版本 (prerelease)</span>
                <ToggleSwitch checked={includePre} onCheckedChange={setIncludePre} />
              </div>
            </div>
          )}
          <ProblemAlert error={createError} onDismiss={() => setCreateError(null)} />
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" className="ec-btn" onClick={() => handleCreateOpenChange(false)}>取消</button>
            <button type="submit" className="ec-btn ec-btn-primary">创建</button>
          </div>
        </form>
      </Modal>

      <SecretRevealModal
        secret={createdSecret}
        title="Webhook 事件源已创建"
        warning="Webhook 签名密钥仅在创建时返回一次，关闭后无法再次查看（如需更换请在详情页轮换）。"
        label="Webhook Secret"
        onClose={() => setCreatedSecret(null)}
      />
    </div>
  );
}
