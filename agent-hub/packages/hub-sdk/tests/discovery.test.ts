import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { hubLockPath, hubMetadataPath } from "@agent-hub/core";
import { ensureHub, HubHttpClient, readHubMetadata } from "../src/index.ts";

const DAEMON_ENTRY = path.resolve(import.meta.dir, "../../hub-daemon/dist/cli.js");

const tempDirs: string[] = [];
const activeHomes: Array<{ hubHome: string }> = [];

function makeTempHome(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "hub-sdk-discovery-"));
  tempDirs.push(dir);
  activeHomes.push({ hubHome: dir });
  return dir;
}

afterEach(async () => {
  while (activeHomes.length > 0) {
    const entry = activeHomes.pop();
    if (!entry) continue;
    const meta = readHubMetadata(entry.hubHome);
    if (meta) {
      const client = new HubHttpClient({
        baseUrl: `http://${meta.host}:${meta.port}`,
        token: meta.token,
      });
      try {
        await client.shutdown();
      } catch {
        // Already exited.
      }
      await new Promise((r) => setTimeout(r, 80));
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("ensureHub discovery", () => {
  test("cold-starts a detached daemon and reuses it on subsequent calls", async () => {
    const hubHome = makeTempHome();
    const first = await ensureHub({ hubHome, daemonEntry: DAEMON_ENTRY });
    const second = await ensureHub({ hubHome, daemonEntry: DAEMON_ENTRY });

    expect(first.metadata.pid).toBe(second.metadata.pid);
    expect(first.metadata.port).toBe(second.metadata.port);

    const client = new HubHttpClient({ baseUrl: first.baseUrl, token: first.metadata.token });
    const health = await client.health();
    expect(health.ok).toBe(true);
    expect(health.pid).toBe(first.metadata.pid);
  });

  test("3-way concurrent ensureHub calls spawn only a single daemon", async () => {
    const hubHome = makeTempHome();
    const results = await Promise.all([
      ensureHub({ hubHome, daemonEntry: DAEMON_ENTRY }),
      ensureHub({ hubHome, daemonEntry: DAEMON_ENTRY }),
      ensureHub({ hubHome, daemonEntry: DAEMON_ENTRY }),
    ]);

    const pids = new Set(results.map((r) => r.metadata.pid));
    expect(pids.size).toBe(1);
    const ports = new Set(results.map((r) => r.metadata.port));
    expect(ports.size).toBe(1);
  });

  test("recovers from dead hub.json and stale hub.lock", async () => {
    const hubHome = makeTempHome();
    writeFileSync(
      hubMetadataPath(hubHome),
      JSON.stringify({
        pid: 999999,
        host: "127.0.0.1",
        port: 1,
        token: "dead-token",
        protocolVersion: 1,
        startedAt: new Date(0).toISOString(),
      }),
    );

    const lockPath = hubLockPath(hubHome);
    writeFileSync(lockPath, JSON.stringify({ pid: 999999, createdAt: Date.now() - 20_000 }));
    const oldTime = new Date(Date.now() - 20_000);
    utimesSync(lockPath, oldTime, oldTime);

    const handle = await ensureHub({ hubHome, daemonEntry: DAEMON_ENTRY });
    expect(handle.metadata.token).not.toBe("dead-token");
    expect(handle.metadata.port).not.toBe(1);
  });
});
