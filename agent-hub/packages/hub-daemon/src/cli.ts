import { appendFileSync, mkdirSync } from "node:fs";
import { hubLogPath, resolveHubHome } from "@agent-hub/core";
import { startDaemon } from "./server.ts";

function parseArg(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  if (index === -1) return undefined;
  return process.argv[index + 1];
}

function parsePositiveInt(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

const hubHome = resolveHubHome(parseArg("--home"));
const idleTtlMs = parsePositiveInt(parseArg("--idle-ttl-ms") ?? process.env.AGENT_HUB_IDLE_TTL_MS);
const leaseTtlMs = parsePositiveInt(
  parseArg("--lease-ttl-ms") ?? process.env.AGENT_HUB_LEASE_TTL_MS,
);

function logLine(message: string): void {
  try {
    mkdirSync(hubHome, { recursive: true });
    appendFileSync(hubLogPath(hubHome), `[${new Date().toISOString()}] ${message}\n`, "utf8");
  } catch {
    // Logging must never crash daemon teardown.
  }
}

async function main(): Promise<void> {
  const daemon = await startDaemon({
    hubHome,
    writeMetadata: true,
    ...(idleTtlMs !== undefined ? { idleTtlMs } : {}),
    ...(leaseTtlMs !== undefined ? { leaseTtlMs } : {}),
  });
  logLine(`daemon started pid=${process.pid} url=${daemon.baseUrl}`);

  const shutdown = async (signal: string) => {
    logLine(`daemon shutting down signal=${signal}`);
    await daemon.close();
    process.exit(0);
  };

  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((error) => {
  const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
  logLine(`daemon fatal error: ${message}`);
  process.stderr.write(`${message}\n`);
  process.exit(1);
});
