export type AuthGateState = {
  needsSetup: boolean;
  authenticated: boolean;
  sessionKind: "none" | "mfa_pending" | "full";
};

/**
 * Computes the route redirect for the Web Admin auth guard.
 * Returns null when the user is allowed to stay on `pathname`.
 */
export function resolveAuthRedirect(pathname: string, state: AuthGateState): string | null {
  if (state.needsSetup) {
    return pathname === "/setup" ? null : "/setup";
  }
  if (pathname === "/setup") {
    return state.sessionKind === "full" ? "/" : "/login";
  }
  if (!state.authenticated || state.sessionKind === "none") {
    return pathname === "/login" ? null : "/login";
  }
  if (state.sessionKind === "mfa_pending") {
    return pathname === "/login/mfa" ? null : "/login/mfa";
  }
  if (pathname === "/login" || pathname === "/login/mfa") {
    return "/";
  }
  return null;
}
