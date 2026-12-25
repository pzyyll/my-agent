import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import {
  ClaimFilesRequestSchema,
  DEFAULT_IDLE_TTL_MS,
  DEFAULT_LEASE_TTL_MS,
  HUB_PROTOCOL_VERSION,
  HUB_WS_CAPABILITY_MULTIPLEX,
  HeartbeatRequestSchema,
  PatchBlackboardRequestSchema,
  RegisterAgentRequestSchema,
  ReleaseFilesRequestSchema,
  SendMessageRequestSchema,
  UpdateAgentRequestSchema,
  WsClientFrameSchema,
  hubDbPath,
  hubMetadataPath,
  resolveHubHome,
  type HubMetadata,
  type WsServerFrame,
} from "@agent-hub/core";
import { ZodError } from "zod";
import { HubError } from "./errors.ts";
import { HubService, type PushSink } from "./hub-service.ts";
import { HubStore } from "./store.ts";

const WS_AUTH_TIMEOUT_MS = 5_000;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_WAIT_MS = 60_000;

export interface StartDaemonOptions {
  hubHome?: string;
  host?: string;
  port?: number;
  token?: string;
  idleTtlMs?: number;
  leaseTtlMs?: number;
  writeMetadata?: boolean;
}

export interface DaemonHandle {
  readonly hubHome: string;
  readonly host: string;
  readonly port: number;
  readonly token: string;
  readonly baseUrl: string;
  readonly wsUrl: string;
  readonly service: HubService;
  close(): Promise<void>;
}

function tokensEqual(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(text, "utf8"),
  });
  res.end(text);
}

function sendError(res: ServerResponse, error: unknown): void {
  if (error instanceof HubError) {
    sendJson(res, error.status, error.toJSON());
    return;
  }
  if (error instanceof ZodError) {
    sendJson(res, 400, {
      error: {
        code: "INVALID_REQUEST",
        message: error.issues
          .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
          .join("; "),
      },
    });
    return;
  }
  const message = error instanceof Error ? error.message : String(error);
  sendJson(res, 500, {
    error: { code: "INTERNAL_ERROR", message },
  });
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new HubError("INVALID_REQUEST", 413, "Request body exceeds maximum size.");
    }
    chunks.push(buf);
  }
  if (total === 0) return {};
  const text = Buffer.concat(chunks).toString("utf8");
  try {
    return JSON.parse(text);
  } catch {
    throw new HubError("INVALID_REQUEST", 400, "Invalid JSON request body.");
  }
}

function requireAuth(req: IncomingMessage, token: string): void {
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) {
    throw new HubError("UNAUTHORIZED", 401, "Missing Bearer authorization token.");
  }
  const provided = header.slice("Bearer ".length).trim();
  if (!tokensEqual(provided, token)) {
    throw new HubError("UNAUTHORIZED", 401, "Invalid authorization token.");
  }
}

function sendWs(ws: WebSocket, frame: WsServerFrame): void {
  if (ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify(frame));
  }
}

function writeMetadataAtomic(hubHome: string, metadata: HubMetadata): void {
  mkdirSync(hubHome, { recursive: true });
  const target = hubMetadataPath(hubHome);
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, JSON.stringify(metadata, null, 2), "utf8");
  renameSync(tmp, target);
}

function removeOwnMetadata(hubHome: string, token: string): void {
  const target = hubMetadataPath(hubHome);
  try {
    const raw = readFileSync(target, "utf8");
    const parsed = JSON.parse(raw) as Partial<HubMetadata>;
    if (parsed.token === token) {
      rmSync(target, { force: true });
    }
  } catch {
    // Ignore missing or concurrently replaced metadata file.
  }
}

