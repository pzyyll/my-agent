import { defineFacet } from "@earendil-works/pi-roam/v1";
// Event Center tools on a session's worker: native per-tool switches (main scope only). Each tool calls the server
// admin broker through chord; the worker never sees the management API key or GitHub token.
import { agentTool, arr, bool, forbidden, int, obj, oneOf, opt, str, unknown, until } from "@earendil-works/pi-roam/v1";
import { chord } from "@earendil-works/pi-roam/v1/worker";
import { againWhen, answered, defineTool, managedPart, switchesTools, thingHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { MANAGE, switchOf } from "@earendil-works/pi-roam/v1/harness";
import { EVENT_CENTER_SWITCHES, EventCenterAdmin, EventCenterToolsKind } from "./contract.ts";

const DESCRIPTION = "Event Center: subscribe agents to external GitHub and webhook events and manage local subscriptions.";
const INSTRUCTIONS =
  "Tools: watch_github_repository sets up a GitHub webhook and this session's subscription in one call (pass filter " +
  "to choose the subscription filter); watch_github_releases adds a release watcher and subscribes this session. " +
  "set_subscription_conditions replaces the conditions of one subscription owned by this session (pass [] to clear); " +
  "set_subscription_rules replaces its types and conditions with event rules (one event type per rule, optional conditions). Both share the subscribe switch. " +
  "The Event Center consumer is provisioned automatically for this session; deliveries reuse the server's single " +
  "Event Center API key with that consumer id. Every tool can be switched off in native settings.";

const CONDITIONS_TOOL = "set_subscription_conditions";
const RULES_TOOL = "set_subscription_rules";

// set_subscription_conditions and set_subscription_rules change the same subscription scope as subscribe, so the
// native subscribe switch covers all three tools. This mirrors Pi Roam's switchedTools with that one shared switch.
function switchForTool(toolName: string): string {
  return toolName === agentTool(EventCenterToolsKind.name, CONDITIONS_TOOL) || toolName === agentTool(EventCenterToolsKind.name, RULES_TOOL)
    ? "subscribe"
    : switchOf(toolName);
}

function withUseTick(ref: any, tick: string): any {
  return ref?.granted?.has(tick) === true ? ref : undefined;
}

async function waitForSettled(held: any, context: any): Promise<void> {
  try {
    await until(held.ref.state, (now: any) => now.kind !== "loading", context);
  } catch {
    context.abortSignal?.throwIfAborted();
  }
}

function guardedBySwitch(tool: any, held: any, inEffect: (thing: any) => boolean): any {
  const name = switchForTool(tool.name);
  return {
    ...tool,
    execute: async (args: any, api: any, context: any) => {
      if (held.ref.state.value.kind === "loading") await waitForSettled(held, context);
      if (!inEffect(held.thing)) throw forbidden(`${tool.name} comes from tool switches no longer in effect`);
      const use = held.ref.state.value.kind === "live" ? withUseTick(held.ref, "use") : undefined;
      if (use === undefined) throw forbidden(`${tool.name} is no longer given here`);
      if (use.disabled.value.includes(name)) throw forbidden(`${tool.name} is switched off here`);
      return tool.execute(args, api, context);
    },
  };
}

function switchedEventCenterTools(self: any, Kind: typeof EventCenterToolsKind, tools: readonly any[]): void {
  let nearestNow: any;
  const inEffect = (thing: any) => thing === nearestNow;
  thingHarness(self, Kind, (things: readonly any[]) => {
    const nearest = things.at(-1);
    nearestNow = nearest?.thing;
    const use = nearest === undefined ? undefined : withUseTick(nearest.ref, "use");
    if (nearest === undefined || use === undefined) return {};
    const off: readonly string[] = use.disabled.value;
    return {
      tools: tools
        .filter((tool) => !off.includes(switchForTool(tool.name)))
        .map((tool) => guardedBySwitch(tool, nearest, inEffect)),
      ...managedPart(off),
      again: againWhen([use.disabled], (now: readonly string[]) => [...new Set([...tools.map((tool) => switchForTool(tool.name)), MANAGE])].filter((name) => now.includes(name)).join(",")),
    };
  });
}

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
      description: "Watches a GitHub repository (owner/name) for new issues and pull request activity (all pull request actions, including future actions). Automatically creates or reuses the Event Center source, registers or verifies the GitHub webhook, and subscribes this session to receive events. Pass filter to choose a different subscription filter, such as event rules; GitHub registration defaults stay unchanged. No ids or approvals are needed.",
      parameters: obj({
        repository: str({ min: 1 }),
        name: opt(str()),
        register: opt(bool()),
        registerEvents: opt(arr(str())),
        filter: opt(unknown()),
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
      name: agentTool(EventCenterToolsKind.name, "set_subscription_conditions"),
      description: "Replaces the summary conditions of one subscription without event rules owned by this session. Pass an explicit conditions array of { field, operator: \"in\", values } objects; pass [] to clear conditions. Keeps event types, excluded actors and scope unchanged. Rejects subscriptions that use event rules. Conditions apply to the whole subscription; a condition on a field missing from an event excludes it.",
      parameters: obj({ subscription_id: str(), conditions: arr(unknown()) }),
      structuredOutputSchema: unknown(),
      scope: "main",
      execute: async ({ subscription_id, conditions }, _api, context) => forward("setSubscriptionConditions", { subscription_id, conditions }, context),
    }),
    defineTool({
      name: agentTool(EventCenterToolsKind.name, "set_subscription_rules"),
      description: "Replaces the event types and conditions of one subscription owned by this session with event rules (1-64 rules). Each rule has one non-empty type and optional conditions; rules are ORed, conditions within a rule are ANDed, and multiple rules can use the same type with different conditions. Keeps excluded actors, scope and enabled state unchanged.",
      parameters: obj({ subscription_id: str(), rules: arr(unknown()) }),
      structuredOutputSchema: unknown(),
      scope: "main",
      execute: async ({ subscription_id, rules }, _api, context) => forward("setSubscriptionRules", { subscription_id, rules }, context),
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
  switchedEventCenterTools(self, EventCenterToolsKind, eventCenterTools());
  switchesTools(self, EventCenterToolsKind, {
    description: DESCRIPTION,
    instructions: INSTRUCTIONS,
    names: EVENT_CENTER_SWITCHES,
    seed: "Event Center",
    scope: "main",
  });
});
