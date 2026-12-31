import { Tooltip } from "@base-ui/react/tooltip";
import { getOverview, getReadyz } from "@event-center/sdk/generated";
import { useQuery } from "@tanstack/react-query";
import { Link, useRouterState, useNavigate } from "@tanstack/react-router";
import {
  Activity,
  Filter,
  Inbox,
  KeyRound,
  LayoutDashboard,
  LogOut,
  Menu,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  ScrollText,
  Send,
  Settings,
  ShieldCheck,
  Sun,
  Users,
  Webhook,
  X,
  Zap,
} from "lucide-react";
import { useState, type ReactElement, type ReactNode } from "react";
import { unwrap } from "../../lib/api.ts";
import { useAuth } from "../../lib/auth.tsx";
import { formatVersionLabel } from "../../lib/format.ts";
import { toggleColorScheme } from "../../lib/theme.ts";
import { useToast } from "../ui/primitives.tsx";

type NavItem = { to: string; label: string; Icon: typeof LayoutDashboard; exact?: boolean; showDeadCount?: boolean };

const NAV_GROUPS: Array<{ label: string; items: NavItem[] }> = [
  {
    label: "概览",
    items: [{ to: "/", label: "Dashboard", Icon: LayoutDashboard, exact: true }],
  },
  {
    label: "事件流管理",
    items: [
      { to: "/sources", label: "Sources", Icon: Webhook },
      { to: "/consumers", label: "Consumers", Icon: Users },
      { to: "/subscriptions", label: "Subscriptions", Icon: Filter },
    ],
  },
  {
    label: "观测与投递",
    items: [
      { to: "/events", label: "Events", Icon: Activity },
      { to: "/deliveries", label: "Deliveries", Icon: Send },
      { to: "/dead-letters", label: "Dead Letters", Icon: Inbox, showDeadCount: true },
    ],
  },
  {
    label: "系统设置",
    items: [
      { to: "/settings/api-keys", label: "API Keys", Icon: KeyRound },
      { to: "/settings/audit", label: "Audit Logs", Icon: ScrollText },
      { to: "/settings/security", label: "安全与 2FA", Icon: ShieldCheck },
      { to: "/settings", label: "Settings", Icon: Settings, exact: true },
    ],
  },
];

const TITLES: Array<{ prefix: string; exact?: boolean; title: string; subtitle: string }> = [
  { prefix: "/", exact: true, title: "Dashboard", subtitle: "系统运行状态、事件吞吐与异常告警概览" },
  { prefix: "/sources/", title: "Source Detail", subtitle: "查看事件源配置、验证状态、密钥轮换与关联订阅" },
  { prefix: "/sources", title: "Sources", subtitle: "管理 GitHub / Generic Webhook 与 Release Watcher 事件源" },
  { prefix: "/consumers", title: "Consumers", subtitle: "独立消费客户端管理与凭据签发" },
  { prefix: "/subscriptions", title: "Subscriptions", subtitle: "维护消费订阅关系与结构化白名单过滤规则" },
  { prefix: "/events/", title: "Event Detail", subtitle: "检查 CloudEvent 1.0 载荷与下游投递记录" },
  { prefix: "/events", title: "Events", subtitle: "查询历史标准化事件流" },
  { prefix: "/deliveries", title: "Deliveries", subtitle: "监控投递租约、重试退避与手动重放" },
  { prefix: "/dead-letters", title: "Dead Letters", subtitle: "集中排查死信投递，支持单条与批量 Replay" },
  { prefix: "/settings/api-keys", title: "API Keys", subtitle: "管理全量 API Key 元数据、Scope 与撤销" },
  { prefix: "/settings/audit", title: "Audit Logs", subtitle: "脱敏管理操作审计追踪" },
  { prefix: "/settings/security", title: "安全与 2FA", subtitle: "密码修改、Authenticator、恢复码、Passkey 与会话管理" },
  { prefix: "/settings", title: "Settings", subtitle: "主题外观偏好与服务端只读运行参数" },
];

const SIDEBAR_COLLAPSED_KEY = "ec-sidebar-collapsed";

function readSidebarCollapsed(): boolean {
  try {
    return localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === "1";
  } catch {
    return false;
  }
}

