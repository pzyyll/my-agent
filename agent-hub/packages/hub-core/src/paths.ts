import os from "node:os";
import path from "node:path";

export function resolveHubHome(override?: string): string {
  if (override && override.trim().length > 0) {
    return override;
  }
  const fromEnv = process.env.AGENT_HUB_HOME;
  if (fromEnv && fromEnv.trim().length > 0) {
    return fromEnv;
  }
  return path.join(os.homedir(), ".agent-hub");
}

export function hubMetadataPath(hubHome: string): string {
  return path.join(hubHome, "hub.json");
}

export function hubLockPath(hubHome: string): string {
  return path.join(hubHome, "hub.lock");
}

export function hubDbPath(hubHome: string): string {
  return path.join(hubHome, "hub.db");
}

export function hubLogPath(hubHome: string): string {
  return path.join(hubHome, "hub.log");
}
