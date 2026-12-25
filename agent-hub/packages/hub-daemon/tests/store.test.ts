import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { HubStore } from "../src/store.ts";

const tempDirs: string[] = [];

function createTempStore(): HubStore {
  const dir = mkdtempSync(path.join(tmpdir(), "hub-store-"));
  tempDirs.push(dir);
  return new HubStore(path.join(dir, "hub.db"));
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("HubStore", () => {
  test("persists agents, threads, messages, idempotency keys, and acks", () => {
    const store = createTempStore();
    try {
      const now = new Date().toISOString();
      store.upsertAgent({
        agentId: "agy-1",
        room: "f:/repo",
        name: "agy",
        harness: "agy",
        deliveryMode: "pull",
        status: "idle",
        capabilities: ["plan"],
        lastSeenAt: now,
        registeredAt: now,
      });
      store.upsertAgent({
        agentId: "dsh-1",
        room: "f:/repo",
        name: "dsh",
        harness: "dsh",
        deliveryMode: "push",
        status: "idle",
        capabilities: ["code"],
        lastSeenAt: now,
        registeredAt: now,
      });

      store.createThread({
        threadId: "t-1",
        room: "f:/repo",
        initiatorAgentId: "agy-1",
        maxHops: 6,
        createdAt: now,
      });

      const first = store.insertMessage({
        messageId: "m-1",
        threadId: "t-1",
        room: "f:/repo",
        fromAgentId: "agy-1",
        fromName: "agy",
        toAgentId: "dsh-1",
        toName: "dsh",
        kind: "task",
        summary: "Write tests",
        body: "Add unit tests for parser",
        files: ["src/parser.ts"],
        artifacts: [],
        hopCount: 0,
        idempotencyKey: "key-1",
        createdAt: now,
      });
      expect(first.seq).toBe(1);
      expect(store.findMessageByIdempotency("agy-1", "key-1")?.messageId).toBe("m-1");

      const unackedBefore = store.listInbox("dsh-1", { unackedOnly: true });
      expect(unackedBefore).toHaveLength(1);
      expect(store.countUnackedMessages()).toBe(1);

      const acked = store.ackMessage("m-1", new Date().toISOString());
      expect(acked?.ackedAt).toBeDefined();
      expect(store.listInbox("dsh-1", { unackedOnly: true })).toHaveLength(0);
      expect(store.countUnackedMessages()).toBe(0);
    } finally {
      store.close();
    }
  });

  test("patches blackboard fields while preserving unspecified fields", () => {
    const store = createTempStore();
    try {
      const first = store.patchBlackboard({
        room: "f:/repo",
        goal: "Connect agy and dsh",
        decisions: ["Use detached daemon"],
        updatedBy: "agy",
      });
      expect(first.goal).toBe("Connect agy and dsh");
      expect(first.decisions).toEqual(["Use detached daemon"]);

      const second = store.patchBlackboard({
        room: "f:/repo",
        activeFiles: ["src/index.ts"],
        notes: "Initial draft complete",
        updatedBy: "dsh",
      });
      expect(second.goal).toBe("Connect agy and dsh");
      expect(second.decisions).toEqual(["Use detached daemon"]);
      expect(second.activeFiles).toEqual(["src/index.ts"]);
      expect(second.notes).toBe("Initial draft complete");
      expect(second.updatedBy).toBe("dsh");
    } finally {
      store.close();
    }
  });

  test("manages file claims and ignores expired claims", () => {
    const store = createTempStore();
    try {
      const past = new Date(Date.now() - 10_000).toISOString();
      const future = new Date(Date.now() + 60_000).toISOString();

      store.upsertFileClaim({
        room: "f:/repo",
        filePath: "f:/repo/a.ts",
        agentId: "agy-1",
        agentName: "agy",
        expiresAt: past,
      });
      store.upsertFileClaim({
        room: "f:/repo",
        filePath: "f:/repo/b.ts",
        agentId: "agy-1",
        agentName: "agy",
        reason: "Editing b",
        expiresAt: future,
      });

      const active = store.listActiveClaims("f:/repo");
      expect(active).toHaveLength(1);
      expect(active[0]?.filePath).toBe("f:/repo/b.ts");

      store.releaseClaims("f:/repo", "agy-1", ["f:/repo/b.ts"]);
      expect(store.listActiveClaims("f:/repo")).toHaveLength(0);
    } finally {
      store.close();
    }
  });

  test("migrates legacy agents table missing title column and updates profile", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "hub-store-legacy-"));
    tempDirs.push(dir);
    const dbPath = path.join(dir, "hub.db");

    const legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec(`
      CREATE TABLE agents (
        agent_id TEXT PRIMARY KEY,
        room TEXT NOT NULL,
        name TEXT NOT NULL,
        harness TEXT NOT NULL,
        delivery_mode TEXT NOT NULL,
        status TEXT NOT NULL,
        capabilities TEXT NOT NULL,
        metadata TEXT,
        last_seen_at TEXT NOT NULL,
        registered_at TEXT NOT NULL
      );
      INSERT INTO agents VALUES (
        'dsh-legacy', 'f:/repo', 'dsh', 'dsh', 'push', 'idle', '[]', NULL,
        '2026-12-25T00:00:00.000Z', '2026-12-25T00:00:00.000Z'
      );
    `);
    legacyDb.close();

    const store = new HubStore(dbPath);
    try {
      const migrated = store.getAgent("dsh-legacy");
      expect(migrated?.name).toBe("dsh");
      expect(migrated?.title).toBeUndefined();

      const updated = store.updateAgentProfile(
        "dsh-legacy",
        { name: "reviewer", title: "排查 DeepLX 服务失效" },
        "2026-12-25T00:05:00.000Z",
      );
      expect(updated?.name).toBe("reviewer");
      expect(updated?.title).toBe("排查 DeepLX 服务失效");

      const cleared = store.updateAgentProfile(
        "dsh-legacy",
        { title: null },
        "2026-12-25T00:06:00.000Z",
      );
      expect(cleared?.title).toBeUndefined();
    } finally {
      store.close();
    }
  });
});
