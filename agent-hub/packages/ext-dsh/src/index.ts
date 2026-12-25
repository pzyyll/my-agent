import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-agent";
import type { ContextFormed } from "@deepseek-ai/dsh-llm";
import type {} from "@deepseek-ai/dsh-session-projection";
import type {} from "@deepseek-ai/dsh-tools";
import z from "@deepseek-ai/schemastery";
import { DshHubBridge } from "./bridge.ts";
import { registerHubSessionsApi } from "./sessions-api.ts";
import {
  HUB_MENTION_SYSTEM_SECTION,
  HUB_SESSION_MENTION_GUIDANCE,
  selectHubPeerSessions,
} from "./sessions.ts";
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

declare module "@deepseek-ai/dsh-session-projection/types" {
  interface SessionProjectionMap {
    title: string | null;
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

  ctx.inject(["sessionProjections"], (scope) => {
    const readTitle = (agent: Parameters<DshHubBridge["attach"]>[0]): string | undefined => {
      try {
        const snapshot = scope.sessionProjections.getProjections(agent.session, ["title"]);
        const value = snapshot.values.title;
        return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
      } catch {
        return undefined;
      }
    };
    bridge.setTitleReader(readTitle, ctx.agents.list());
    scope.sessionProjections.onChanged((session, key, value) => {
      if (key === "title") {
        bridge.syncTitle(session.id, typeof value === "string" ? value : null);
      }
    });
  });

  const unregisterTools = createDshHubTools(bridge).map((tool) => ctx.tools.register(tool));

  registerHubSessionsApi(ctx, {
    resolveAgent: (sessionId) => ctx.agents.list().find((agent) => agent.session.id === sessionId),
    listPeers: async (agent, signal) => {
      const binding = await bridge.requireBinding(agent);
      const agents = await binding.http.listAgents(binding.room, signal);
      return selectHubPeerSessions(agents);
    },
  });

  ctx.inject(["systemPrompt"], (scope) => {
    const provider = scope as unknown as {
      get?(name: string): unknown;
      systemPrompt?: {
        section(section: {
          readonly name: string;
          readonly order: number;
          readonly text: string;
          readonly interpolate?: boolean;
        }): () => void;
      };
    };
    const systemPrompt = ((typeof provider.get === "function"
      ? provider.get("systemPrompt")
      : undefined) ?? provider.systemPrompt) as
      | {
          section(section: {
            readonly name: string;
            readonly order: number;
            readonly text: string;
            readonly interpolate?: boolean;
          }): () => void;
        }
      | undefined;
    if (!systemPrompt || typeof systemPrompt.section !== "function") return;
    scope.effect(() =>
      systemPrompt.section({
        name: HUB_MENTION_SYSTEM_SECTION,
        order: 700,
        text: HUB_SESSION_MENTION_GUIDANCE,
        interpolate: false,
      }),
    );
  });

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
export {
  formatHubSessionMention,
  HUB_MENTION_SCHEME,
  HUB_MENTION_SYSTEM_SECTION,
  HUB_SESSION_MENTION_GUIDANCE,
  selectHubPeerSessions,
} from "./sessions.ts";
