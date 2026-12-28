import { describe, expect, test } from "bun:test";
import { resolveAuthRedirect } from "../src/lib/auth-guard.ts";

describe("resolveAuthRedirect", () => {
  test("forces /setup when database has no admin users", () => {
    expect(resolveAuthRedirect("/", { needsSetup: true, authenticated: false, sessionKind: "none" })).toBe("/setup");
    expect(resolveAuthRedirect("/setup", { needsSetup: true, authenticated: false, sessionKind: "none" })).toBeNull();
  });

  test("redirects unauthenticated visitors to /login", () => {
    expect(resolveAuthRedirect("/sources", { needsSetup: false, authenticated: false, sessionKind: "none" })).toBe("/login");
    expect(resolveAuthRedirect("/login", { needsSetup: false, authenticated: false, sessionKind: "none" })).toBeNull();
    expect(resolveAuthRedirect("/setup", { needsSetup: false, authenticated: false, sessionKind: "none" })).toBe("/login");
  });

  test("confines mfa_pending sessions to /login/mfa", () => {
    expect(resolveAuthRedirect("/", { needsSetup: false, authenticated: true, sessionKind: "mfa_pending" })).toBe("/login/mfa");
    expect(resolveAuthRedirect("/login/mfa", { needsSetup: false, authenticated: true, sessionKind: "mfa_pending" })).toBeNull();
  });

  test("allows full sessions onto admin routes and redirects away from auth pages", () => {
    expect(resolveAuthRedirect("/sources", { needsSetup: false, authenticated: true, sessionKind: "full" })).toBeNull();
    expect(resolveAuthRedirect("/login", { needsSetup: false, authenticated: true, sessionKind: "full" })).toBe("/");
    expect(resolveAuthRedirect("/login/mfa", { needsSetup: false, authenticated: true, sessionKind: "full" })).toBe("/");
  });
});
