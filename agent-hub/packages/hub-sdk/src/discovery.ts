import { spawn } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  HUB_PROTOCOL_VERSION,
  HealthResponseSchema,
  HubMetadataSchema,
  hubLockPath,
  hubMetadataPath,
  resolveHubHome,
  type HealthResponse,
  type HubMetadata,
} from "@agent-hub/core";

const DEFAULT_HEALTH_TIMEOUT_MS = 200;
const DEFAULT_START_TIMEOUT_MS = 5_000;
const STALE_LOCK_MS = 10_000;
const LOCK_POLL_MIN_MS = 80;
const LOCK_POLL_MAX_MS = 200;

export interface DaemonSpawnCommand {
  command: string;
  args: string[];
}

export interface EnsureHubOptions {
  hubHome?: string;
  daemonCommand?: DaemonSpawnCommand;
  daemonEntry?: string;
  healthTimeoutMs?: number;
  startTimeoutMs?: number;
  idleTtlMs?: number;
  leaseTtlMs?: number;
}

export interface HubConnectionInfo {
  baseUrl: string;
  wsUrl: string;
  metadata: HubMetadata;
}

export function resolveDaemonSpawn(options: EnsureHubOptions = {}): DaemonSpawnCommand {
  if (options.daemonCommand) {
    return options.daemonCommand;
  }
  const explicitEntry = options.daemonEntry ?? process.env.AGENT_HUB_DAEMON_ENTRY;
  if (explicitEntry) {
    return { command: process.execPath, args: [explicitEntry] };
  }
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const siblingEntry = path.resolve(currentDir, "../../hub-daemon/dist/cli.js");
  if (existsSync(siblingEntry)) {
    return { command: process.execPath, args: [siblingEntry] };
  }
  return { command: "agent-hub-daemon", args: [] };
}

export function readHubMetadata(hubHome: string): HubMetadata | null {
  const filePath = hubMetadataPath(hubHome);
  if (!existsSync(filePath)) return null;
  try {
    const raw = readFileSync(filePath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    const result = HubMetadataSchema.safeParse(parsed);
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

export async function checkHealth(
  metadata: HubMetadata,
  timeoutMs: number = DEFAULT_HEALTH_TIMEOUT_MS,
): Promise<HealthResponse | null> {
  try {
    const res = await fetch(`http://${metadata.host}:${metadata.port}/health`, {
      headers: { Authorization: `Bearer ${metadata.token}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const json: unknown = await res.json();
    const parsed = HealthResponseSchema.safeParse(json);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function toConnectionInfo(metadata: HubMetadata): HubConnectionInfo {
  return {
    baseUrl: `http://${metadata.host}:${metadata.port}`,
    wsUrl: `ws://${metadata.host}:${metadata.port}/v1/ws`,
    metadata,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function tryRemoveStaleLock(lockPath: string): void {
  try {
    const stats = statSync(lockPath);
    if (Date.now() - stats.mtimeMs > STALE_LOCK_MS) {
      unlinkSync(lockPath);
    }
  } catch {
    // Another process may have already released or replaced the lock.
  }
}

function tryAcquireLock(lockPath: string): number | null {
  try {
    const fd = openSync(lockPath, "wx");
    writeSync(fd, JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
    return fd;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST") {
      tryRemoveStaleLock(lockPath);
      return null;
    }
    throw error;
  }
}

function releaseLock(fd: number, lockPath: string): void {
  try {
    closeSync(fd);
  } catch {
    // Ignore close errors.
  }
  try {
    unlinkSync(lockPath);
  } catch {
    // Ignore already-deleted lock.
  }
}

function spawnDetachedDaemon(hubHome: string, options: EnsureHubOptions): void {
  const spawnCmd = resolveDaemonSpawn(options);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    AGENT_HUB_HOME: hubHome,
  };
  if (options.idleTtlMs !== undefined) {
    env.AGENT_HUB_IDLE_TTL_MS = String(options.idleTtlMs);
  }
  if (options.leaseTtlMs !== undefined) {
    env.AGENT_HUB_LEASE_TTL_MS = String(options.leaseTtlMs);
  }
  const child = spawn(spawnCmd.command, spawnCmd.args, {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env,
  });
  child.unref();
}

export async function ensureHub(options: EnsureHubOptions = {}): Promise<HubConnectionInfo> {
  const hubHome = resolveHubHome(options.hubHome);
  const healthTimeoutMs = options.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;
  const startTimeoutMs = options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
  mkdirSync(hubHome, { recursive: true });

  const fastCheck = async (): Promise<HubConnectionInfo | null> => {
    const meta = readHubMetadata(hubHome);
    if (!meta || meta.protocolVersion !== HUB_PROTOCOL_VERSION) return null;
    const health = await checkHealth(meta, healthTimeoutMs);
    if (!health || health.protocolVersion !== HUB_PROTOCOL_VERSION) return null;
    return toConnectionInfo(meta);
  };

  const existing = await fastCheck();
  if (existing) return existing;

  const lockPath = hubLockPath(hubHome);
  const deadline = Date.now() + startTimeoutMs;

  while (Date.now() < deadline) {
    const fd = tryAcquireLock(lockPath);
    if (fd === null) {
      await sleep(
        LOCK_POLL_MIN_MS + Math.floor(Math.random() * (LOCK_POLL_MAX_MS - LOCK_POLL_MIN_MS)),
      );
      const ready = await fastCheck();
      if (ready) return ready;
      continue;
    }

    try {
      const doubleCheck = await fastCheck();
      if (doubleCheck) return doubleCheck;

      spawnDetachedDaemon(hubHome, options);

      while (Date.now() < deadline) {
        const ready = await fastCheck();
        if (ready) return ready;
        await sleep(LOCK_POLL_MIN_MS);
      }
      throw new Error(
        `Timed out waiting for agent-hub daemon in ${hubHome} after ${startTimeoutMs}ms.`,
      );
    } finally {
      releaseLock(fd, lockPath);
    }
  }

  throw new Error(
    `Timed out acquiring agent-hub startup lock in ${hubHome} after ${startTimeoutMs}ms.`,
  );
}
