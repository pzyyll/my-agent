import { handleHookEvent, type HookInput } from "./hook.ts";

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function main(): Promise<void> {
  const raw = await readStdin();
  if (raw.trim().length === 0) {
    process.stdout.write("{}");
    return;
  }
  const input = JSON.parse(raw) as HookInput;
  const output = await handleHookEvent(input);
  process.stdout.write(JSON.stringify(output));
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`[agent-hub-hook] ${message}\n`);
  process.stdout.write("{}");
  process.exit(0);
});
