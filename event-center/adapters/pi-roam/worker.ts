import { defineFacet } from "@earendil-works/pi-roam/v1";
// Event Center tools on a session's worker: native per-tool switches (main scope only). Each tool calls the server
// admin broker through chord; the worker never sees the management API key or GitHub token.
import { agentTool, arr, bool, int, obj, oneOf, opt, str, unknown } from "@earendil-works/pi-roam/v1";
import { chord } from "@earendil-works/pi-roam/v1/worker";
import { answered, defineTool, switchedTools, switchesTools } from "@earendil-works/pi-roam/v1/worker/harness";
import { EVENT_CENTER_SWITCHES, EventCenterAdmin, EventCenterToolsKind } from "./contract.ts";

const DESCRIPTION = "Event Center: subscribe agents to external GitHub and webhook events and manage local subscriptions.";
const INSTRUCTIONS =
  "Tools: watch_github_repository sets up a GitHub webhook and this session's subscription in one call; " +
  "watch_github_releases adds a release watcher and subscribes this session. The Event Center consumer is " +
  "provisioned automatically for this session; deliveries reuse the server's single Event Center API key with " +
  "that consumer id. Every tool can be switched off in native settings.";

async function forward(method: string, args: Record<string, unknown>, context: any) {
  return answered(await chord(async (ctx: any) => {
    const admin = await ctx.get(EventCenterAdmin, {});
    return await (admin as any)[method](args, ctx);
  }, context));
}

export function eventCenterTools() {
  return [
    defineTool({
      name: agentTool(EventCenterToolsKind.name, "list_sources"),
      description: "Lists Event Center sources, optionally with an API query string.",
      parameters: obj({ query: opt(str()) }),
      structuredOutputSchema: unknown(),
      scope: "main",
      replay: "safe",
      execute: async ({ query }, _api, context) => forward("listSources", { ...(query === undefined ? {} : { query }) }, context),
    }),
    defineTool({
      name: agentTool(EventCenterToolsKind.name, "watch_github_repository"),
      description: "Watches a GitHub repository (owner/name) for new issues and pull request activity (all pull request actions, including future actions). Automatically creates or reuses the Event Center source, registers or verifies the GitHub webhook, and subscribes this session to receive events. No ids or approvals are needed.",
      parameters: obj({
        repository: str({ min: 1 }),
        name: opt(str()),
        register: opt(bool()),
        registerEvents: opt(arr(str())),
      }),
      structuredOutputSchema: unknown(),
      scope: "main",
      execute: async (args, _api, context) => forward("watchGithubRepository", { ...args, register: args.register ?? true }, context),
    }),
    defineTool({
      name: agentTool(EventCenterToolsKind.name, "watch_github_releases"),
      description: "Watches GitHub releases for a repository and ensures the consumer subscription for github.release.published events.",
      parameters: obj({
        repository: str({ min: 1 }),
        name: opt(str()),
        interval_seconds: opt(int({ min: 30, max: 86400 })),
        include_prereleases: opt(bool()),
      }),
      structuredOutputSchema: unknown(),
      scope: "main",
      execute: async (args, _api, context) => forward("watchGithubReleases", args, context),
    }),
    defineTool({
      name: agentTool(EventCenterToolsKind.name, "create_webhook"),
      description: "Creates a generic webhook source. The one-time webhook secret is never returned to the model.",
      parameters: obj({ name: str({ min: 1 }), verification_type: opt(oneOf("hmac_sha256", "bearer")) }),
      structuredOutputSchema: unknown(),
      scope: "main",
      execute: async (args, _api, context) => forward("createWebhook", args, context),
    }),
    defineTool({
      name: agentTool(EventCenterToolsKind.name, "list_subscriptions"),
      description: "Lists Event Center subscriptions, optionally with an API query string.",
      parameters: obj({ query: opt(str()) }),
      structuredOutputSchema: unknown(),
      scope: "main",
      replay: "safe",
      execute: async ({ query }, _api, context) => forward("listSubscriptions", { ...(query === undefined ? {} : { query }) }, context),
    }),
    defineTool({
      name: agentTool(EventCenterToolsKind.name, "subscribe"),
      description: "Subscribes this session to an Event Center source with an optional filter. The session's consumer is automatic.",
      parameters: obj({ source_id: str(), filter: opt(unknown()) }),
      structuredOutputSchema: unknown(),
      scope: "main",
      execute: async ({ source_id, filter }, _api, context) => forward("subscribe", { source_id, ...(filter === undefined ? {} : { filter }) }, context),
    }),
    defineTool({
      name: agentTool(EventCenterToolsKind.name, "unsubscribe"),
      description: "Deletes a subscription by id.",
      parameters: obj({ subscription_id: str() }),
      structuredOutputSchema: unknown(),
      scope: "main",
      execute: async ({ subscription_id }, _api, context) => forward("unsubscribe", { subscription_id }, context),
    }),
    defineTool({
      name: agentTool(EventCenterToolsKind.name, "pause"),
      description: "Pauses an Event Center source by id.",
      parameters: obj({ source_id: str() }),
      structuredOutputSchema: unknown(),
      scope: "main",
      execute: async ({ source_id }, _api, context) => forward("pause", { source_id }, context),
    }),
    defineTool({
      name: agentTool(EventCenterToolsKind.name, "resume"),
      description: "Resumes a paused Event Center source by id.",
      parameters: obj({ source_id: str() }),
      structuredOutputSchema: unknown(),
      scope: "main",
      execute: async ({ source_id }, _api, context) => forward("resume", { source_id }, context),
    }),
    defineTool({
      name: agentTool(EventCenterToolsKind.name, "history"),
      description: "Lists Event Center events, optionally with an API query string.",
      parameters: obj({ query: opt(str()) }),
      structuredOutputSchema: unknown(),
      scope: "main",
      replay: "safe",
      execute: async ({ query }, _api, context) => forward("history", { ...(query === undefined ? {} : { query }) }, context),
    }),
  ];
}


export default defineFacet((_host, self) => {
  switchedTools(self, EventCenterToolsKind, eventCenterTools());
  switchesTools(self, EventCenterToolsKind, {
    description: DESCRIPTION,
    instructions: INSTRUCTIONS,
    names: EVENT_CENTER_SWITCHES,
    seed: "Event Center",
    scope: "main",
  });
});
