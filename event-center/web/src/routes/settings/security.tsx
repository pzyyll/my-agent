import {
  beginPasskeyRegistration,
  beginTotpEnrollment,
  changeAdminPassword,
  confirmTotpEnrollment,
  deletePasskey,
  disableTotpMfa,
  finishPasskeyRegistration,
  listAdminSessions,
  listPasskeys,
  regenerateRecoveryCodes,
  revokeAdminSession,
  revokeOtherAdminSessions,
} from "@event-center/sdk/generated";
import { startRegistration } from "@simplewebauthn/browser";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Fingerprint, Lock, Plus, ShieldCheck, Smartphone, Trash2 } from "lucide-react";
import { useState } from "react";
import { QrCode } from "../../components/auth/QrCode.tsx";
import {
  CopyButton,
  Modal,
  ProblemAlert,
  SecretRevealModal,
  useToast,
} from "../../components/ui/primitives.tsx";
import { unwrap } from "../../lib/api.ts";
import { useAuth } from "../../lib/auth.tsx";
import { formatTime } from "../../lib/format.ts";

export function SecuritySettingsPage() {
  const { session, refresh } = useAuth();
  const qc = useQueryClient();
  const toast = useToast();
  const user = session?.user;

  const passkeysQuery = useQuery({
    queryKey: ["auth", "passkeys"],
    queryFn: async () => unwrap(await listPasskeys()),
  });
  const sessionsQuery = useQuery({
    queryKey: ["auth", "sessions"],
    queryFn: async () => unwrap(await listAdminSessions()),
  });

  const [error, setError] = useState<unknown>(null);
  const [modalError, setModalError] = useState<unknown>(null);
  const [reveal, setReveal] = useState<{ title: string; secret: string; warning: string; label: string } | null>(null);

  // Password modal
  const [pwOpen, setPwOpen] = useState(false);
  const [curPw, setCurPw] = useState("");
  const [newPw, setNewPw] = useState("");

  // TOTP enrollment modal
  const [totpOpen, setTotpOpen] = useState(false);
  const [totpData, setTotpData] = useState<{ secret: string; otpauth_uri: string } | null>(null);
  const [totpCode, setTotpCode] = useState("");

  // Step-up modal (disable TOTP or regenerate recovery codes)
  const [stepUpMode, setStepUpMode] = useState<"disable_totp" | "regen_codes" | null>(null);
  const [stepUpPw, setStepUpPw] = useState("");

  // Add passkey modal
  const [pkOpen, setPkOpen] = useState(false);
  const [pkName, setPkName] = useState("");
  const [pkBusy, setPkBusy] = useState(false);

  const openModal = () => {
    setError(null);
    setModalError(null);
  };

  const openStepUp = (mode: "disable_totp" | "regen_codes") => {
    openModal();
    setStepUpMode(mode);
  };

  const closeStepUp = () => {
    setStepUpMode(null);
    setStepUpPw("");
    setModalError(null);
  };

  const handleTotpOpenChange = (open: boolean) => {
    setTotpOpen(open);
    if (!open) setModalError(null);
  };

  const handlePwOpenChange = (open: boolean) => {
    setPwOpen(open);
    if (!open) setModalError(null);
  };

  const handlePkOpenChange = (open: boolean) => {
    setPkOpen(open);
    if (!open) setModalError(null);
  };

  const handleStartTotp = async () => {
    setError(null);
    try {
      const data = unwrap(await beginTotpEnrollment());
      setTotpData(data);
      setTotpCode("");
      setModalError(null);
      setTotpOpen(true);
    } catch (err) {
      setError(err);
    }
  };

  const handleConfirmTotp = async (e: React.FormEvent) => {
    e.preventDefault();
    setModalError(null);
    try {
      const res = unwrap(await confirmTotpEnrollment({ body: { code: totpCode.trim() } }));
      setTotpOpen(false);
      setModalError(null);
      setTotpData(null);
      setTotpCode("");
      await refresh();
      setReveal({
        title: "TOTP 绑定成功 · 请保存恢复码",
        secret: res.recovery_codes.join("\n"),
        warning: "以下 8 个恢复码仅展示一次，每个恢复码仅可使用一次，请妥善保存。",
        label: "一次性恢复码",
      });
    } catch (err) {
      setModalError(err);
    }
  };

  const handleStepUpSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setModalError(null);
    try {
      if (stepUpMode === "disable_totp") {
        unwrap(await disableTotpMfa({ body: { current_password: stepUpPw } }));
        toast.push("已解绑 Authenticator", "warning");
      } else if (stepUpMode === "regen_codes") {
        const res = unwrap(await regenerateRecoveryCodes({ body: { current_password: stepUpPw } }));
        setReveal({
          title: "已重置一次性恢复码",
          secret: res.recovery_codes.join("\n"),
          warning: "旧恢复码已全部作废，请立即保存新的 8 个恢复码。",
          label: "新恢复码",
        });
      }
      setStepUpMode(null);
      setStepUpPw("");
      setModalError(null);
      await refresh();
    } catch (err) {
      setModalError(err);
    }
  };

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setModalError(null);
    try {
      unwrap(await changeAdminPassword({ body: { current_password: curPw, new_password: newPw } }));
      setPwOpen(false);
      setModalError(null);
      setCurPw("");
      setNewPw("");
      toast.push("密码已更新，其他设备会话已退出", "success");
      await qc.invalidateQueries({ queryKey: ["auth", "sessions"] });
    } catch (err) {
      setModalError(err);
    }
  };

  const handleRegisterPasskey = async (e: React.FormEvent) => {
    e.preventDefault();
    setModalError(null);
    setPkBusy(true);
    try {
      const begin = unwrap(await beginPasskeyRegistration({ body: { name: pkName.trim() || "Passkey" } }));
      const optionsJSON = (begin.options as { publicKey?: unknown }).publicKey ?? begin.options;
      const credential = await startRegistration({
        optionsJSON: optionsJSON as Parameters<typeof startRegistration>[0]["optionsJSON"],
      });
      unwrap(
        await finishPasskeyRegistration({
          body: {
            challenge_id: begin.challenge_id,
            name: pkName.trim() || "Passkey",
            credential: credential as unknown as Record<string, unknown>,
          },
        }),
      );
      setPkOpen(false);
      setModalError(null);
      setPkName("");
      toast.push("Passkey 已添加", "success");
      await qc.invalidateQueries({ queryKey: ["auth", "passkeys"] });
      await refresh();
    } catch (err) {
      setModalError(err);
    } finally {
      setPkBusy(false);
    }
  };

  const handleDeletePasskey = async (id: string) => {
    setError(null);
    try {
      unwrap(await deletePasskey({ path: { id } }));
      toast.push("Passkey 已移除", "info");
      await qc.invalidateQueries({ queryKey: ["auth", "passkeys"] });
      await refresh();
    } catch (err) {
      setError(err);
    }
  };

  const handleRevokeSession = async (id: string) => {
    try {
      unwrap(await revokeAdminSession({ path: { id } }));
      toast.push("会话已踢出", "info");
      await qc.invalidateQueries({ queryKey: ["auth", "sessions"] });
    } catch (err) {
      setError(err);
    }
  };

  const handleRevokeOthers = async () => {
    try {
      unwrap(await revokeOtherAdminSessions());
      toast.push("已登出其他所有设备", "success");
      await qc.invalidateQueries({ queryKey: ["auth", "sessions"] });
    } catch (err) {
      setError(err);
    }
  };

  return (
    <div className="space-y-4">
      <ProblemAlert error={error} onDismiss={() => setError(null)} />

      <div className="ec-card p-5 flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <div className="w-11 h-11 rounded-[var(--radius-box)] bg-[var(--color-primary)] text-[var(--color-primary-content)] flex items-center justify-center font-extrabold text-lg border border-[var(--color-border-strong)]">
            {(user?.username ?? "AD").slice(0, 2).toUpperCase()}
          </div>
          <div>
            <div className="font-extrabold text-sm flex items-center gap-2 flex-wrap">
              <span>{user?.username ?? "—"}</span>
              {user?.totp_enabled || (user?.passkey_count ?? 0) > 0 ? (
                <span className="ec-badge ec-badge-success">
                  <ShieldCheck className="w-3 h-3" aria-hidden="true" />
                  2FA 已启用
                </span>
              ) : (
                <span className="ec-badge ec-badge-warning">未开启 2FA</span>
              )}
            </div>
            <div className="text-xs text-[var(--color-muted)]">
              {user?.email || "未设置邮箱"} · 管理员会话独立于 Consumer API Key
            </div>
          </div>
        </div>
        <button type="button" className="ec-btn ec-btn-sm" onClick={() => { openModal(); setPwOpen(true); }}>
          <Lock className="w-3.5 h-3.5" aria-hidden="true" />
          修改密码
        </button>
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
        <div className="ec-card p-5 flex flex-col gap-4">
          <div className="flex items-start justify-between gap-2">
            <div>
              <h2 className="text-sm font-bold flex items-center gap-2">
                <Smartphone className="w-4 h-4" aria-hidden="true" />
                Authenticator (TOTP)
              </h2>
              <p className="text-xs text-[var(--color-muted)] mt-0.5">
                支持 1Password、Google Authenticator、Bitwarden 等 RFC 6238 应用
              </p>
            </div>
            <span className={`ec-badge ${user?.totp_enabled ? "ec-badge-success" : "ec-badge-warning"}`}>
              {user?.totp_enabled ? "已绑定" : "未绑定"}
            </span>
          </div>
          <div className="ec-card-soft p-3 text-xs space-y-1.5">
            <div className="flex justify-between">
              <span className="text-[var(--color-muted)]">密钥加密</span>
              <span className="font-mono-code">AES-256-GCM (MasterKey)</span>
            </div>
            <div className="flex justify-between">
              <span className="text-[var(--color-muted)]">剩余恢复码</span>
              <span className="font-bold tabular-nums">{user?.recovery_codes_remaining ?? 0}</span>
            </div>
          </div>
          <div className="flex flex-wrap gap-2 mt-auto">
            {user?.totp_enabled ? (
              <>
                <button type="button" className="ec-btn ec-btn-sm" onClick={() => openStepUp("regen_codes")}>
                  重置恢复码
                </button>
                <button type="button" className="ec-btn ec-btn-sm ec-btn-error" onClick={() => openStepUp("disable_totp")}>
                  解绑 Authenticator
                </button>
              </>
            ) : (
              <button type="button" className="ec-btn ec-btn-primary ec-btn-sm" onClick={() => void handleStartTotp()}>
                <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                绑定 Authenticator
              </button>
            )}
          </div>
        </div>

        <div className="ec-card p-5 flex flex-col gap-4">
          <div className="flex items-start justify-between gap-2">
            <div>
              <h2 className="text-sm font-bold flex items-center gap-2">
                <Fingerprint className="w-4 h-4" aria-hidden="true" />
                Passkey (WebAuthn)
              </h2>
              <p className="text-xs text-[var(--color-muted)] mt-0.5">
                既可用于密码登录后的 2FA 验证，也可在登录页一键免密直登
              </p>
            </div>
            <button type="button" className="ec-btn ec-btn-primary ec-btn-sm" onClick={() => { openModal(); setPkOpen(true); }}>
              <Plus className="w-3.5 h-3.5" aria-hidden="true" />
              添加 Passkey
            </button>
          </div>
          <div className="space-y-2">
            {passkeysQuery.data?.items.length ? (
              passkeysQuery.data.items.map((pk) => (
                <div key={pk.id} className="flex items-center justify-between gap-3 p-2.5 ec-card-soft">
                  <div className="min-w-0">
                    <div className="text-xs font-bold truncate">{pk.name}</div>
                    <div className="text-xs text-[var(--color-muted)]">
                      创建于 {formatTime(pk.created_at)} · sign_count: {pk.sign_count}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="ec-btn ec-btn-ghost ec-btn-sm"
                    aria-label={`删除 ${pk.name}`}
                    onClick={() => void handleDeletePasskey(pk.id)}
                  >
                    <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                </div>
              ))
            ) : (
              <div className="text-xs text-[var(--color-muted)] py-3 text-center">尚未注册 Passkey</div>
            )}
          </div>
        </div>
      </div>

      <div className="ec-card p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-bold">活跃浏览器会话（HttpOnly Cookie）</h2>
          <button type="button" className="ec-btn ec-btn-sm" onClick={() => void handleRevokeOthers()}>
            登出其他所有设备
          </button>
        </div>
        <div className="space-y-2">
          {sessionsQuery.data?.items.map((ses) => (
            <div key={ses.id} className="flex flex-wrap items-center justify-between gap-3 p-3 ec-card-soft">
              <div className="min-w-0">
                <div className="text-xs font-bold flex items-center gap-2 flex-wrap">
                  <span className="truncate">{ses.user_agent || "浏览器会话"}</span>
                  {ses.current && <span className="ec-badge ec-badge-primary">当前会话</span>}
                </div>
                <div className="text-xs font-mono-code text-[var(--color-muted)]">
                  IP: {ses.ip || "—"} · 最近活跃: {formatTime(ses.last_seen_at)}
                </div>
              </div>
              {!ses.current && (
                <button type="button" className="ec-btn ec-btn-sm" onClick={() => void handleRevokeSession(ses.id)}>
                  踢出
                </button>
              )}
            </div>
          ))}
        </div>
      </div>

      <Modal open={pwOpen} onOpenChange={handlePwOpenChange} title="修改管理员密码">
        <form className="space-y-3" onSubmit={handleChangePassword}>
          <div>
            <label className="text-xs font-bold block mb-1" htmlFor="sec-cur-pw">当前密码</label>
            <input id="sec-cur-pw" className="ec-input" type="password" required value={curPw} onChange={(e) => setCurPw(e.target.value)} />
          </div>
          <div>
            <label className="text-xs font-bold block mb-1" htmlFor="sec-new-pw">新密码（至少 12 位）</label>
            <input id="sec-new-pw" className="ec-input" type="password" required minLength={12} value={newPw} onChange={(e) => setNewPw(e.target.value)} />
          </div>
          <ProblemAlert error={modalError} onDismiss={() => setModalError(null)} />
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" className="ec-btn" onClick={() => handlePwOpenChange(false)}>取消</button>
            <button type="submit" className="ec-btn ec-btn-primary">保存新密码</button>
          </div>
        </form>
      </Modal>

      <Modal open={totpOpen} onOpenChange={handleTotpOpenChange} title="绑定 Authenticator (TOTP)">
        {totpData && (
          <form className="space-y-4" onSubmit={handleConfirmTotp}>
            <div className="flex flex-col items-center gap-3 p-4 ec-card-soft">
              <QrCode value={totpData.otpauth_uri} />
              <div className="flex items-center gap-2 w-full">
                <code className="font-mono-code text-xs truncate flex-1">{totpData.secret}</code>
                <CopyButton value={totpData.secret} label="复制密钥" />
              </div>
              <div className="text-xs text-[var(--color-muted)]">二维码完全在浏览器本地生成</div>
            </div>
            <div>
              <label className="text-xs font-bold block mb-1" htmlFor="totp-confirm-code">输入 6 位验证码确认</label>
              <input
                id="totp-confirm-code"
                className="ec-input font-mono-code text-center text-lg tracking-[0.35em]"
                maxLength={6}
                required
                value={totpCode}
                onChange={(e) => setTotpCode(e.target.value.replace(/\D/g, ""))}
              />
            </div>
            <ProblemAlert error={modalError} onDismiss={() => setModalError(null)} />
            <div className="flex justify-end gap-2">
              <button type="button" className="ec-btn" onClick={() => handleTotpOpenChange(false)}>取消</button>
              <button type="submit" className="ec-btn ec-btn-primary" disabled={totpCode.length !== 6}>确认绑定</button>
            </div>
          </form>
        )}
      </Modal>

      <Modal
        open={stepUpMode !== null}
        onOpenChange={(open) => {
          if (!open) closeStepUp();
        }}
        title={stepUpMode === "disable_totp" ? "解绑 Authenticator（需验证密码）" : "重置恢复码（需验证密码）"}
      >
        <form className="space-y-3" onSubmit={handleStepUpSubmit}>
          <div>
            <label className="text-xs font-bold block mb-1" htmlFor="stepup-pw">当前管理员密码</label>
            <input id="stepup-pw" className="ec-input" type="password" required value={stepUpPw} onChange={(e) => setStepUpPw(e.target.value)} />
          </div>
          <ProblemAlert error={modalError} onDismiss={() => setModalError(null)} />
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" className="ec-btn" onClick={closeStepUp}>取消</button>
            <button type="submit" className={`ec-btn ${stepUpMode === "disable_totp" ? "ec-btn-error" : "ec-btn-primary"}`}>
              确认
            </button>
          </div>
        </form>
      </Modal>

      <Modal open={pkOpen} onOpenChange={handlePkOpenChange} title="添加 Passkey (WebAuthn)">
        <form className="space-y-3" onSubmit={handleRegisterPasskey}>
          <div>
            <label className="text-xs font-bold block mb-1" htmlFor="pk-name">设备名称</label>
            <input id="pk-name" className="ec-input" placeholder="例如：MacBook Pro Touch ID" required value={pkName} onChange={(e) => setPkName(e.target.value)} />
          </div>
          <p className="text-xs text-[var(--color-muted)]">提交后将唤起浏览器 WebAuthn 注册流程。</p>
          <ProblemAlert error={modalError} onDismiss={() => setModalError(null)} />
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" className="ec-btn" onClick={() => handlePkOpenChange(false)}>取消</button>
            <button type="submit" className="ec-btn ec-btn-accent" disabled={pkBusy}>
              <Fingerprint className="w-4 h-4" aria-hidden="true" />
              {pkBusy ? "等待设备确认…" : "开始注册"}
            </button>
          </div>
        </form>
      </Modal>

      <SecretRevealModal
        secret={reveal?.secret ?? null}
        title={reveal?.title ?? ""}
        warning={reveal?.warning ?? ""}
        label={reveal?.label}
        onClose={() => setReveal(null)}
      />
    </div>
  );
}