export async function startDaemon(options: StartDaemonOptions = {}): Promise<DaemonHandle> {
  const hubHome = resolveHubHome(options.hubHome);
  const host = options.host ?? "127.0.0.1";
  const requestedPort = options.port ?? 0;
  const token = options.token ?? randomBytes(32).toString("hex");
  const idleTtlMs = options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;
  const leaseTtlMs = options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
  const writeMetadata = options.writeMetadata ?? true;
  const startedAtMs = Date.now();

  mkdirSync(hubHome, { recursive: true });
  const store = new HubStore(hubDbPath(hubHome));
  const service = new HubService({ store, leaseTtlMs });
  const sockets = new Set<WebSocket>();

  let closing = false;
  let closePromise: Promise<void> | undefined;
  let idleSince: number | null = Date.now();

  const requestShutdown = (): Promise<void> => {
    if (closePromise) return closePromise;
    closing = true;
    closePromise = (async () => {
      clearInterval(idleTimer);
      for (const ws of sockets) {
        try {
          ws.close(1001, "Hub shutting down");
        } catch {
          // Best-effort close.
        }
      }
      await new Promise<void>((resolve) => {
        wss.close(() => resolve());
      });
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      store.close();
      if (writeMetadata) {
        removeOwnMetadata(hubHome, token);
      }
    })();
    return closePromise;
  };

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", `http://${host}`);
      const method = req.method ?? "GET";

      requireAuth(req, token);

      if (method === "GET" && url.pathname === "/health") {
        sendJson(res, 200, {
          ok: true,
          protocolVersion: HUB_PROTOCOL_VERSION,
          pid: process.pid,
          onlineAgents: service.onlineAgentCount(),
          uptimeMs: Math.max(0, Date.now() - startedAtMs),
        });
        return;
      }

      if (method === "POST" && url.pathname === "/v1/admin/shutdown") {
        sendJson(res, 200, { ok: true });
        setImmediate(() => {
          void requestShutdown();
        });
        return;
      }

      if (method === "POST" && url.pathname === "/v1/agents/register") {
        const body = RegisterAgentRequestSchema.parse(await readJsonBody(req));
        const agent = service.registerAgent(body);
        idleSince = null;
        sendJson(res, 200, { agent });
        return;
      }

      const heartbeatMatch = /^\/v1\/agents\/([^/]+)\/heartbeat$/.exec(url.pathname);
      if (method === "POST" && heartbeatMatch) {
        const agentId = decodeURIComponent(heartbeatMatch[1]!);
        const body = HeartbeatRequestSchema.parse(await readJsonBody(req));
        const agent = service.heartbeat(agentId, body.status);
        idleSince = null;
        sendJson(res, 200, { agent });
        return;
      }

      const updateAgentMatch = /^\/v1\/agents\/([^/]+)$/.exec(url.pathname);
      if (method === "PATCH" && updateAgentMatch) {
        const agentId = decodeURIComponent(updateAgentMatch[1]!);
        const body = UpdateAgentRequestSchema.parse(await readJsonBody(req));
        const agent = service.updateAgent(agentId, body);
        sendJson(res, 200, { agent });
        return;
      }

      const deleteAgentMatch = /^\/v1\/agents\/([^/]+)$/.exec(url.pathname);
      if (method === "DELETE" && deleteAgentMatch) {
        const agentId = decodeURIComponent(deleteAgentMatch[1]!);
        service.unregisterAgent(agentId);
        sendJson(res, 200, { ok: true });
        return;
      }

      if (method === "GET" && url.pathname === "/v1/rooms/agents") {
        const room = url.searchParams.get("room");
        if (!room) {
          throw new HubError("INVALID_REQUEST", 400, "Missing required query param: room");
        }
        sendJson(res, 200, { agents: service.listRoomAgents(room) });
        return;
      }

      if (method === "POST" && url.pathname === "/v1/messages") {
        const body = SendMessageRequestSchema.parse(await readJsonBody(req));
        const message = service.sendMessage(body);
        idleSince = null;
        sendJson(res, 201, { message });
        return;
      }

      const inboxMatch = /^\/v1\/agents\/([^/]+)\/inbox$/.exec(url.pathname);
      if (method === "GET" && inboxMatch) {
        const agentId = decodeURIComponent(inboxMatch[1]!);
        service.heartbeat(agentId);
        const afterSeqRaw = url.searchParams.get("after_seq");
        const afterSeq = afterSeqRaw !== null ? Number(afterSeqRaw) : undefined;
        const threadId = url.searchParams.get("thread_id") ?? undefined;
        const waitMsRaw = url.searchParams.get("wait_ms");
        const waitMs =
          waitMsRaw !== null ? Math.min(Math.max(0, Number(waitMsRaw)), DEFAULT_MAX_WAIT_MS) : 0;
        const unackedOnly = url.searchParams.get("unacked_only") === "true";

        if (afterSeq !== undefined && (!Number.isInteger(afterSeq) || afterSeq < 0)) {
          throw new HubError("INVALID_REQUEST", 400, "after_seq must be a non-negative integer.");
        }
        if (Number.isNaN(waitMs)) {
          throw new HubError("INVALID_REQUEST", 400, "wait_ms must be a number.");
        }

        const abortController = new AbortController();
        res.once("close", () => {
          if (!res.writableEnded) abortController.abort();
        });

        const messages = await service.waitForInbox(agentId, {
          ...(afterSeq !== undefined ? { afterSeq } : {}),
          ...(threadId !== undefined ? { threadId } : {}),
          ...(unackedOnly ? { unackedOnly: true } : {}),
          waitMs,
          signal: abortController.signal,
        });
        if (!res.writableEnded) {
          sendJson(res, 200, { messages });
        }
        return;
      }

      const ackMatch = /^\/v1\/messages\/([^/]+)\/ack$/.exec(url.pathname);
      if (method === "POST" && ackMatch) {
        const messageId = decodeURIComponent(ackMatch[1]!);
        const message = service.ackMessage(messageId);
        sendJson(res, 200, { message });
        return;
      }

      const threadMatch = /^\/v1\/threads\/([^/]+)$/.exec(url.pathname);
      if (method === "GET" && threadMatch) {
        const threadId = decodeURIComponent(threadMatch[1]!);
        sendJson(res, 200, { thread: service.getThread(threadId) });
        return;
      }

      if (method === "GET" && url.pathname === "/v1/rooms/blackboard") {
        const room = url.searchParams.get("room");
        if (!room) {
          throw new HubError("INVALID_REQUEST", 400, "Missing required query param: room");
        }
        sendJson(res, 200, { blackboard: service.getBlackboard(room) });
        return;
      }

      if (method === "PATCH" && url.pathname === "/v1/rooms/blackboard") {
        const body = PatchBlackboardRequestSchema.parse(await readJsonBody(req));
        sendJson(res, 200, { blackboard: service.patchBlackboard(body) });
        return;
      }

      if (method === "GET" && url.pathname === "/v1/rooms/claims") {
        const room = url.searchParams.get("room");
        if (!room) {
          throw new HubError("INVALID_REQUEST", 400, "Missing required query param: room");
        }
        sendJson(res, 200, { claims: service.listClaims(room) });
        return;
      }

      if (method === "POST" && url.pathname === "/v1/rooms/claims") {
        const body = ClaimFilesRequestSchema.parse(await readJsonBody(req));
        sendJson(res, 200, { claims: service.claimFiles(body) });
        return;
      }

      if (method === "DELETE" && url.pathname === "/v1/rooms/claims") {
        const body = ReleaseFilesRequestSchema.parse(await readJsonBody(req));
        sendJson(res, 200, { claims: service.releaseFiles(body) });
        return;
      }

      sendJson(res, 404, {
        error: { code: "INVALID_REQUEST", message: `Unknown route: ${method} ${url.pathname}` },
      });
    } catch (error) {
      sendError(res, error);
    }
  });

  const wss = new WebSocketServer({ noServer: true });

  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", `http://${host}`);
    if (url.pathname !== "/v1/ws") {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  });

  wss.on("connection", (ws) => {
    sockets.add(ws);
    let authenticated = false;
    let multiplex = false;
    const owned = new Map<string, PushSink>();

    const send = (frame: WsServerFrame) => sendWs(ws, frame);
    const sinkFor = (agentId: string): PushSink => ({
      deliver: (message) => send({ type: "message.deliver", agentId, message }),
      presence: (event) => send({ type: "presence.update", agentId, event }),
      threadHalted: (event) => send({ type: "thread.halted", agentId, event }),
    });
    const agentFor = (requested: string | undefined): string | undefined => {
      if (requested !== undefined) {
        if (!owned.has(requested)) {
          throw new HubError(
            "AGENT_NOT_FOUND",
            404,
            `Agent "${requested}" is not registered on this connection.`,
          );
        }
        return requested;
      }
      if (owned.size === 1) return [...owned.keys()][0];
      if (owned.size === 0 && !multiplex) return undefined;
      throw new HubError(
        "INVALID_REQUEST",
        400,
        "agentId is required on a multiplexed WebSocket connection.",
      );
    };
    const authOk = () => ({
      type: "auth.ok" as const,
      protocolVersion: HUB_PROTOCOL_VERSION,
      ...(multiplex ? { capabilities: [HUB_WS_CAPABILITY_MULTIPLEX] } : {}),
    });

    const authTimer = setTimeout(() => {
      if (!authenticated) {
        send({ type: "auth.error", message: "Authentication timeout" });
        ws.close(4001, "Authentication timeout");
      }
    }, WS_AUTH_TIMEOUT_MS);

    ws.on("message", (rawData) => {
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(String(rawData));
      } catch {
        send({
          type: "message.error",
          code: "INVALID_REQUEST",
          message: "Invalid JSON frame.",
        });
        return;
      }

      const frameResult = WsClientFrameSchema.safeParse(parsedJson);
      if (!frameResult.success) {
        send({
          type: "message.error",
          code: "INVALID_REQUEST",
          message: frameResult.error.issues.map((i) => i.message).join("; "),
        });
        return;
      }
      const frame = frameResult.data;

      if (!authenticated) {
        if (frame.type !== "auth" || !tokensEqual(frame.token, token)) {
          send({ type: "auth.error", message: "Invalid authorization token" });
          ws.close(4001, "Unauthorized");
          return;
        }
        authenticated = true;
        multiplex = frame.capabilities?.includes(HUB_WS_CAPABILITY_MULTIPLEX) === true;
        clearTimeout(authTimer);
        send(authOk());
        return;
      }

      try {
        switch (frame.type) {
          case "auth":
            send(authOk());
            break;
          case "ping":
            send({
              type: "pong",
              ...(frame.ts !== undefined ? { ts: frame.ts } : {}),
            });
            break;
          case "register": {
            if (!multiplex) {
              for (const [agentId, sink] of owned) service.detachPushSink(agentId, sink);
              owned.clear();
            } else if (frame.payload.agentId !== undefined) {
              const previous = owned.get(frame.payload.agentId);
              if (previous !== undefined) {
                service.detachPushSink(frame.payload.agentId, previous);
                owned.delete(frame.payload.agentId);
              }
            }
            const agent = service.registerAgent(frame.payload);
            const sink = sinkFor(agent.agentId);
            owned.set(agent.agentId, sink);
            idleSince = null;
            send({
              type: "registered",
              ...(frame.requestId !== undefined ? { requestId: frame.requestId } : {}),
              agent,
            });
            service.attachPushSink(agent.agentId, sink);
            break;
          }
          case "unregister": {
            const sink = owned.get(frame.agentId);
            if (sink !== undefined) {
              service.detachPushSink(frame.agentId, sink);
              owned.delete(frame.agentId);
              idleSince = null;
            }
            send({
              type: "unregistered",
              ...(frame.requestId !== undefined ? { requestId: frame.requestId } : {}),
              agentId: frame.agentId,
            });
            break;
          }
          case "update": {
            const agentId = agentFor(frame.agentId);
            if (agentId !== undefined) {
              const agent = service.updateAgent(agentId, frame.payload);
              send({ type: "agent.updated", agent });
            }
            break;
          }
          case "status": {
            const agentId = agentFor(frame.agentId);
            if (agentId !== undefined) {
              service.heartbeat(agentId, frame.status);
              idleSince = null;
            }
            break;
          }
          case "send": {
            try {
              const senderId = agentFor(
                frame.agentId ?? (multiplex ? undefined : frame.payload.fromAgentId),
              );
              if (senderId === undefined || frame.payload.fromAgentId !== senderId) {
                throw new HubError(
                  "INVALID_REQUEST",
                  400,
                  "fromAgentId must match the sending connection's agent.",
                );
              }
              const message = service.sendMessage(frame.payload);
              idleSince = null;
              send({
                type: "message.sent",
                ...(frame.requestId !== undefined ? { requestId: frame.requestId } : {}),
                message,
              });
            } catch (error) {
              if (error instanceof HubError) {
                send({
                  type: "message.error",
                  ...(frame.requestId !== undefined ? { requestId: frame.requestId } : {}),
                  code: error.code,
                  message: error.message,
                  ...(error.details !== undefined ? { details: error.details } : {}),
                });
              } else {
                send({
                  type: "message.error",
                  ...(frame.requestId !== undefined ? { requestId: frame.requestId } : {}),
                  code: "INTERNAL_ERROR",
                  message: error instanceof Error ? error.message : String(error),
                });
              }
            }
            break;
          }
          case "ack": {
            const agentId = agentFor(frame.agentId);
            if (agentId !== undefined || !multiplex) service.ackMessage(frame.messageId);
            break;
          }
        }
      } catch (error) {
        send({
          type: "message.error",
          code: error instanceof HubError ? error.code : "INTERNAL_ERROR",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    });

    ws.on("close", () => {
      clearTimeout(authTimer);
      sockets.delete(ws);
      if (!closing) {
        for (const [agentId, sink] of owned) service.detachPushSink(agentId, sink);
      }
      owned.clear();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, host, () => resolve());
  });

  const addr = server.address() as AddressInfo;
  const port = addr.port;
  const baseUrl = `http://${host}:${port}`;
  const wsUrl = `ws://${host}:${port}/v1/ws`;

  if (writeMetadata) {
    writeMetadataAtomic(hubHome, {
      pid: process.pid,
      host,
      port,
      token,
      protocolVersion: HUB_PROTOCOL_VERSION,
      startedAt: new Date(startedAtMs).toISOString(),
    });
  }

  const idleCheckIntervalMs = Math.min(Math.max(Math.floor(idleTtlMs / 4), 25), 10_000);
  const idleTimer = setInterval(() => {
    if (closing) return;
    if (service.hasActiveWork()) {
      idleSince = null;
      return;
    }
    idleSince ??= Date.now();
    if (Date.now() - idleSince >= idleTtlMs) {
      void requestShutdown();
    }
  }, idleCheckIntervalMs);
  idleTimer.unref();

  return {
    hubHome,
    host,
    port,
    token,
    baseUrl,
    wsUrl,
    service,
    close: requestShutdown,
  };
}
