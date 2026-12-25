import type { HubMessage } from "@agent-hub/core";

export function formatInboxMessages(messages: HubMessage[]): string {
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
