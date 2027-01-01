// Event Center on a session's worker: one platform tool for this session's own connection, behind the host tool
// switches kind. The retired management tools stay unregistered; agents manage sources and subscriptions through the
// external Event Center /mcp server. The worker never holds the management credential or the receiver token: each
// tool call asks the server broker, which derives the session from the worker principal.
import { agentTool, defineFacet, invalid } from "@earendil-works/pi-roam/v1";
import { chord } from "@earendil-works/pi-roam/v1/worker";
import { answered, defineTool, switchedTools, switchesTools } from "@earendil-works/pi-roam/v1/worker/harness";
import { EVENT_CENTER_SWITCHES, EventCenterToolsKind, EventConnection, type EventConnectionStatus } from "./contract.ts";

const DESCRIPTION = "Event Center session connection tools. The event_connection tool operates only on the calling session.";
const INSTRUCTIONS =
  "event_connection manages only the calling session's Event Center connection. action status reports whether the " +
  "session is unpaired, active or revoked; action connect exchanges a one-time connection_url link from an Event " +
  "Center administrator for this session's receiver binding; action disconnect removes the local binding and its " +
  "Vault reference without changing Event Center resources. A connection link is a one-time credential: never repeat, " +
  "log or share it. The tool never returns receiver tokens. Editing connections is for the session's editor; " +
  "the host tool switch event_connection turns this tool off.";

function parseArgs(args: unknown): { action: "status" | "connect" | "disconnect"; connection_url?: string } {
  const record = args !== null && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : undefined;
  if (!record) throw invalid("args", "event_connection requires an object");
  for (const key of Object.keys(record)) {
    if (key !== "action" && key !== "connection_url") throw invalid("args", `event_connection does not accept ${key}`);
  }
  const action = record.action;
  if (action !== "status" && action !== "connect" && action !== "disconnect") {
    throw invalid("args", "action must be status, connect or disconnect");
  }
  if (action === "connect") {
    if (typeof record.connection_url !== "string" || record.connection_url.trim().length === 0) {
      throw invalid("args", "connect requires connection_url");
    }
    if (record.connection_url.length > 4096) throw invalid("args", "connection_url is too long");
    return { action, connection_url: record.connection_url };
  }
  if (record.connection_url !== undefined) throw invalid("args", `${action} does not accept connection_url`);
  return { action };
}

function safeStatus(value: unknown): EventConnectionStatus {
  const record = value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const state = record.state;
  if (state !== "unpaired" && state !== "active" && state !== "revoked") throw new Error("event-center: invalid connection status");
  const out: EventConnectionStatus = { state };
  for (const key of ["consumerId", "connectionId", "pairedAt", "name", "legacyConsumerId"] as const) {
    const item = record[key];
    if (typeof item === "string" && item.length > 0) out[key] = item;
  }
  return out;
}

async function forward(action: "status" | "connect" | "disconnect", connectionUrl: string | undefined, context: any) {
  const value = await chord(async (ctx: any) => {
    const remote = await ctx.get(EventConnection, {});
    if (action === "connect") return await remote.connect!({ connectionUrl: connectionUrl! }, ctx);
    if (action === "disconnect") return await remote.disconnect!({}, ctx);
    return await remote.status!({}, ctx);
  }, context);
  return answered(safeStatus(value) as never);
}

export function eventConnectionTools() {
  return [
    defineTool({
      name: agentTool(EventCenterToolsKind.name, "event_connection"),
      description:
        "Manages only the calling session's Event Center connection. action status returns { state: 'unpaired'|'active'|'revoked', consumerId?, connectionId?, pairedAt?, name?, legacyConsumerId? } without credentials. action connect requires connection_url (one-time link from an Event Center admin) and pairs this session; action disconnect removes only the local binding and its Vault reference. Never pass another session and never repeat the link or any token.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["action"],
        properties: {
          action: { type: "string", enum: ["status", "connect", "disconnect"] },
          connection_url: { type: "string", minLength: 1, maxLength: 4096 },
        },
      } as never,
      structuredOutputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["state"],
        properties: {
          state: { type: "string", enum: ["unpaired", "active", "revoked"] },
          consumerId: { type: "string" },
          connectionId: { type: "string" },
          pairedAt: { type: "string" },
          name: { type: "string" },
          legacyConsumerId: { type: "string" },
        },
      } as never,
      scope: "main",
      execute: async (args: unknown, _api: unknown, context: any) => {
        const input = parseArgs(args);
        return forward(input.action, input.connection_url, context);
      },
    }),
  ];
}

export default defineFacet((_host, self) => {
  switchedTools(self, EventCenterToolsKind, eventConnectionTools() as never);
  switchesTools(self, EventCenterToolsKind, {
    description: DESCRIPTION,
    instructions: INSTRUCTIONS,
    names: EVENT_CENTER_SWITCHES,
    seed: "Event Center",
    scope: "main",
  });
});
