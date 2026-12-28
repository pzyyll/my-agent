import { getSettings } from "@event-center/sdk/generated";
import { useQuery } from "@tanstack/react-query";
import { Check, Monitor, Moon, Sun } from "lucide-react";
import { useState } from "react";
import { ToggleSwitch, useToast } from "../../components/ui/primitives.tsx";
import { unwrap } from "../../lib/api.ts";
import {
  getColorSchemeMode,
  getDepthEnabled,
  setColorSchemeMode,
  setDepthEnabled,
  type ColorSchemeMode,
} from "../../lib/theme.ts";

export function SettingsPage() {
  const toast = useToast();
  const [scheme, setScheme] = useState<ColorSchemeMode>(() => getColorSchemeMode());
  const [depth, setDepth] = useState<boolean>(() => getDepthEnabled());

  const settingsQuery = useQuery({
    queryKey: ["system", "settings"],
    queryFn: async () => unwrap(await getSettings()),
  });

  const handleSelectScheme = (next: ColorSchemeMode) => {
    setScheme(next);
    setColorSchemeMode(next);
    toast.push("已更新主题偏好", "success");
  };

  const handleToggleDepth = (next: boolean) => {
    setDepth(next);
    setDepthEnabled(next);
    toast.push(next ? "已开启 Depth 立体质感 (--depth: 1)" : "已切换为扁平模式 (--depth: 0)", "info");
  };

  const s = settingsQuery.data;

  return (
    <div className="space-y-4">
      <div className="ec-card p-5 space-y-4">
        <div>
          <h2 className="text-sm font-bold">外观与主题模式</h2>
          <p className="text-xs text-[var(--color-muted)] mt-0.5">
            支持 Light（bumblebee）与 Dark（sunset）两套完整语义主题，默认跟随系统设置。
          </p>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          {(
            [
              ["light dark", Monitor, "跟随系统", "自动匹配操作系统浅色/深色模式"],
              ["light", Sun, "Light · bumblebee", "亮白卡片、暖黄主色、高对比黑强调"],
              ["dark", Moon, "Dark · sunset", "深海石板底色、暖珊瑚主色、柔和对比"],
            ] as const
          ).map(([val, Icon, label, desc]) => (
            <button
              key={val}
              type="button"
              onClick={() => handleSelectScheme(val)}
              className="text-left p-4 rounded-[var(--radius-box)] border cursor-pointer"
              style={
                scheme === val
                  ? {
                      borderColor: "var(--color-primary)",
                      backgroundColor: "color-mix(in oklab, var(--color-primary) 14%, var(--color-base-100))",
                    }
                  : {
                      borderColor: "var(--color-border)",
                      backgroundColor: "var(--color-base-200)",
                    }
              }
            >
              <div className="flex items-center justify-between mb-1.5">
                <span className="font-bold text-xs flex items-center gap-2">
                  <Icon className="w-4 h-4" aria-hidden="true" />
                  {label}
                </span>
                {scheme === val && (
                  <span className="ec-badge ec-badge-primary">
                    <Check className="w-3 h-3" aria-hidden="true" />
                    当前
                  </span>
                )}
              </div>
              <div className="text-xs text-[var(--color-muted)]">{desc}</div>
            </button>
          ))}
        </div>
        <div className="flex flex-wrap items-center justify-between gap-3 pt-3 border-t border-[var(--color-border)]">
          <div className="text-xs">
            <div className="font-bold">Depth 立体质感</div>
            <div className="text-[var(--color-muted)]">默认扁平（--depth: 0）；开启后为按钮、卡片与输入框添加微高光与阴影（当前 --depth: {depth ? 1 : 0}）</div>
          </div>
          <ToggleSwitch checked={depth} onCheckedChange={handleToggleDepth} ariaLabel="切换 Depth 立体质感" />
        </div>
      </div>

      <div className="ec-card p-5 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-bold">服务端只读运行参数</h2>
            <p className="text-xs text-[var(--color-muted)]">
              来自 <code className="font-mono-code">GET /api/v1/settings</code>，不包含任何敏感密钥。
            </p>
          </div>
          <span className="ec-badge ec-badge-soft">只读</span>
        </div>
        {s ? (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 text-xs">
            {[
              ["env", s.env],
              ["public_base_url", s.public_base_url],
              ["webauthn_rp_id", s.webauthn_rp_id],
              ["webauthn_rp_display_name", s.webauthn_rp_display_name],
              ["lease_ttl_seconds", `${s.lease_ttl_seconds}s`],
              ["max_attempts", `${s.max_attempts}`],
              ["retry_base / retry_max", `${s.retry_base_seconds}s / ${s.retry_max_seconds}s`],
              ["claim_wait default / max", `${s.claim_default_wait_seconds}s / ${s.claim_max_wait_seconds}s`],
              ["body_limit_bytes", `${s.body_limit_bytes} B`],
              ["acknowledged_retention_days", `${s.acknowledged_retention_days} 天`],
              ["request_validation_enabled", String(s.request_validation_enabled)],
              ["rate_limit_enabled", String(s.rate_limit_enabled)],
            ].map(([k, v]) => (
              <div key={k} className="ec-card-soft p-3">
                <div className="font-mono-code text-[var(--color-muted)]">{k}</div>
                <div className="font-bold font-mono-code mt-1 break-all">{v}</div>
              </div>
            ))}
          </div>
        ) : (
          <div className="text-xs text-[var(--color-muted)] py-4">加载运行参数…</div>
        )}
      </div>
    </div>
  );
}
