import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { HarnessKindSchema } from "@agent-hub/core";
import { createHubMcpServer } from "./index.ts";

function parseArg(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  if (index === -1) return undefined;
  return process.argv[index + 1];
}

const rawHarness = parseArg("--harness") ?? process.env.AGENT_HUB_HARNESS ?? "custom";
const harness = HarnessKindSchema.parse(rawHarness);
const name = parseArg("--name") ?? process.env.AGENT_HUB_NAME;
const defaultCwd = parseArg("--cwd") ?? process.env.AGENT_HUB_CWD;
const hubHome = parseArg("--hub-home") ?? process.env.AGENT_HUB_HOME;
const daemonEntry = parseArg("--daemon-entry") ?? process.env.AGENT_HUB_DAEMON_ENTRY;

async function main(): Promise<void> {
  const hubMcp = createHubMcpServer({
    harness,
    ...(name !== undefined ? { name } : {}),
    ...(defaultCwd !== undefined ? { defaultCwd } : {}),
    ...(hubHome !== undefined ? { hubHome } : {}),
    ...(daemonEntry !== undefined ? { daemonEntry } : {}),
  });

  const transport = new StdioServerTransport();
  await hubMcp.server.connect(transport);

  if (defaultCwd) {
    hubMcp.connectDefaultRoom().catch((error) => {
      const msg = error instanceof Error ? error.message : String(error);
      process.stderr.write(`[agent-hub-mcp] initial room connect deferred: ${msg}\n`);
    });
  }

  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    await hubMcp.close();
    process.exit(0);
  };

  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
  process.stdin.once("end", () => void shutdown());
}

main().catch((error) => {
  const msg = error instanceof Error ? (error.stack ?? error.message) : String(error);
  process.stderr.write(`${msg}\n`);
  process.exit(1);
});
