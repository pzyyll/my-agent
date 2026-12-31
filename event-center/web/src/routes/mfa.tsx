import { Tabs } from "@base-ui/react";
import {
  beginPasskeyMfa,
  finishPasskeyMfa,
  verifyRecoveryCodeMfa,
  verifyTotpMfa,
} from "@event-center/sdk/generated";
import { startAuthentication } from "@simplewebauthn/browser";
import { useNavigate } from "@tanstack/react-router";
import { Clock, Fingerprint } from "lucide-react";
import { useState } from "react";
import { unwrap } from "../lib/api.ts";
import { useAuth } from "../lib/auth.tsx";
import { ProblemAlert, useToast } from "../components/ui/primitives.tsx";
import { AuthLayout } from "./setup.tsx";

export function MfaPage() {
  const { session, refresh, logout } = useAuth();
  const navigate = useNavigate();
  const toast = useToast();
  const methods = session?.mfa_methods ?? ["totp", "passkey", "recovery_code"];
  const defaultTab = methods.includes("totp") ? "totp" : methods.includes("passkey") ? "passkey" : "recovery_code";
  const [totpCode, setTotpCode] = useState("");
  const [recoveryCode, setRecoveryCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const handleTotp = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      unwrap(await verifyTotpMfa({ body: { code: totpCode.trim() } }));
      await refresh();
      toast.push("两步验证通过", "success");
      await navigate({ to: "/" });
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const handlePasskey = async () => {
    setError(null);
    setBusy(true);
    try {
      const begin = unwrap(await beginPasskeyMfa());
      const optionsJSON = (begin.options as { publicKey?: unknown }).publicKey ?? begin.options;
      const credential = await startAuthentication({
        optionsJSON: optionsJSON as Parameters<typeof startAuthentication>[0]["optionsJSON"],
      });
      unwrap(
        await finishPasskeyMfa({
          body: {
            challenge_id: begin.challenge_id,
            credential: credential as unknown as Record<string, unknown>,
          },
        }),
      );
      await refresh();
      toast.push("Passkey 验证通过", "success");
      await navigate({ to: "/" });
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const handleRecovery = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      unwrap(await verifyRecoveryCodeMfa({ body: { code: recoveryCode.trim() } }));
      await refresh();
      toast.push("恢复码验证通过，该恢复码已一次性作废", "warning");
      await navigate({ to: "/" });
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <AuthLayout badge="2FA 验证">
      <div className="ec-card p-6 space-y-5">
        <div>
          <div className="flex items-center justify-between gap-2 mb-2">
            <span className="ec-badge ec-badge-warning">
              <Clock className="w-3 h-3" aria-hidden="true" />
              mfa_pending
            </span>
            <button
              type="button"
              className="text-xs underline text-[var(--color-muted)] cursor-pointer"
              onClick={async () => {
                await logout();
                await navigate({ to: "/login" });
              }}
            >
              返回登录
            </button>
          </div>
          <h1 className="text-xl font-extrabold">两步验证 (2FA)</h1>
          <p className="text-xs text-[var(--color-muted)] mt-1">
            当前临时会话无业务 API 权限，验证通过后将自动轮换为正式 Session Cookie。
          </p>
        </div>
        <ProblemAlert error={error} onDismiss={() => setError(null)} />
        <Tabs.Root defaultValue={defaultTab}>
          <Tabs.List className="ec-tablist mb-4" aria-label="2FA 验证方式">
            {methods.includes("totp") && (
              <Tabs.Tab value="totp" className="ec-tab">Authenticator</Tabs.Tab>
            )}
            {methods.includes("passkey") && (
              <Tabs.Tab value="passkey" className="ec-tab">Passkey</Tabs.Tab>
            )}
            {methods.includes("recovery_code") && (
              <Tabs.Tab value="recovery_code" className="ec-tab">恢复码</Tabs.Tab>
            )}
          </Tabs.List>

          {methods.includes("totp") && (
            <Tabs.Panel value="totp">
              <form className="space-y-4" onSubmit={handleTotp}>
                <div>
                  <label className="text-xs font-bold block mb-1" htmlFor="mfa-totp">
                    6 位动态验证码
                  </label>
                  <input
                    id="mfa-totp"
                    className="ec-input font-mono-code text-center text-lg tracking-[0.35em] tabular-nums"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    maxLength={6}
                    required
                    placeholder="000000"
                    value={totpCode}
                    onChange={(e) => setTotpCode(e.target.value.replace(/\D/g, ""))}
                  />
                </div>
                <button type="submit" className="ec-btn ec-btn-primary w-full" disabled={busy || totpCode.length !== 6}>
                  {busy ? "正在验证…" : "验证并进入后台"}
                </button>
              </form>
            </Tabs.Panel>
          )}

          {methods.includes("passkey") && (
            <Tabs.Panel value="passkey">
              <div className="space-y-4 text-center py-2">
                <div className="w-14 h-14 mx-auto rounded-full bg-[var(--color-base-200)] border border-[var(--color-border-strong)] flex items-center justify-center">
                  <Fingerprint className="w-7 h-7" aria-hidden="true" />
                </div>
                <p className="text-xs text-[var(--color-muted)]">
                  点击后浏览器将唤起 Touch ID、Windows Hello 或硬件安全密钥确认。
                </p>
                <button type="button" className="ec-btn ec-btn-accent w-full" disabled={busy} onClick={() => void handlePasskey()}>
                  <Fingerprint className="w-4 h-4" aria-hidden="true" />
                  {busy ? "等待设备确认…" : "使用 Passkey 完成验证"}
                </button>
              </div>
            </Tabs.Panel>
          )}

          {methods.includes("recovery_code") && (
            <Tabs.Panel value="recovery_code">
              <form className="space-y-3" onSubmit={handleRecovery}>
                <div>
                  <label className="text-xs font-bold block mb-1" htmlFor="mfa-recovery">一次性恢复码</label>
                  <input
                    id="mfa-recovery"
                    className="ec-input font-mono-code"
                    placeholder="EC-XXXX-XXXX"
                    required
                    value={recoveryCode}
                    onChange={(e) => setRecoveryCode(e.target.value)}
                  />
                </div>
                <button type="submit" className="ec-btn ec-btn-primary w-full" disabled={busy || !recoveryCode.trim()}>
                  {busy ? "正在验证…" : "使用恢复码登录"}
                </button>
              </form>
            </Tabs.Panel>
          )}
        </Tabs.Root>
      </div>
    </AuthLayout>
  );
}
