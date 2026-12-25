// The plugin's texts people read: the tools kind's Settings page and the per-session opt-in controls.

import { roamHubPlugin } from "./plugin.ts";

/** The plugin's messages, by key. */
export const messages = roamHubPlugin.messages({
  en: {
    kindTitle: "Agent Hub",
    toolsNote:
      "Connect this session to other harness sessions in the same workspace room through Agent Hub.",
    toolsHidden: "Disabled here: agents here and below get no Agent Hub tools.",
    toolListAgents: "List agents in the room",
    toolSend: "Send a message to another agent",
    toolReply: "Reply in an Agent Hub thread",
    toolRename: "Rename this session in Agent Hub",
    toolWait: "Wait for incoming Agent Hub messages",
    toolBlackboard: "Read or update the room blackboard",
    toolClaim: "List, claim or release files",
    enable: "Connect this session to Agent Hub",
    enableLine: "Allow peers in this workspace room to send messages to this session's main agent.",
    keepListening: "Keep listening when the session is closed",
    keepListeningLine:
      "Stay in the room while the session is closed, so a peer's message can still wake it.",
    ownerOnly: "Only the owner of this Pi can change Agent Hub settings.",
    peerMention: "Agent Hub peer",
    peerGroupTitle: "Agent Hub peers",
  },
});

import { agentTool } from "@earendil-works/pi-roam/v1";
import type { HubMessage } from "./contract.ts";

/** The sender name a peer's message carries as a plugin input. */
export const HUB_AUTHOR_NAME = "Agent Hub";

/** The Roam reply tool's installed name (`HubToolsKind`'s reply verb), named in incoming messages. */
export const HUB_REPLY_TOOL = agentTool(`${roamHubPlugin.name}.tools`, "reply");

/**
 * The text placed in the session's main conversation for Hub message `message`: sender, thread, message id, summary,
 * files, acceptance criteria and body, so the agent can answer in the same thread with the Roam reply tool.
 */
export function formatInboundMessage(message: HubMessage): string {
  const files = message.files.length > 0 ? message.files.join(", ") : "(none)";
  const lines = [
    "[Agent Hub] Incoming message from another agent session",
    `From: ${message.fromName} (${message.fromAgentId})`,
    `Thread: ${message.threadId}`,
    `Message ID: ${message.messageId}`,
    `Kind: ${message.kind}`,
    `Summary: ${message.summary}`,
    `Files: ${files}`,
  ];
  if (message.acceptanceCriteria !== undefined) {
    lines.push(`Acceptance criteria: ${message.acceptanceCriteria}`);
  }
  lines.push("", "Body:", message.body, "");
  lines.push(`Reply with the ${HUB_REPLY_TOOL} tool and thread_id "${message.threadId}".`);
  return lines.join("\n");
}
