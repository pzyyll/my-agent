import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-agent";
import type { ContextFormed } from "@deepseek-ai/dsh-llm";
import type {} from "@deepseek-ai/dsh-tools";
import z from "@deepseek-ai/schemastery";
import { DshHubBridge } from "./bridge.ts";
import { createDshHubTools } from "./tools.ts";

declare module "@deepseek-ai/dsh-llm" {
  interface MessageSourceMap {
    "agent-hub": {
      kind: "agent-hub";
      messageId: string;
      threadId: string;
      fromAgentId: string;
      fromName: string;
    } & ContextFormed;
  }
}

export const name = "agent-hub";
export const inject = ["agents", "tools"];

export interface Config {
  hubHome?: string;
  daemonEntry?: string;
  agentName?: string;
}

export const Config: z<Config> = z.object({
  hubHome: z.string(),
  daemonEntry: z.string(),
  agentName: z.string(),
});

export function apply(ctx: Context, config: Config = {}): void {
  const warn = (message: string) => ctx.logger.warn(message);
  const bridge = new DshHubBridge({
    ...(config.hubHome !== undefined ? { hubHome: config.hubHome } : {}),
    ...(config.daemonEntry !== undefined ? { daemonEntry: config.daemonEntry } : {}),
    ...(config.agentName !== undefined ? { agentName: config.agentName } : {}),
    warn,
  });

  const attachSafe = (agent: Parameters<DshHubBridge["attach"]>[0]) => {
    bridge.attach(agent).catch((error) => {
      const msg = error instanceof Error ? error.message : String(error);
      warn(`${name}: failed to attach agent ${agent.id}: ${msg}`);
    });
  };

  for (const agent of ctx.agents.list()) {
    attachSafe(agent);
  }

  ctx.on("agent/created", ({ agent }) => {
    attachSafe(agent);
  });

  ctx.on("agent/disposed", ({ agent }) => {
    bridge.detach(agent.id).catch((error) => {
      const msg = error instanceof Error ? error.message : String(error);
      warn(`${name}: failed to detach agent ${agent.id}: ${msg}`);
    });
  });

  ctx.on("agent/status", ({ agent, status }) => {
    bridge.syncStatus(agent, status);
  });

  const unregisterTools = createDshHubTools(bridge).map((tool) => ctx.tools.register(tool));

  ctx.effect(() => () => {
    for (const unregister of unregisterTools) {
      unregister();
    }
    return bridge.dispose();
  });
}

export { DshHubBridge } from "./bridge.ts";
export { formatInboundMessage } from "./format.ts";
export { createDshHubTools } from "./tools.ts";
