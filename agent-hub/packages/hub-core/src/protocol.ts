import { z } from "zod";

export const HUB_PROTOCOL_VERSION = 1;

/** Capability advertised on auth.ok when a WebSocket can carry several logical agents. */
export const HUB_WS_CAPABILITY_MULTIPLEX = "multiplex";
export const DEFAULT_MAX_HOPS = 6;
export const DEFAULT_IDLE_TTL_MS = 600_000;
export const DEFAULT_LEASE_TTL_MS = 60_000;
export const DEFAULT_CLAIM_TTL_MS = 300_000;

export const HubErrorCodeSchema = z.enum([
  "UNAUTHORIZED",
  "INVALID_REQUEST",
  "ROOM_NOT_FOUND",
  "AGENT_NOT_FOUND",
  "TARGET_OFFLINE",
  "AMBIGUOUS_TARGET",
  "THREAD_NOT_FOUND",
  "THREAD_HALTED",
  "FILE_CONFLICT",
  "INTERNAL_ERROR",
]);
export type HubErrorCode = z.infer<typeof HubErrorCodeSchema>;

export const HubMetadataSchema = z.object({
  pid: z.number().int().positive(),
  host: z.string().min(1),
  port: z.number().int().min(1).max(65_535),
  token: z.string().min(1),
  protocolVersion: z.number().int().positive(),
  startedAt: z.string().min(1),
});
export type HubMetadata = z.infer<typeof HubMetadataSchema>;

export const HarnessKindSchema = z.enum(["agy", "claude-code", "codex", "pi", "dsh", "custom"]);
export type HarnessKind = z.infer<typeof HarnessKindSchema>;

export const DeliveryModeSchema = z.enum(["push", "pull"]);
export type DeliveryMode = z.infer<typeof DeliveryModeSchema>;

export const AgentStatusSchema = z.enum(["idle", "busy", "offline"]);
export type AgentStatus = z.infer<typeof AgentStatusSchema>;

export const AgentEndpointSchema = z.object({
  agentId: z.string().min(1),
  room: z.string().min(1),
  name: z.string().min(1),
  title: z.string().optional(),
  harness: HarnessKindSchema,
  deliveryMode: DeliveryModeSchema,
  status: AgentStatusSchema,
  capabilities: z.array(z.string()),
  metadata: z.record(z.string(), z.unknown()).optional(),
  lastSeenAt: z.string().min(1),
  registeredAt: z.string().min(1),
});
export type AgentEndpoint = z.infer<typeof AgentEndpointSchema>;

