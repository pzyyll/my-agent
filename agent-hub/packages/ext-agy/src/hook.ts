import { normalizeRoomId, resolveHubHome, type HubMessage } from "@agent-hub/core";
import { checkHealth, HubHttpClient, readHubMetadata } from "@agent-hub/sdk";

const HOOK_HEALTH_TIMEOUT_MS = 150;
const HOOK_REQUEST_TIMEOUT_MS = 1_500;

export interface HookInput {
  hookEventName?: string;
  invocationNum?: number;
  terminationReason?: string;
  continuationActive?: boolean;
  workspacePaths?: string[];
  cwd?: string;
}

export interface HookOutput {
  injectSteps?: Array<{
    systemMessage: {
      systemMessage: string;
    };
  }>;
  decision?: string;
  reason?: string;
}

export interface HandleHookOptions {
  hubHome?: string;
}

function resolveCandidateRooms(input: HookInput): string[] {
  const rawPaths: string[] = [];
  if (Array.isArray(input.workspacePaths)) {
    rawPaths.push(...input.workspacePaths);
  }
  if (input.cwd) {
    rawPaths.push(input.cwd);
  }
  const rooms = new Set<string>();
  for (const rawPath of rawPaths) {
    if (typeof rawPath === "string" && rawPath.trim().length > 0) {
      rooms.add(normalizeRoomId(rawPath));
    }
  }
  return [...rooms];
}

function formatInboxMessages(messages: HubMessage[]): string {
  const sections = messages.map((message) => {
    const lines: string[] = [
      `- [${message.kind}] from ${message.fromName} (${message.fromAgentId})`,
      `  thread_id: ${message.threadId}`,
      `  message_id: ${message.messageId}`,
      `  summary: ${message.summary}`,
    ];
    if (message.files.length > 0) {
      lines.push(`  files: ${message.files.join(", ")}`);
    }
    if (message.acceptanceCriteria) {
      lines.push(`  acceptance_criteria: ${message.acceptanceCriteria}`);
    }
    lines.push(`  body: ${message.body}`);
    return lines.join("\n");
  });

  return [
    `[agent-hub inbox] ${messages.length} unread message(s) received:`,
    "",
    ...sections,
    "",
    "Handle these message(s) and reply via `hub_reply` with the corresponding `thread_id` when a response is expected.",
  ].join("\n");
}

function shouldPoll(input: HookInput): boolean {
  if (input.hookEventName === "PreInvocation") {
    return (input.invocationNum ?? 0) === 0;
  }
  if (input.hookEventName === "Stop") {
    return input.continuationActive !== true && input.terminationReason === "NO_TOOL_CALL";
  }
  return false;
}

export async function handleHookEvent(
  input: HookInput,
  options: HandleHookOptions = {},
): Promise<HookOutput> {
  if (!shouldPoll(input)) {
    return {};
  }

  const rooms = resolveCandidateRooms(input);
  if (rooms.length === 0) {
    return {};
  }

  const hubHome = resolveHubHome(options.hubHome);
  const metadata = readHubMetadata(hubHome);
  if (!metadata) {
    return {};
  }

  const health = await checkHealth(metadata, HOOK_HEALTH_TIMEOUT_MS);
  if (!health) {
    return {};
  }

  const http = new HubHttpClient({
    baseUrl: `http://${metadata.host}:${metadata.port}`,
    token: metadata.token,
  });
  const signal = AbortSignal.timeout(HOOK_REQUEST_TIMEOUT_MS);

  const collected: HubMessage[] = [];
  const seenIds = new Set<string>();

  for (const room of rooms) {
    const agents = await http.listAgents(room, signal);
    const agyAgents = agents.filter(
      (agent) => agent.harness === "agy" && agent.status !== "offline",
    );
    for (const agent of agyAgents) {
      const messages = await http.waitInbox(agent.agentId, {
        unackedOnly: true,
        waitMs: 0,
        signal,
      });
      for (const message of messages) {
        if (seenIds.has(message.messageId)) continue;
        seenIds.add(message.messageId);
        collected.push(message);
      }
    }
  }

  if (collected.length === 0) {
    return {};
  }

  collected.sort((a, b) => a.seq - b.seq);
  for (const message of collected) {
    await http.ackMessage(message.messageId, signal);
  }

  const formatted = formatInboxMessages(collected);
  if (input.hookEventName === "PreInvocation") {
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: formatted,
          },
        },
      ],
    };
  }

  return {
    decision: "continue",
    reason: formatted,
  };
}
