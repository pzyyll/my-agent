import type { HubMessage } from "@agent-hub/core";

export function formatInboundMessage(message: HubMessage): string {
  const lines: string[] = [
    `[agent-hub ${message.kind}] from ${message.fromName} (${message.fromAgentId})`,
    `thread_id: ${message.threadId}`,
    `message_id: ${message.messageId}`,
    `summary: ${message.summary}`,
  ];
  if (message.files.length > 0) {
    lines.push(`files: ${message.files.join(", ")}`);
  }
  if (message.acceptanceCriteria) {
    lines.push(`acceptance_criteria: ${message.acceptanceCriteria}`);
  }
  lines.push("", message.body, "");
  lines.push(`Reply using hub_reply with thread_id="${message.threadId}".`);
  return lines.join("\n");
}