function SidebarTooltip({
  enabled,
  label,
  children,
}: {
  enabled: boolean;
  label: string;
  children: ReactElement;
}) {
  if (!enabled) return children;
  return (
    <Tooltip.Root>
      <Tooltip.Trigger render={children} />
      <Tooltip.Portal>
        <Tooltip.Positioner side="right" sideOffset={10} className="z-[60] pointer-events-none">
          <Tooltip.Popup className="ec-tooltip">{label}</Tooltip.Popup>
        </Tooltip.Positioner>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}

export function AppShell({ children }: { children: ReactNode }) {
  const { session, logout } = useAuth();
  const navigate = useNavigate();
  const toast = useToast();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const [mobileOpen, setMobileOpen] = useState(false);
  const [collapsed, setCollapsed] = useState<boolean>(() => readSidebarCollapsed());

  const readyQuery = useQuery({
    queryKey: ["system", "readyz"],
    queryFn: async () => unwrap(await getReadyz()),
    refetchInterval: 30_000,
    retry: false,
  });
  const overviewQuery = useQuery({
    queryKey: ["overview"],
    queryFn: async () => unwrap(await getOverview()),
    refetchInterval: 20_000,
  });

  const meta =
    TITLES.find((t) => (t.exact ? pathname === t.prefix : pathname.startsWith(t.prefix))) ?? TITLES[0]!;
  const deadCount = overviewQuery.data?.deliveries.dead_letter ?? 0;
  const activeSources = overviewQuery.data?.sources.active ?? 0;
  const username = session?.user?.username ?? "admin";
  const initials = username.slice(0, 2).toUpperCase();

  const handleToggleTheme = () => {
    const next = toggleColorScheme();
    toast.push(next === "dark" ? "已切换为 Dark 模式（sunset）" : "已切换为 Light 模式（bumblebee）", "info");
  };

  const handleLogout = async () => {
    await logout();
    await navigate({ to: "/login" });
  };

  const handleToggleCollapse = () => {
    setCollapsed((prev) => {
      const next = !prev;
      try {
        if (next) localStorage.setItem(SIDEBAR_COLLAPSED_KEY, "1");
        else localStorage.removeItem(SIDEBAR_COLLAPSED_KEY);
      } catch {
        // Ignore storage errors.
      }
      return next;
    });
  };

  const renderSidebar = (isMobile: boolean) => {
    const isCollapsed = !isMobile && collapsed;
    const roleLabel =
      session?.user?.totp_enabled || (session?.user?.passkey_count ?? 0) > 0 ? "Admin · 2FA" : "Admin";
    return (
      <>
        <div
          className={`h-16 shrink-0 flex items-center border-b border-[var(--color-border)] ${
            isCollapsed ? "justify-center px-2" : "justify-between gap-2.5 px-4"
          }`}
        >
          {isCollapsed ? (
            <SidebarTooltip enabled label="展开侧栏">
              <button
                type="button"
                className="ec-btn ec-btn-ghost ec-btn-sm !w-9 !h-9 !p-0"
                aria-label="展开侧栏"
                onClick={handleToggleCollapse}
              >
                <PanelLeftOpen className="w-4 h-4" aria-hidden="true" />
              </button>
            </SidebarTooltip>
          ) : (
            <>
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="w-8 h-8 rounded-[var(--radius-field)] bg-[var(--color-primary)] text-[var(--color-primary-content)] flex items-center justify-center border border-[var(--color-border-strong)] shrink-0">
                  <Zap className="w-4 h-4" aria-hidden="true" />
                </div>
                <div className="min-w-0">
                  <div className="font-extrabold text-sm leading-tight truncate">Event Center</div>
                  <div className="text-xs text-[var(--color-muted)] leading-tight font-mono-code">
                    {formatVersionLabel(readyQuery.data?.version)}
                  </div>
                </div>
              </div>
              {isMobile ? (
                <button
                  type="button"
                  className="ec-btn ec-btn-ghost ec-btn-sm !px-1.5"
                  aria-label="关闭菜单"
                  onClick={() => setMobileOpen(false)}
                >
                  <X className="w-4 h-4" />
                </button>
              ) : (
                <button
                  type="button"
                  className="ec-btn ec-btn-ghost ec-btn-sm !w-8 !h-8 !p-0 text-[var(--color-muted)]"
                  aria-label="收起侧栏"
                  title="收起侧栏"
                  onClick={handleToggleCollapse}
                >
                  <PanelLeftClose className="w-4 h-4" aria-hidden="true" />
                </button>
              )}
            </>
          )}
        </div>
        <nav
          className={`flex-1 overflow-y-auto overflow-x-hidden ${isCollapsed ? "p-2 space-y-1.5" : "p-3 space-y-4"}`}
          aria-label="主导航"
        >
          {NAV_GROUPS.map((g, gi) => (
            <div key={g.label}>
              {isCollapsed ? (
                gi > 0 && <div className="my-2 mx-2 border-t border-[var(--color-border)]" aria-hidden="true" />
              ) : (
                <div className="px-2.5 mb-1.5 text-xs font-bold uppercase tracking-wider text-[var(--color-muted)]">
                  {g.label}
                </div>
              )}
              <div className={isCollapsed ? "space-y-1 flex flex-col items-center" : "space-y-0.5"}>
                {g.items.map((item) => {
                  const isActive = item.exact
                    ? pathname === item.to
                    : pathname === item.to || pathname.startsWith(item.to + "/");
                  const Icon = item.Icon;
                  const tooltipLabel =
                    item.showDeadCount && deadCount > 0
                      ? `${item.label} (${deadCount})`
                      : item.to === "/sources" && overviewQuery.data
                        ? `${item.label} (${activeSources})`
                        : item.label;
                  return (
                    <SidebarTooltip key={item.to} enabled={isCollapsed} label={tooltipLabel}>
                      <Link
                        to={item.to}
                        activeOptions={{ exact: Boolean(item.exact) }}
                        aria-label={isCollapsed ? tooltipLabel : undefined}
                        className={`ec-nav-item ${isCollapsed ? "relative !w-10 !h-10 !p-0 justify-center" : ""}`}
                        data-active={isActive ? "true" : undefined}
                        onClick={() => setMobileOpen(false)}
                      >
                        {isCollapsed ? (
                          <>
                            <Icon className="w-4 h-4 shrink-0" aria-hidden="true" />
                            {item.showDeadCount && deadCount > 0 && (
                              <span
                                className="absolute top-1.5 right-1.5 w-2 h-2 rounded-full bg-[var(--color-error)]"
                                aria-hidden="true"
                              />
                            )}
                          </>
                        ) : (
                          <>
                            <span className="flex items-center gap-2.5 min-w-0">
                              <Icon className="w-4 h-4 shrink-0" aria-hidden="true" />
                              <span className="truncate">{item.label}</span>
                            </span>
                            {item.showDeadCount && deadCount > 0 && (
                              <span className="ec-badge ec-badge-error !min-h-5 !h-5 !min-w-5 !px-1.5 tabular-nums">
                                <span>{deadCount}</span>
                              </span>
                            )}
                            {item.to === "/sources" && overviewQuery.data && (
                              <span
                                className={`ec-badge ${isActive ? "ec-badge-neutral" : "ec-badge-soft"} !min-h-5 !h-5 !min-w-5 !px-1.5 tabular-nums`}
                              >
                                <span>{activeSources}</span>
                              </span>
                            )}
                          </>
                        )}
                      </Link>
                    </SidebarTooltip>
                  );
                })}
              </div>
            </div>
          ))}
        </nav>
        <div className={`${isCollapsed ? "p-2" : "p-3"} border-t border-[var(--color-border)]`}>
          {isCollapsed ? (
            <div className="flex flex-col items-center gap-2">
              <SidebarTooltip enabled label={`${username} · ${roleLabel}`}>
                <div
                  tabIndex={0}
                  role="img"
                  aria-label={`${username} · ${roleLabel}`}
                  className="w-8 h-8 rounded-full bg-[var(--color-neutral)] text-[var(--color-neutral-content)] flex items-center justify-center text-xs font-bold shrink-0 cursor-default"
                >
                  {initials}
                </div>
              </SidebarTooltip>
              <SidebarTooltip enabled label="退出登录">
                <button
                  type="button"
                  className="ec-btn ec-btn-ghost ec-btn-sm !w-9 !h-9 !p-0"
                  aria-label="退出登录"
                  onClick={handleLogout}
                >
                  <LogOut className="w-4 h-4" aria-hidden="true" />
                </button>
              </SidebarTooltip>
            </div>
          ) : (
            <div className="flex items-center justify-between gap-2 p-2 rounded-[var(--radius-field)] bg-[var(--color-base-200)] border border-[var(--color-border)]">
              <div className="flex items-center gap-2 min-w-0">
                <div className="w-7 h-7 rounded-full bg-[var(--color-neutral)] text-[var(--color-neutral-content)] flex items-center justify-center text-xs font-bold shrink-0">
                  {initials}
                </div>
                <div className="min-w-0">
                  <div className="text-xs font-bold truncate">{username}</div>
                  <div className="text-xs text-[var(--color-muted)] truncate">{roleLabel}</div>
                </div>
              </div>
              <button
                type="button"
                className="ec-btn ec-btn-ghost ec-btn-sm !px-1.5"
                aria-label="退出登录"
                title="退出登录"
                onClick={handleLogout}
              >
                <LogOut className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            </div>
          )}
        </div>
      </>
    );
  };

  return (
    <Tooltip.Provider delay={180} closeDelay={0} timeout={400}>
      <div className="min-h-screen flex bg-[var(--color-base-200)]">
        <aside
          className={`hidden lg:flex shrink-0 flex-col bg-[var(--color-base-100)] border-r border-[var(--color-border)] sticky top-0 h-screen transition-[width] duration-200 ease-out motion-reduce:transition-none ${
            collapsed ? "w-16" : "w-60"
          }`}
        >
          {renderSidebar(false)}
        </aside>
        {mobileOpen && (
          <div className="fixed inset-0 z-50 lg:hidden flex">
            <div className="fixed inset-0 bg-black/40" onClick={() => setMobileOpen(false)} />
            <aside className="relative w-64 max-w-[85vw] h-full flex flex-col bg-[var(--color-base-100)] border-r border-[var(--color-border-strong)] z-10">
              {renderSidebar(true)}
            </aside>
          </div>
        )}
      <div className="flex-1 min-w-0 flex flex-col">
        <header className="ec-header sticky top-0 z-30 h-16 shrink-0 border-b border-[var(--color-border)] flex items-center">
          <div className="w-full px-4 lg:px-6 flex items-center justify-between gap-3">
            <div className="flex items-center gap-3 min-w-0">
              <button
                type="button"
                className="ec-btn ec-btn-sm lg:hidden !px-2"
                aria-label="打开菜单"
                onClick={() => setMobileOpen(true)}
              >
                <Menu className="w-4 h-4" />
              </button>
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <h1 className="text-base font-extrabold leading-tight truncate">{meta.title}</h1>
                  <span className="hidden sm:inline-flex ec-badge ec-badge-soft font-mono-code"><span>{pathname}</span></span>
                </div>
                <p className="hidden sm:block text-xs text-[var(--color-muted)] leading-tight mt-0.5 truncate">{meta.subtitle}</p>
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <span
                className={`hidden md:inline-flex ec-badge ${readyQuery.isError ? "ec-badge-outline-error" : "ec-badge-outline-success"}`}
              >
                <span
                  className="w-2 h-2 rounded-full shrink-0"
                  style={{
                    backgroundColor: readyQuery.isError ? "var(--color-error)" : "var(--color-success)",
                  }}
                />
                <span>{readyQuery.isError ? "Degraded" : "Ready"}</span>
              </span>
              <button
                type="button"
                className="ec-btn ec-btn-sm !px-2.5"
                aria-label="切换 Light / Dark 模式"
                title="切换 Light (bumblebee) / Dark (sunset)"
                onClick={handleToggleTheme}
              >
                <span className="theme-icon-moon items-center gap-1.5">
                  <Moon className="w-4 h-4" aria-hidden="true" />
                  <span className="hidden sm:inline text-xs">Dark</span>
                </span>
                <span className="theme-icon-sun items-center gap-1.5">
                  <Sun className="w-4 h-4" aria-hidden="true" />
                  <span className="hidden sm:inline text-xs">Light</span>
                </span>
              </button>
            </div>
          </div>
        </header>
        <main className="flex-1 p-4 lg:p-6 w-full">{children}</main>
      </div>
    </div>
    </Tooltip.Provider>
  );
}
