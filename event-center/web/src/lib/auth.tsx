import { getAuthMe, getSetupStatus, logoutAdmin, type AuthSessionResponse } from "@event-center/sdk/generated";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createContext, useContext, type ReactNode } from "react";
import { unwrap } from "./api.ts";
import type { AuthGateState } from "./auth-guard.ts";

export type TurnstileConfig = {
  enabled: boolean;
  siteKey: string | null;
};

export type AuthContextValue = {
  loading: boolean;
  gate: AuthGateState;
  session: AuthSessionResponse | null;
  turnstile: TurnstileConfig;
  refresh: () => Promise<void>;
  logout: () => Promise<void>;
};

const AuthCtx = createContext<AuthContextValue | null>(null);

export const AUTH_KEYS = {
  setup: ["auth", "setup"] as const,
  me: ["auth", "me"] as const,
};

export function AuthProvider({ children }: { children: ReactNode }) {
  const qc = useQueryClient();

  const setupQuery = useQuery({
    queryKey: AUTH_KEYS.setup,
    queryFn: async () => unwrap(await getSetupStatus()),
    staleTime: 15_000,
    retry: false,
  });

  const meQuery = useQuery({
    queryKey: AUTH_KEYS.me,
    queryFn: async () => {
      const res = await getAuthMe();
      if (res.response?.status === 401) return null;
      return unwrap(res);
    },
    enabled: setupQuery.data?.needs_setup === false,
    retry: false,
    staleTime: 10_000,
  });

  const needsSetup = setupQuery.data?.needs_setup === true;
  const turnstile: TurnstileConfig = {
    enabled: setupQuery.data?.turnstile_enabled === true && Boolean(setupQuery.data?.turnstile_site_key),
    siteKey: setupQuery.data?.turnstile_site_key ?? null,
  };
  const session = needsSetup ? null : (meQuery.data ?? null);
  const gate: AuthGateState = {
    needsSetup,
    authenticated: session?.authenticated === true,
    sessionKind: session?.session_kind ?? "none",
  };
  const loading = setupQuery.isLoading || (setupQuery.data?.needs_setup === false && meQuery.isLoading);

  const refresh = async () => {
    await qc.invalidateQueries({ queryKey: AUTH_KEYS.setup });
    await qc.invalidateQueries({ queryKey: AUTH_KEYS.me });
    await qc.refetchQueries({ queryKey: AUTH_KEYS.setup });
    await qc.refetchQueries({ queryKey: AUTH_KEYS.me });
  };

  const logout = async () => {
    try {
      await logoutAdmin();
    } finally {
      qc.setQueryData(AUTH_KEYS.me, null);
      qc.removeQueries({ predicate: (q) => q.queryKey[0] !== "auth" });
      await qc.invalidateQueries({ queryKey: AUTH_KEYS.setup });
    }
  };

  return (
    <AuthCtx.Provider value={{ loading, gate, session, turnstile, refresh, logout }}>
      {children}
    </AuthCtx.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthCtx);
  if (!ctx) throw new Error("useAuth must be used inside AuthProvider");
  return ctx;
}
