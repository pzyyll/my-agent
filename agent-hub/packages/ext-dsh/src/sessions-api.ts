import type { IncomingMessage, ServerResponse } from "node:http";
import type { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import { HUB_SESSIONS_PATH, type HubPeerSession } from "./sessions.ts";

interface RoutePeer {
  readonly principal?: { readonly kind?: string };
}

interface HubWebServer {
  register(route: {
    kind: "exact";
    path: string;
    auth: "required";
    handler: (request: IncomingMessage, response: ServerResponse, peer?: RoutePeer) => unknown;
  }): () => void;
}

export interface HubSessionsDependencies {
  readonly resolveAgent: (sessionId: string) => Agent | undefined;
  readonly listPeers: (agent: Agent, signal: AbortSignal) => Promise<readonly HubPeerSession[]>;
  readonly signal?: AbortSignal;
}

function isOwnerPeer(peer: RoutePeer | undefined): boolean {
  return peer?.principal?.kind === "owner";
}

function writeJson(response: ServerResponse, status: number, body: unknown): void {
  if (response.writableEnded || response.destroyed) return;
  response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  response.end(`${JSON.stringify(body)}\n`);
}

function requestSignal(response: ServerResponse, lifetime?: AbortSignal): AbortSignal {
  const controller = new AbortController();
  response.once("close", () => controller.abort());
  return lifetime ? AbortSignal.any([controller.signal, lifetime]) : controller.signal;
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** Answer one authenticated list request with the Hub peers visible to the requesting session. */
export async function handleHubSessionsRequest(
  request: IncomingMessage,
  response: ServerResponse,
  dependencies: HubSessionsDependencies,
): Promise<void> {
  if (request.method !== "GET") {
    response.writeHead(405, { allow: "GET" }).end();
    return;
  }
  const sessionId = new URL(request.url ?? "/", "http://127.0.0.1").searchParams.get("session");
  if (!sessionId) {
    writeJson(response, 400, { error: "a session query parameter is required" });
    return;
  }
  const agent = dependencies.resolveAgent(sessionId);
  if (!agent) {
    writeJson(response, 404, { error: "this session is not available" });
    return;
  }
  const signal = requestSignal(response, dependencies.signal);
  try {
    const sessions = await dependencies.listPeers(agent, signal);
    if (!signal.aborted) writeJson(response, 200, { sessions });
  } catch (cause) {
    if (!signal.aborted) writeJson(response, 500, { error: errorMessage(cause) });
  }
}

interface ScopeWithWebServer {
  get?(name: string): unknown;
  webServer?: HubWebServer;
  effect(callback: () => unknown): unknown;
}

/** Register the browser picker route while the desktop/web server is mounted. */
export function registerHubSessionsApi(
  ctx: Context,
  dependencies: Omit<HubSessionsDependencies, "signal">,
): void {
  ctx.inject(["webServer", "connection"], (scope) => {
    const provider = scope as unknown as ScopeWithWebServer;
    const webServer = ((typeof provider.get === "function"
      ? provider.get("webServer")
      : undefined) ?? provider.webServer) as HubWebServer | undefined;
    if (!webServer || typeof webServer.register !== "function") return;
    const dispose = webServer.register({
      kind: "exact",
      path: HUB_SESSIONS_PATH,
      auth: "required",
      handler: (request, response, peer) => {
        if (!isOwnerPeer(peer)) {
          writeJson(response, 403, { error: "owner access required" });
          return;
        }
        return handleHubSessionsRequest(request, response, dependencies);
      },
    });
    provider.effect(() => dispose);
  });
}
