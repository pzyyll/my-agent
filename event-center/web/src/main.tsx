import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
  useNavigate,
  useRouterState,
} from "@tanstack/react-router";
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { AppShell } from "./components/layout/AppShell.tsx";
import { ToastProvider } from "./components/ui/primitives.tsx";
import { AuthProvider, useAuth } from "./lib/auth.tsx";
import { resolveAuthRedirect } from "./lib/auth-guard.ts";
import { getDepthEnabled, setDepthEnabled } from "./lib/theme.ts";
import { ConsumersPage } from "./routes/consumers.tsx";
import { DeadLettersPage } from "./routes/dead-letters.tsx";
import { DeliveriesPage } from "./routes/deliveries.tsx";
import { EventDetailPage } from "./routes/events/$eventId.tsx";
import { EventsPage } from "./routes/events/index.tsx";
import { DashboardPage } from "./routes/index.tsx";
import { LoginPage } from "./routes/login.tsx";
import { MfaPage } from "./routes/mfa.tsx";
import { ApiKeysPage } from "./routes/settings/api-keys.tsx";
import { AuditLogsPage } from "./routes/settings/audit.tsx";
import { SettingsPage } from "./routes/settings/index.tsx";
import { SecuritySettingsPage } from "./routes/settings/security.tsx";
import { SetupPage } from "./routes/setup.tsx";
import { SourceDetailPage } from "./routes/sources/$sourceId.tsx";
import { SourcesPage } from "./routes/sources/index.tsx";
import { SubscriptionsPage } from "./routes/subscriptions.tsx";
import "./styles/app.css";

// Restore optional depth preference synchronously on boot (flat by default).
setDepthEnabled(getDepthEnabled());

function RootGate() {
  const { loading, gate } = useAuth();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const navigate = useNavigate();

  const redirect = loading ? null : resolveAuthRedirect(pathname, gate);
  useEffect(() => {
    if (redirect) {
      void navigate({ to: redirect as never, replace: true });
    }
  }, [redirect, navigate]);

  if (loading || redirect) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[var(--color-base-200)] text-xs text-[var(--color-muted)]">
        正在加载 Event Center…
      </div>
    );
  }
  const isAuthPage = pathname === "/setup" || pathname === "/login" || pathname === "/login/mfa";
  if (isAuthPage) return <Outlet />;
  return (
    <AppShell>
      <Outlet />
    </AppShell>
  );
}

const rootRoute = createRootRoute({ component: RootGate });
const setupRoute = createRoute({ getParentRoute: () => rootRoute, path: "/setup", component: SetupPage });
const loginRoute = createRoute({ getParentRoute: () => rootRoute, path: "/login", component: LoginPage });
const mfaRoute = createRoute({ getParentRoute: () => rootRoute, path: "/login/mfa", component: MfaPage });
const indexRoute = createRoute({ getParentRoute: () => rootRoute, path: "/", component: DashboardPage });
const sourcesRoute = createRoute({ getParentRoute: () => rootRoute, path: "/sources", component: SourcesPage });
const sourceDetailRoute = createRoute({ getParentRoute: () => rootRoute, path: "/sources/$sourceId", component: SourceDetailPage });
const consumersRoute = createRoute({ getParentRoute: () => rootRoute, path: "/consumers", component: ConsumersPage });
const subscriptionsRoute = createRoute({ getParentRoute: () => rootRoute, path: "/subscriptions", component: SubscriptionsPage });
const eventsRoute = createRoute({ getParentRoute: () => rootRoute, path: "/events", component: EventsPage });
const eventDetailRoute = createRoute({ getParentRoute: () => rootRoute, path: "/events/$eventId", component: EventDetailPage });
const deliveriesRoute = createRoute({ getParentRoute: () => rootRoute, path: "/deliveries", component: DeliveriesPage });
const deadLettersRoute = createRoute({ getParentRoute: () => rootRoute, path: "/dead-letters", component: DeadLettersPage });
const settingsRoute = createRoute({ getParentRoute: () => rootRoute, path: "/settings", component: SettingsPage });
const apiKeysRoute = createRoute({ getParentRoute: () => rootRoute, path: "/settings/api-keys", component: ApiKeysPage });
const auditRoute = createRoute({ getParentRoute: () => rootRoute, path: "/settings/audit", component: AuditLogsPage });
const securityRoute = createRoute({ getParentRoute: () => rootRoute, path: "/settings/security", component: SecuritySettingsPage });

const routeTree = rootRoute.addChildren([
  setupRoute,
  loginRoute,
  mfaRoute,
  indexRoute,
  sourcesRoute,
  sourceDetailRoute,
  consumersRoute,
  subscriptionsRoute,
  eventsRoute,
  eventDetailRoute,
  deliveriesRoute,
  deadLettersRoute,
  settingsRoute,
  apiKeysRoute,
  auditRoute,
  securityRoute,
]);

const router = createRouter({ routeTree });
const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 10_000,
      refetchOnWindowFocus: false,
    },
  },
});

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <ToastProvider>
          <AuthProvider>
            <RouterProvider router={router} />
          </AuthProvider>
        </ToastProvider>
      </QueryClientProvider>
    </StrictMode>,
  );
}
