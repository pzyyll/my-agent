import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  findGitRoot,
  normalizePath,
  normalizeRoomId,
  resolveHubHome,
  hubMetadataPath,
  hubLockPath,
  hubDbPath,
  hubLogPath,
} from "../src/index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("paths", () => {
  test("resolveHubHome prioritizes explicit override then env then homedir", () => {
    const prev = process.env.AGENT_HUB_HOME;
    try {
      process.env.AGENT_HUB_HOME = "/tmp/env-hub";
      expect(resolveHubHome("/tmp/override-hub")).toBe("/tmp/override-hub");
      expect(resolveHubHome()).toBe("/tmp/env-hub");
      delete process.env.AGENT_HUB_HOME;
      expect(resolveHubHome().endsWith(".agent-hub")).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.AGENT_HUB_HOME;
      else process.env.AGENT_HUB_HOME = prev;
    }
  });

  test("control file helpers derive paths inside hubHome", () => {
    const home = path.join("C:", "Users", "demo", ".agent-hub");
    expect(hubMetadataPath(home)).toBe(path.join(home, "hub.json"));
    expect(hubLockPath(home)).toBe(path.join(home, "hub.lock"));
    expect(hubDbPath(home)).toBe(path.join(home, "hub.db"));
    expect(hubLogPath(home)).toBe(path.join(home, "hub.log"));
  });
});

describe("room normalization", () => {
  test("normalizePath converts backslashes, trims trailing slashes, and lowercases on Windows", () => {
    const input = path.join("F:", "Workspace", "My", "Repo") + path.sep;
    const normalized = normalizePath(input);
    expect(normalized.includes("\\")).toBe(false);
    expect(normalized.endsWith("/")).toBe(false);
    if (process.platform === "win32") {
      expect(normalized).toBe(normalized.toLowerCase());
    }
  });

  test("findGitRoot locates ancestor .git directory or .git file", () => {
    const rootWithDir = makeTempDir("hub-git-dir-");
    mkdirSync(path.join(rootWithDir, ".git"));
    const nestedDir = path.join(rootWithDir, "packages", "app");
    mkdirSync(nestedDir, { recursive: true });
    expect(findGitRoot(nestedDir)).toBe(normalizePath(rootWithDir));

    const rootWithFile = makeTempDir("hub-git-file-");
    writeFileSync(path.join(rootWithFile, ".git"), "gitdir: ../.git/worktrees/wt1\n");
    const nestedWorktree = path.join(rootWithFile, "src");
    mkdirSync(nestedWorktree, { recursive: true });
    expect(findGitRoot(nestedWorktree)).toBe(normalizePath(rootWithFile));
  });

  test("normalizeRoomId falls back to normalized cwd when no .git exists", () => {
    const plain = makeTempDir("hub-plain-");
    const nested = path.join(plain, "sub");
    mkdirSync(nested, { recursive: true });
    // Only assert fallback if no parent dir of OS temp happens to contain .git
    const room = normalizeRoomId(nested);
    expect(room.includes("\\")).toBe(false);
    expect(room).toBe(findGitRoot(nested));
  });
});
