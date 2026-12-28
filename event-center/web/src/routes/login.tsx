import { beginPasskeyLogin, finishPasskeyLogin, loginAdmin } from "@event-center/sdk/generated";
import { startAuthentication } from "@simplewebauthn/browser";
import { useForm } from "@tanstack/react-form";
import { useNavigate } from "@tanstack/react-router";
import { Fingerprint, Zap } from "lucide-react";
import { useState } from "react";
import { unwrap } from "../lib/api.ts";
import { useAuth } from "../lib/auth.tsx";
import { ProblemAlert, useToast } from "../components/ui/primitives.tsx";
import { TurnstileWidget } from "../components/auth/TurnstileWidget.tsx";
import { AuthLayout } from "./setup.tsx";

export function LoginPage() {
  const { refresh, turnstile } = useAuth();
  const navigate = useNavigate();
  const toast = useToast();
  const [error, setError] = useState<unknown>(null);
  const [passkeyBusy, setPasskeyBusy] = useState(false);
  const [turnstileToken, setTurnstileToken] = useState("");
  const [turnstileReset, setTurnstileReset] = useState(0);

  const turnstileReady = !turnstile.enabled || Boolean(turnstileToken);

  const resetTurnstile = () => {
    if (!turnstile.enabled) return;
    setTurnstileToken("");
    setTurnstileReset((n) => n + 1);
  };

  const form = useForm({
    defaultValues: { username: "", password: "" },
    onSubmit: async ({ value }) => {
      if (!turnstileReady) return;
      setError(null);
      try {
        const res = unwrap(
          await loginAdmin({
            body: {
              username: value.username,
              password: value.password,
              ...(turnstile.enabled ? { turnstile_token: turnstileToken } : {}),
            },
          }),
        );
        await refresh();
        if (res.session_kind === "mfa_pending") {
          await navigate({ to: "/login/mfa" });
        } else {
          toast.push("登录成功", "success");
          await navigate({ to: "/" });
        }
      } catch (err) {
        resetTurnstile();
        setError(err);
      }
    },
  });

  const handlePasskeyLogin = async () => {
    if (!turnstileReady) return;
    setError(null);
    setPasskeyBusy(true);
    try {
      const begin = unwrap(
        await beginPasskeyLogin(
          turnstile.enabled ? { body: { turnstile_token: turnstileToken } } : undefined,
        ),
      );
      const optionsJSON = (begin.options as { publicKey?: unknown }).publicKey ?? begin.options;
      const credential = await startAuthentication({
        optionsJSON: optionsJSON as Parameters<typeof startAuthentication>[0]["optionsJSON"],
      });
      unwrap(
        await finishPasskeyLogin({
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
      resetTurnstile();
      setError(err);
    } finally {
      setPasskeyBusy(false);
    }
  };

  return (
    <AuthLayout badge="管理员登录">
      <div className="ec-card p-6 space-y-5">
        <div className="text-center space-y-1">
          <div className="w-11 h-11 mx-auto rounded-[var(--radius-box)] bg-[var(--color-primary)] text-[var(--color-primary-content)] flex items-center justify-center border border-[var(--color-border-strong)] mb-3">
            <Zap className="w-5 h-5" aria-hidden="true" />
          </div>
          <h1 className="text-xl font-extrabold">登录 Event Center</h1>
          <p className="text-xs text-[var(--color-muted)]">使用管理员账号密码，或 Passkey 一键免密登录</p>
        </div>
        <ProblemAlert error={error} />
        <form
          className="space-y-3.5"
          onSubmit={(e) => {
            e.preventDefault();
            void form.handleSubmit();
          }}
        >
          <form.Field name="username">
            {(field) => (
              <div>
                <label className="text-xs font-bold block mb-1" htmlFor="login-username">用户名或邮箱</label>
                <input
                  id="login-username"
                  className="ec-input"
                  autoComplete="username"
                  required
                  value={field.state.value}
                  onChange={(e) => field.handleChange(e.target.value)}
                />
              </div>
            )}
          </form.Field>
          <form.Field name="password">
            {(field) => (
              <div>
                <label className="text-xs font-bold block mb-1" htmlFor="login-password">密码</label>
                <input
                  id="login-password"
                  type="password"
                  className="ec-input"
                  autoComplete="current-password"
                  required
                  value={field.state.value}
                  onChange={(e) => field.handleChange(e.target.value)}
                />
              </div>
            )}
          </form.Field>
          {turnstile.enabled && turnstile.siteKey && (
            <TurnstileWidget
              siteKey={turnstile.siteKey}
              resetNonce={turnstileReset}
              onToken={setTurnstileToken}
              onError={(msg) => setError(new Error(msg))}
            />
          )}
          <form.Subscribe selector={(s) => s.isSubmitting}>
            {(isSubmitting) => (
              <button
                type="submit"
                className="ec-btn ec-btn-primary w-full"
                disabled={isSubmitting || passkeyBusy || !turnstileReady}
              >
                {isSubmitting ? "正在验证…" : "登录"}
              </button>
            )}
          </form.Subscribe>
        </form>
        <div className="flex items-center gap-3 text-xs text-[var(--color-muted)]">
          <div className="h-px flex-1 bg-[var(--color-border)]" />
          <span>或</span>
          <div className="h-px flex-1 bg-[var(--color-border)]" />
        </div>
        <button
          type="button"
          className="ec-btn ec-btn-accent w-full"
          disabled={passkeyBusy || !turnstileReady}
          onClick={() => void handlePasskeyLogin()}
        >
          <Fingerprint className="w-4 h-4" aria-hidden="true" />
          {passkeyBusy ? "等待设备确认…" : "使用 Passkey 免密登录"}
        </button>
        <p className="text-xs text-center text-[var(--color-muted)]">
          管理后台认证独立于 Consumer 消费凭据；Consumer API Key 无法登录后台。
        </p>
      </div>
    </AuthLayout>
  );
}
