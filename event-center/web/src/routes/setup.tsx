import { getHealthz, setupAdmin } from "@event-center/sdk/generated";
import { useForm } from "@tanstack/react-form";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Moon, ShieldCheck, Sun, Zap } from "lucide-react";
import { useState, type ReactNode } from "react";
import { z } from "zod";
import { unwrap } from "../lib/api.ts";
import { useAuth } from "../lib/auth.tsx";
import { formatVersionLabel } from "../lib/format.ts";
import { toggleColorScheme } from "../lib/theme.ts";
import { ProblemAlert, useToast } from "../components/ui/primitives.tsx";

export function AuthLayout({
  badge,
  version,
  children,
}: {
  badge: string;
  version?: string | null;
  children: ReactNode;
}) {
  const toast = useToast();
  const healthQuery = useQuery({
    queryKey: ["system", "healthz"],
    queryFn: async () => unwrap(await getHealthz()),
    enabled: version === undefined,
    staleTime: 5 * 60_000,
    retry: false,
  });
  const versionLabel = formatVersionLabel(version !== undefined ? version : healthQuery.data?.version);
  return (
    <div className="min-h-screen flex flex-col bg-[var(--color-base-200)]">
      <header className="ec-header h-16 shrink-0 px-4 lg:px-6 flex items-center justify-between border-b border-[var(--color-border)]">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-8 h-8 rounded-[var(--radius-field)] bg-[var(--color-primary)] text-[var(--color-primary-content)] flex items-center justify-center border border-[var(--color-border-strong)] shrink-0">
            <Zap className="w-4 h-4" aria-hidden="true" />
          </div>
          <div className="min-w-0">
            <div className="font-extrabold text-sm leading-tight truncate">Event Center</div>
            <div className="text-xs text-[var(--color-muted)] leading-tight font-mono-code">
              {versionLabel}
            </div>
          </div>
          <span className="ec-badge ec-badge-soft shrink-0">{badge}</span>
        </div>
        <button
          type="button"
          className="ec-btn ec-btn-sm !px-2.5"
          aria-label="切换 Light / Dark 模式"
          onClick={() => {
            const next = toggleColorScheme();
            toast.push(next === "dark" ? "已切换为 Dark 模式（sunset）" : "已切换为 Light 模式（bumblebee）", "info");
          }}
        >
          <span className="theme-icon-moon"><Moon className="w-4 h-4" /></span>
          <span className="theme-icon-sun"><Sun className="w-4 h-4" /></span>
        </button>
      </header>
      <main className="flex-1 flex items-center justify-center p-4">
        <div className="w-full max-w-md">{children}</div>
      </main>
    </div>
  );
}

const setupSchema = z
  .object({
    username: z.string().trim().regex(/^[a-zA-Z0-9._-]{3,64}$/, "用户名需 3–64 位，仅限字母/数字/._-"),
    email: z.string().trim().email("请输入有效邮箱").or(z.literal("")),
    password: z.string().min(12, "密码至少 12 个字符").max(128, "密码不超过 128 个字符"),
    confirm: z.string(),
  })
  .refine((v) => v.password === v.confirm, { message: "两次输入的密码不一致", path: ["confirm"] });

export function SetupPage() {
  const { refresh } = useAuth();
  const navigate = useNavigate();
  const toast = useToast();
  const [submitError, setSubmitError] = useState<unknown>(null);

  const form = useForm({
    defaultValues: { username: "", email: "", password: "", confirm: "" },
    onSubmit: async ({ value }) => {
      setSubmitError(null);
      const parsed = setupSchema.safeParse(value);
      if (!parsed.success) {
        setSubmitError(new Error(parsed.error.issues[0]?.message ?? "表单校验失败"));
        return;
      }
      try {
        unwrap(
          await setupAdmin({
            body: {
              username: parsed.data.username,
              ...(parsed.data.email ? { email: parsed.data.email } : {}),
              password: parsed.data.password,
            },
          }),
        );
        await refresh();
        toast.push("管理员账号已创建，建议立即绑定 2FA", "success");
        await navigate({ to: "/settings/security" });
      } catch (err) {
        setSubmitError(err);
      }
    },
  });

  return (
    <AuthLayout badge="首次初始化">
      <div className="ec-card p-6 space-y-5">
        <div>
          <span className="ec-badge ec-badge-primary mb-2">
            <ShieldCheck className="w-3 h-3" aria-hidden="true" />
            空库一次性初始化
          </span>
          <h1 className="text-xl font-extrabold">创建管理员账号</h1>
          <p className="text-xs text-[var(--color-muted)] mt-1">
            创建完成后，<code className="font-mono-code">/setup</code> 将永久关闭（再次调用返回 409）。
          </p>
        </div>
        <ProblemAlert error={submitError} onDismiss={() => setSubmitError(null)} />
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
                <label className="text-xs font-bold block mb-1" htmlFor="setup-username">用户名</label>
                <input
                  id="setup-username"
                  className="ec-input"
                  autoComplete="username"
                  required
                  value={field.state.value}
                  onChange={(e) => field.handleChange(e.target.value)}
                />
              </div>
            )}
          </form.Field>
          <form.Field name="email">
            {(field) => (
              <div>
                <label className="text-xs font-bold block mb-1" htmlFor="setup-email">邮箱（可选）</label>
                <input
                  id="setup-email"
                  type="email"
                  className="ec-input"
                  autoComplete="email"
                  value={field.state.value}
                  onChange={(e) => field.handleChange(e.target.value)}
                />
              </div>
            )}
          </form.Field>
          <form.Field name="password">
            {(field) => (
              <div>
                <label className="text-xs font-bold block mb-1" htmlFor="setup-password">强密码（至少 12 位）</label>
                <input
                  id="setup-password"
                  type="password"
                  className="ec-input"
                  autoComplete="new-password"
                  required
                  value={field.state.value}
                  onChange={(e) => field.handleChange(e.target.value)}
                />
              </div>
            )}
          </form.Field>
          <form.Field name="confirm">
            {(field) => (
              <div>
                <label className="text-xs font-bold block mb-1" htmlFor="setup-confirm">确认密码</label>
                <input
                  id="setup-confirm"
                  type="password"
                  className="ec-input"
                  autoComplete="new-password"
                  required
                  value={field.state.value}
                  onChange={(e) => field.handleChange(e.target.value)}
                />
              </div>
            )}
          </form.Field>
          <form.Subscribe selector={(s) => s.isSubmitting}>
            {(isSubmitting) => (
              <button type="submit" className="ec-btn ec-btn-primary w-full" disabled={isSubmitting}>
                {isSubmitting ? "正在创建…" : "完成初始化并进入后台"}
              </button>
            )}
          </form.Subscribe>
        </form>
      </div>
    </AuthLayout>
  );
}
