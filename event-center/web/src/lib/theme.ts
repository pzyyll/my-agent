export type ColorSchemeMode = "light dark" | "light" | "dark";

const STORAGE_KEY = "ec-color-scheme";
const DEPTH_KEY = "ec-depth";

export function getColorSchemeMode(): ColorSchemeMode {
  try {
    const v = localStorage.getItem(STORAGE_KEY);
    if (v === "light" || v === "dark") return v;
  } catch {
    // Storage may be blocked in restricted contexts.
  }
  return "light dark";
}

export function getResolvedScheme(): "light" | "dark" {
  const mode = getColorSchemeMode();
  if (mode === "light" || mode === "dark") return mode;
  return typeof window !== "undefined" && window.matchMedia("(prefers-color-scheme: dark)").matches
    ? "dark"
    : "light";
}

export function setColorSchemeMode(mode: ColorSchemeMode): void {
  const meta = document.querySelector('meta[name="color-scheme"]');
  if (meta) meta.setAttribute("content", mode);
  try {
    if (mode === "light dark") localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, mode);
  } catch {
    // Ignore storage errors while still applying the scheme.
  }
}

export function toggleColorScheme(): "light" | "dark" {
  const target = getResolvedScheme() === "dark" ? "light" : "dark";
  const sys = window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  setColorSchemeMode(target === sys ? "light dark" : target);
  return target;
}

export function getDepthEnabled(): boolean {
  try {
    return localStorage.getItem(DEPTH_KEY) === "1";
  } catch {
    return false;
  }
}

export function setDepthEnabled(enabled: boolean): void {
  document.documentElement.setAttribute("data-depth", enabled ? "1" : "0");
  try {
    if (enabled) localStorage.setItem(DEPTH_KEY, "1");
    else localStorage.removeItem(DEPTH_KEY);
  } catch {
    // Ignore storage errors.
  }
}
