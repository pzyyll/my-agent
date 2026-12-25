import { existsSync } from "node:fs";
import path from "node:path";

const WINDOWS_DRIVE_ROOT_RE = /^[A-Za-z]:\/$/;

export function normalizePath(input: string): string {
  const resolved = path.resolve(input);
  let normalized = resolved.replaceAll("\\", "/");
  if (normalized.length > 1 && !WINDOWS_DRIVE_ROOT_RE.test(normalized)) {
    normalized = normalized.replace(/\/+$/, "");
  }
  if (process.platform === "win32") {
    normalized = normalized.toLowerCase();
  }
  return normalized;
}

export function findGitRoot(cwd: string): string {
  let current = path.resolve(cwd);
  for (;;) {
    if (existsSync(path.join(current, ".git"))) {
      return normalizePath(current);
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return normalizePath(cwd);
    }
    current = parent;
  }
}

export function normalizeRoomId(cwd: string): string {
  return findGitRoot(cwd);
}