export const RegisterAgentRequestSchema = z.object({
  agentId: z.string().min(1).optional(),
  room: z.string().min(1),
  name: z.string().min(1).optional(),
  title: z.string().optional(),
  harness: HarnessKindSchema,
  deliveryMode: DeliveryModeSchema,
  capabilities: z.array(z.string()).default([]),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type RegisterAgentRequest = z.input<typeof RegisterAgentRequestSchema>;

export const UpdateAgentRequestSchema = z.object({
  name: z.string().min(1).optional(),
  title: z.string().nullable().optional(),
});
export type UpdateAgentRequest = z.input<typeof UpdateAgentRequestSchema>;

export const HeartbeatRequestSchema = z.object({
  status: z.enum(["idle", "busy"]).optional(),
});
export type HeartbeatRequest = z.infer<typeof HeartbeatRequestSchema>;

export const MessageKindSchema = z.enum(["task", "reply", "question", "progress", "system"]);
export type MessageKind = z.infer<typeof MessageKindSchema>;

export const OfflinePolicySchema = z.enum(["strict", "enqueue"]);
export type OfflinePolicy = z.infer<typeof OfflinePolicySchema>;

export const SendMessageRequestSchema = z.object({
  fromAgentId: z.string().min(1),
  room: z.string().min(1).optional(),
  to: z.string().min(1),
  threadId: z.string().min(1).optional(),
  kind: MessageKindSchema.default("task"),
  summary: z.string().min(1),
  body: z.string().min(1),
  files: z.array(z.string()).default([]),
  acceptanceCriteria: z.string().optional(),
  artifacts: z.array(z.string()).default([]),
  offlinePolicy: OfflinePolicySchema.default("strict"),
  maxHops: z.number().int().positive().optional(),
  idempotencyKey: z.string().min(1).optional(),
});
export type SendMessageRequest = z.input<typeof SendMessageRequestSchema>;

export const HubMessageSchema = z.object({
  seq: z.number().int().positive(),
  messageId: z.string().min(1),
  threadId: z.string().min(1),
  room: z.string().min(1),
  fromAgentId: z.string().min(1),
  fromName: z.string().min(1),
  toAgentId: z.string().min(1),
  toName: z.string().min(1),
  kind: MessageKindSchema,
  summary: z.string(),
  body: z.string(),
  files: z.array(z.string()),
  acceptanceCriteria: z.string().optional(),
  artifacts: z.array(z.string()),
  hopCount: z.number().int().nonnegative(),
  createdAt: z.string().min(1),
  ackedAt: z.string().min(1).optional(),
});
export type HubMessage = z.infer<typeof HubMessageSchema>;

export const ThreadInfoSchema = z.object({
  threadId: z.string().min(1),
  room: z.string().min(1),
  initiatorAgentId: z.string().min(1),
  hopCount: z.number().int().nonnegative(),
  maxHops: z.number().int().positive(),
  halted: z.boolean(),
  haltReason: z.string().optional(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
  messages: z.array(HubMessageSchema),
});
export type ThreadInfo = z.infer<typeof ThreadInfoSchema>;

export const BlackboardSchema = z.object({
  room: z.string().min(1),
  goal: z.string().optional(),
  decisions: z.array(z.string()),
  activeFiles: z.array(z.string()),
  verification: z.string().optional(),
  notes: z.string(),
  updatedAt: z.string().min(1),
  updatedBy: z.string().optional(),
});
export type Blackboard = z.infer<typeof BlackboardSchema>;

export const PatchBlackboardRequestSchema = z.object({
  room: z.string().min(1),
  goal: z.string().optional(),
  decisions: z.array(z.string()).optional(),
  activeFiles: z.array(z.string()).optional(),
  verification: z.string().optional(),
  notes: z.string().optional(),
  updatedBy: z.string().optional(),
});
export type PatchBlackboardRequest = z.input<typeof PatchBlackboardRequestSchema>;

export const FileClaimSchema = z.object({
  room: z.string().min(1),
  filePath: z.string().min(1),
  agentId: z.string().min(1),
  agentName: z.string().min(1),
  reason: z.string().optional(),
  expiresAt: z.string().min(1),
});
export type FileClaim = z.infer<typeof FileClaimSchema>;

export const ClaimFilesRequestSchema = z.object({
  room: z.string().min(1),
  agentId: z.string().min(1),
  files: z.array(z.string().min(1)).min(1),
  reason: z.string().optional(),
  ttlMs: z.number().int().positive().optional(),
});
export type ClaimFilesRequest = z.input<typeof ClaimFilesRequestSchema>;

export const ReleaseFilesRequestSchema = z.object({
  room: z.string().min(1),
  agentId: z.string().min(1),
  files: z.array(z.string().min(1)).optional(),
});
export type ReleaseFilesRequest = z.input<typeof ReleaseFilesRequestSchema>;

export const PresenceEventSchema = z.object({
  room: z.string().min(1),
  agent: AgentEndpointSchema,
  event: z.enum(["joined", "updated", "left"]),
});
export type PresenceEvent = z.infer<typeof PresenceEventSchema>;

export const ThreadHaltedEventSchema = z.object({
  room: z.string().min(1),
  threadId: z.string().min(1),
  hopCount: z.number().int().nonnegative(),
  maxHops: z.number().int().positive(),
  reason: z.string(),
});
export type ThreadHaltedEvent = z.infer<typeof ThreadHaltedEventSchema>;

export const HealthResponseSchema = z.object({
  ok: z.literal(true),
  protocolVersion: z.number().int().positive(),
  pid: z.number().int().positive(),
  onlineAgents: z.number().int().nonnegative(),
  uptimeMs: z.number().int().nonnegative(),
});
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

export const HubErrorResponseSchema = z.object({
  error: z.object({
    code: HubErrorCodeSchema,
    message: z.string(),
    details: z.record(z.string(), z.unknown()).optional(),
  }),
});
export type HubErrorResponse = z.infer<typeof HubErrorResponseSchema>;

export const WsClientFrameSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("auth"),
    token: z.string().min(1),
    capabilities: z.array(z.string()).optional(),
  }),
  z.object({
    type: z.literal("register"),
    requestId: z.string().min(1).optional(),
    payload: RegisterAgentRequestSchema,
  }),
  z.object({
    type: z.literal("unregister"),
    agentId: z.string().min(1),
    requestId: z.string().min(1).optional(),
  }),
  z.object({
    type: z.literal("update"),
    agentId: z.string().min(1).optional(),
    payload: UpdateAgentRequestSchema,
  }),
  z.object({
    type: z.literal("status"),
    agentId: z.string().min(1).optional(),
    status: z.enum(["idle", "busy"]),
  }),
  z.object({
    type: z.literal("send"),
    requestId: z.string().min(1).optional(),
    agentId: z.string().min(1).optional(),
    payload: SendMessageRequestSchema,
  }),
  z.object({
    type: z.literal("ack"),
    agentId: z.string().min(1).optional(),
    messageId: z.string().min(1),
  }),
  z.object({ type: z.literal("ping"), ts: z.number().optional() }),
]);
export type WsClientFrame = z.input<typeof WsClientFrameSchema>;

export const WsServerFrameSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("auth.ok"),
    protocolVersion: z.number().int().positive(),
    capabilities: z.array(z.string()).optional(),
  }),
  z.object({ type: z.literal("auth.error"), message: z.string() }),
  z.object({
    type: z.literal("registered"),
    requestId: z.string().min(1).optional(),
    agent: AgentEndpointSchema,
  }),
  z.object({
    type: z.literal("unregistered"),
    requestId: z.string().min(1).optional(),
    agentId: z.string().min(1),
  }),
  z.object({ type: z.literal("agent.updated"), agent: AgentEndpointSchema }),
  z.object({
    type: z.literal("message.deliver"),
    agentId: z.string().min(1).optional(),
    message: HubMessageSchema,
  }),
  z.object({
    type: z.literal("message.sent"),
    requestId: z.string().min(1).optional(),
    message: HubMessageSchema,
  }),
  z.object({
    type: z.literal("message.error"),
    requestId: z.string().min(1).optional(),
    code: HubErrorCodeSchema,
    message: z.string(),
    details: z.record(z.string(), z.unknown()).optional(),
  }),
  z.object({
    type: z.literal("presence.update"),
    agentId: z.string().min(1).optional(),
    event: PresenceEventSchema,
  }),
  z.object({
    type: z.literal("thread.halted"),
    agentId: z.string().min(1).optional(),
    event: ThreadHaltedEventSchema,
  }),
  z.object({ type: z.literal("pong"), ts: z.number().optional() }),
]);
export type WsServerFrame = z.infer<typeof WsServerFrameSchema>;
