import { watchInboxOnce } from "./watch.ts";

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

const workspace = parseArg("--workspace") ?? process.cwd();
const agentId = parseArg("--agent-id");
const hubHome = parseArg("--hub-home");
const daemonEntry = parseArg("--daemon-entry");
const pollIntervalMs = parsePositiveInt(parseArg("--poll-ms"));

const controller = new AbortController();
const abort = () => controller.abort();
process.once("SIGINT", abort);
process.once("SIGTERM", abort);

async function main(): Promise<void> {
  const result = await watchInboxOnce({
    workspace,
    ...(agentId !== undefined ? { agentId } : {}),
    ...(hubHome !== undefined ? { hubHome } : {}),
    ...(daemonEntry !== undefined ? { daemonEntry } : {}),
    ...(pollIntervalMs !== undefined ? { pollIntervalMs } : {}),
    signal: controller.signal,
  });

  if (result.status === "messages") {
    process.stdout.write(`${result.formatted}\n`);
  } else if (result.status === "disconnected") {
    process.stdout.write(`[agent-hub watch] disconnected: ${result.reason}\n`);
  }
  process.exit(0);
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`[agent-hub watch] ${message}\n`);
  process.exit(1);
});
