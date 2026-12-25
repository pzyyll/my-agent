import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  DEFAULT_CLAIM_TTL_MS,
  DEFAULT_LEASE_TTL_MS,
  DEFAULT_MAX_HOPS,
  normalizePath,
  type AgentEndpoint,
  type Blackboard,
  type ClaimFilesRequest,
  type FileClaim,
  type HubMessage,
  type PatchBlackboardRequest,
  type PresenceEvent,
  type RegisterAgentRequest,
  type ReleaseFilesRequest,
  type SendMessageRequest,
  type ThreadHaltedEvent,
  type ThreadInfo,
  type UpdateAgentRequest,
} from "@agent-hub/core";
import { HubError } from "./errors.ts";
import { HubStore, type ListInboxOptions } from "./store.ts";

const HARNESS_PREFIX_RE = /^(agy|claude-code|codex|pi|dsh|custom):(.+)$/i;

export interface PushSink {
  deliver(message: HubMessage): void;
  presence(event: PresenceEvent): void;
  threadHalted(event: ThreadHaltedEvent): void;
}

interface InboxWaiter {
  agentId: string;
  afterSeq: number | undefined;
  threadId: string | undefined;
  unackedOnly: boolean | undefined;
  resolve(messages: HubMessage[]): void;
  cleanup(): void;
}

export interface HubServiceOptions {
  store: HubStore;
  leaseTtlMs?: number;
}

function normalizeClaimPath(room: string, filePath: string): string {
  return path.isAbsolute(filePath)
    ? normalizePath(filePath)
    : normalizePath(path.join(room, filePath));
}

export class HubService {
  private readonly store: HubStore;
  private readonly leaseTtlMs: number;
  private readonly pushSinks = new Map<string, PushSink>();
  private readonly waiters = new Set<InboxWaiter>();

  constructor(options: HubServiceOptions) {
    this.store = options.store;
    this.leaseTtlMs = options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
  }

  expireStaleAgents(nowMs: number = Date.now()): void {
    const all = this.store.listAllAgents();
    const nowIso = new Date(nowMs).toISOString();
    for (const agent of all) {
      if (agent.status === "offline") continue;
      if (this.pushSinks.has(agent.agentId)) continue;
      const lastSeenMs = Date.parse(agent.lastSeenAt);
      if (Number.isNaN(lastSeenMs) || nowMs - lastSeenMs > this.leaseTtlMs) {
        const updated = this.store.updateAgentState(agent.agentId, "offline", nowIso);
        if (updated) {
          this.broadcastPresence(updated.room, updated, "left");
        }
      }
    }
  }

  onlineAgentCount(): number {
    this.expireStaleAgents();
    return this.store.listAllAgents().filter((agent) => agent.status !== "offline").length;
  }

  hasActiveWork(): boolean {
    return this.onlineAgentCount() > 0 || this.store.countUnackedMessages() > 0;
  }

  private allocateUniqueName(room: string, agentId: string, baseName: string): string {
    const otherOnlineNames = new Set(
      this.store
        .listAgentsByRoom(room)
        .filter((a) => a.agentId !== agentId && a.status !== "offline")
        .map((a) => a.name.toLowerCase()),
    );
    let allocatedName = baseName;
    if (otherOnlineNames.has(allocatedName.toLowerCase())) {
      let suffix = 2;
      while (otherOnlineNames.has(`${baseName}-${suffix}`.toLowerCase())) {
        suffix += 1;
      }
      allocatedName = `${baseName}-${suffix}`;
    }
    return allocatedName;
  }

  registerAgent(raw: RegisterAgentRequest): AgentEndpoint {
    this.expireStaleAgents();
    const room = normalizePath(raw.room);
    const nowIso = new Date().toISOString();
    const existing = raw.agentId ? this.store.getAgent(raw.agentId) : undefined;
    const agentId = raw.agentId ?? `${raw.harness}-${randomUUID().slice(0, 8)}`;
    const baseName = (raw.name ?? existing?.name ?? raw.harness).trim() || raw.harness;
    const allocatedName = this.allocateUniqueName(room, agentId, baseName);
    const title = raw.title !== undefined ? raw.title.trim() || undefined : existing?.title;

    const endpoint: AgentEndpoint = {
      agentId,
      room,
      name: allocatedName,
      ...(title !== undefined ? { title } : {}),
      harness: raw.harness,
      deliveryMode: raw.deliveryMode,
      status: "idle",
      capabilities: raw.capabilities ?? existing?.capabilities ?? [],
      ...(raw.metadata !== undefined
        ? { metadata: raw.metadata }
        : existing?.metadata !== undefined
          ? { metadata: existing.metadata }
          : {}),
      lastSeenAt: nowIso,
      registeredAt: existing?.registeredAt ?? nowIso,
    };

    const saved = this.store.upsertAgent(endpoint);
    this.broadcastPresence(
      saved.room,
      saved,
      existing && existing.status !== "offline" ? "updated" : "joined",
    );
    return saved;
  }

  updateAgent(agentId: string, raw: UpdateAgentRequest): AgentEndpoint {
    const existing = this.store.getAgent(agentId);
    if (!existing) {
      throw new HubError("AGENT_NOT_FOUND", 404, `Agent "${agentId}" is not registered.`);
    }
    const patch: { name?: string; title?: string | null } = {};
    if (raw.name !== undefined) {
      const trimmed = raw.name.trim();
      if (trimmed.length === 0) {
        throw new HubError("INVALID_REQUEST", 400, "Agent name must not be empty.");
      }
      patch.name = this.allocateUniqueName(existing.room, existing.agentId, trimmed);
    }
    if (raw.title !== undefined) {
      patch.title = raw.title === null ? null : raw.title.trim() || null;
    }
    const updated = this.store.updateAgentProfile(agentId, patch, new Date().toISOString());
    if (!updated) {
      throw new HubError("AGENT_NOT_FOUND", 404, `Agent "${agentId}" is not registered.`);
    }
    this.broadcastPresence(updated.room, updated, "updated");
    return updated;
  }

  attachPushSink(agentId: string, sink: PushSink): void {
    this.pushSinks.set(agentId, sink);
    const unacked = this.store.listInbox(agentId, { unackedOnly: true });
    for (const message of unacked) {
      sink.deliver(message);
    }
  }

  detachPushSink(agentId: string, sink: PushSink): void {
    if (this.pushSinks.get(agentId) !== sink) return;
    this.pushSinks.delete(agentId);
    const updated = this.store.updateAgentState(agentId, "offline", new Date().toISOString());
    if (updated) {
      this.broadcastPresence(updated.room, updated, "left");
    }
  }

  heartbeat(agentId: string, status?: "idle" | "busy"): AgentEndpoint {
    const existing = this.store.getAgent(agentId);
    if (!existing) {
      throw new HubError("AGENT_NOT_FOUND", 404, `Agent "${agentId}" is not registered.`);
    }
    const nextStatus = status ?? (existing.status === "offline" ? "idle" : existing.status);
    const updated = this.store.updateAgentState(agentId, nextStatus, new Date().toISOString());
    if (!updated) {
      throw new HubError("AGENT_NOT_FOUND", 404, `Agent "${agentId}" is not registered.`);
    }
    if (existing.status !== nextStatus) {
      this.broadcastPresence(updated.room, updated, "updated");
    }
    return updated;
  }

  unregisterAgent(agentId: string): void {
    const existing = this.store.getAgent(agentId);
    if (!existing) return;
    this.pushSinks.delete(agentId);
    const updated = this.store.updateAgentState(agentId, "offline", new Date().toISOString());
    if (updated) {
      this.broadcastPresence(updated.room, updated, "left");
    }
  }

  listRoomAgents(roomInput: string): AgentEndpoint[] {
    this.expireStaleAgents();
    const room = normalizePath(roomInput);
    return this.store.listAgentsByRoom(room);
  }

  private resolveTarget(
    room: string,
    to: string,
    offlinePolicy: "strict" | "enqueue",
  ): AgentEndpoint {
    const allInRoom = this.store.listAgentsByRoom(room);
    const online = allInRoom.filter((a) => a.status !== "offline");
    const offline = allInRoom.filter((a) => a.status === "offline");

    const trimmedTo = to.trim();
    const prefixMatch = HARNESS_PREFIX_RE.exec(trimmedTo);
    const prefixHarness = prefixMatch?.[1]?.toLowerCase();
    const query = prefixMatch ? prefixMatch[2]!.trim() : trimmedTo;
    const queryLower = query.toLowerCase();
    const hasHarnessPrefix = prefixHarness !== undefined;

    const filterHarness = (candidates: AgentEndpoint[]): AgentEndpoint[] =>
      hasHarnessPrefix
        ? candidates.filter((a) => a.harness.toLowerCase() === prefixHarness)
        : candidates;

    const matchFrom = (rawCandidates: AgentEndpoint[]): AgentEndpoint[] => {
      const candidates = filterHarness(rawCandidates);
      if (query.length === 0) return [];
      const byId = candidates.filter((a) => a.agentId === query);
      if (byId.length > 0) return byId;
      const byName = candidates.filter((a) => a.name.toLowerCase() === queryLower);
      if (byName.length > 0) return byName;
      const byTitle = candidates.filter((a) => a.title?.toLowerCase() === queryLower);
      if (byTitle.length > 0) return byTitle;
      if (!hasHarnessPrefix) {
        const byHarness = candidates.filter((a) => a.harness.toLowerCase() === queryLower);
        if (byHarness.length > 0) return byHarness;
      }
      return candidates.filter(
        (a) =>
          Boolean(a.title?.toLowerCase().includes(queryLower)) ||
          a.name.toLowerCase().includes(queryLower),
      );
    };

    const onlineMatches = matchFrom(online);
    const matches =
      onlineMatches.length > 0
        ? onlineMatches
        : offlinePolicy === "enqueue"
          ? matchFrom(offline)
          : [];

    const formatCandidate = (a: AgentEndpoint) => ({
      agentId: a.agentId,
      name: a.name,
      ...(a.title !== undefined ? { title: a.title } : {}),
      harness: a.harness,
      status: a.status,
    });

    if (matches.length === 0) {
      throw new HubError(
        "TARGET_OFFLINE",
        404,
        `Target agent "${to}" is not online in this workspace.`,
        {
          target: to,
          room,
          onlineAgents: online.map(formatCandidate),
        },
      );
    }

    if (matches.length > 1) {
      throw new HubError(
        "AMBIGUOUS_TARGET",
        409,
        `Target "${to}" matches multiple agents in this workspace.`,
        {
          target: to,
          room,
          candidates: matches.map(formatCandidate),
        },
      );
    }

    return matches[0]!;
  }

  sendMessage(raw: SendMessageRequest): HubMessage {
    this.expireStaleAgents();
    const sender = this.store.getAgent(raw.fromAgentId);
    if (!sender) {
      throw new HubError(
        "AGENT_NOT_FOUND",
        404,
        `Sender agent "${raw.fromAgentId}" is not registered.`,
      );
    }

    if (raw.idempotencyKey) {
      const duplicate = this.store.findMessageByIdempotency(sender.agentId, raw.idempotencyKey);
      if (duplicate) {
        return duplicate;
      }
    }

    const offlinePolicy = raw.offlinePolicy ?? "strict";
    const room = raw.room ? normalizePath(raw.room) : sender.room;
    const target = this.resolveTarget(room, raw.to, offlinePolicy);
    const nowIso = new Date().toISOString();

    let threadId = raw.threadId;
    let hopCount = 0;

    if (threadId) {
      const thread = this.store.getThreadRecord(threadId);
      if (!thread) {
        throw new HubError("THREAD_NOT_FOUND", 404, `Thread "${threadId}" does not exist.`);
      }
      if (thread.halted) {
        throw new HubError(
          "THREAD_HALTED",
          409,
          `Thread "${threadId}" is halted: ${thread.haltReason ?? "hop limit reached"}.`,
          {
            threadId,
            hopCount: thread.hopCount,
            maxHops: thread.maxHops,
          },
        );
      }
      hopCount = thread.hopCount + 1;
      if (hopCount >= thread.maxHops) {
        const reason = `Exceeded max hops (${thread.maxHops})`;
        this.store.haltThread(threadId, reason, nowIso);
        this.broadcastThreadHalted(thread.room, {
          room: thread.room,
          threadId,
          hopCount,
          maxHops: thread.maxHops,
          reason,
        });
        throw new HubError("THREAD_HALTED", 409, `Thread "${threadId}" halted: ${reason}.`, {
          threadId,
          hopCount,
          maxHops: thread.maxHops,
        });
      }
      this.store.updateThreadHop(threadId, hopCount, nowIso);
    } else {
      threadId = `thr-${randomUUID()}`;
      this.store.createThread({
        threadId,
        room,
        initiatorAgentId: sender.agentId,
        maxHops: raw.maxHops ?? DEFAULT_MAX_HOPS,
        createdAt: nowIso,
      });
    }

    const message = this.store.insertMessage({
      messageId: `msg-${randomUUID()}`,
      threadId,
      room,
      fromAgentId: sender.agentId,
      fromName: sender.name,
      toAgentId: target.agentId,
      toName: target.name,
      kind: raw.kind ?? "task",
      summary: raw.summary,
      body: raw.body,
      files: raw.files ?? [],
      ...(raw.acceptanceCriteria !== undefined
        ? { acceptanceCriteria: raw.acceptanceCriteria }
        : {}),
      artifacts: raw.artifacts ?? [],
      hopCount,
      ...(raw.idempotencyKey !== undefined ? { idempotencyKey: raw.idempotencyKey } : {}),
      createdAt: nowIso,
    });

    const sink = this.pushSinks.get(target.agentId);
    if (sink) {
      sink.deliver(message);
    }
    this.notifyWaiters(target.agentId);
    return message;
  }

  listInbox(agentId: string, options: ListInboxOptions = {}): HubMessage[] {
    if (!this.store.getAgent(agentId)) {
      throw new HubError("AGENT_NOT_FOUND", 404, `Agent "${agentId}" is not registered.`);
    }
    return this.store.listInbox(agentId, options);
  }

  async waitForInbox(
    agentId: string,
    options: ListInboxOptions & { waitMs?: number; signal?: AbortSignal } = {},
  ): Promise<HubMessage[]> {
    const immediate = this.listInbox(agentId, options);
    const waitMs = options.waitMs ?? 0;
    if (immediate.length > 0 || waitMs <= 0 || options.signal?.aborted) {
      return immediate;
    }

    return new Promise<HubMessage[]>((resolve) => {
      let settled = false;
      const finish = (messages: HubMessage[]) => {
        if (settled) return;
        settled = true;
        waiter.cleanup();
        resolve(messages);
      };

      const timer = setTimeout(() => finish([]), waitMs);
      const onAbort = () => finish([]);
      options.signal?.addEventListener("abort", onAbort, { once: true });

      const waiter: InboxWaiter = {
        agentId,
        afterSeq: options.afterSeq,
        threadId: options.threadId,
        unackedOnly: options.unackedOnly,
        resolve: finish,
        cleanup: () => {
          clearTimeout(timer);
          options.signal?.removeEventListener("abort", onAbort);
          this.waiters.delete(waiter);
        },
      };
      this.waiters.add(waiter);
    });
  }

  ackMessage(messageId: string): HubMessage {
    const updated = this.store.ackMessage(messageId, new Date().toISOString());
    if (!updated) {
      throw new HubError("INVALID_REQUEST", 404, `Message "${messageId}" does not exist.`);
    }
    return updated;
  }

  getThread(threadId: string): ThreadInfo {
    const thread = this.store.getThread(threadId);
    if (!thread) {
      throw new HubError("THREAD_NOT_FOUND", 404, `Thread "${threadId}" does not exist.`);
    }
    return thread;
  }

  getBlackboard(roomInput: string): Blackboard {
    return this.store.getBlackboard(normalizePath(roomInput));
  }

  patchBlackboard(raw: PatchBlackboardRequest): Blackboard {
    const room = normalizePath(raw.room);
    return this.store.patchBlackboard({
      room,
      ...(raw.goal !== undefined ? { goal: raw.goal } : {}),
      ...(raw.decisions !== undefined ? { decisions: raw.decisions } : {}),
      ...(raw.activeFiles !== undefined
        ? { activeFiles: raw.activeFiles.map((f) => normalizeClaimPath(room, f)) }
        : {}),
      ...(raw.verification !== undefined ? { verification: raw.verification } : {}),
      ...(raw.notes !== undefined ? { notes: raw.notes } : {}),
      ...(raw.updatedBy !== undefined ? { updatedBy: raw.updatedBy } : {}),
    });
  }

  listClaims(roomInput: string): FileClaim[] {
    return this.store.listActiveClaims(normalizePath(roomInput));
  }

  claimFiles(raw: ClaimFilesRequest): FileClaim[] {
    const room = normalizePath(raw.room);
    const agent = this.store.getAgent(raw.agentId);
    if (!agent) {
      throw new HubError("AGENT_NOT_FOUND", 404, `Agent "${raw.agentId}" is not registered.`);
    }
    const normalizedFiles = [...new Set(raw.files.map((f) => normalizeClaimPath(room, f)))];
    const nowMs = Date.now();
    const active = this.store.listActiveClaims(room, new Date(nowMs).toISOString());
    const conflicts = active.filter(
      (claim) => claim.agentId !== raw.agentId && normalizedFiles.includes(claim.filePath),
    );
    if (conflicts.length > 0) {
      throw new HubError(
        "FILE_CONFLICT",
        409,
        `Files already claimed by another agent: ${conflicts.map((c) => `${c.filePath} (${c.agentName})`).join(", ")}.`,
        { conflicts },
      );
    }

    const expiresAt = new Date(nowMs + (raw.ttlMs ?? DEFAULT_CLAIM_TTL_MS)).toISOString();
    for (const filePath of normalizedFiles) {
      this.store.upsertFileClaim({
        room,
        filePath,
        agentId: agent.agentId,
        agentName: agent.name,
        ...(raw.reason !== undefined ? { reason: raw.reason } : {}),
        expiresAt,
      });
    }
    return this.store.listActiveClaims(room);
  }

  releaseFiles(raw: ReleaseFilesRequest): FileClaim[] {
    const room = normalizePath(raw.room);
    const normalizedFiles = raw.files?.map((f) => normalizeClaimPath(room, f));
    this.store.releaseClaims(room, raw.agentId, normalizedFiles);
    return this.store.listActiveClaims(room);
  }

  private notifyWaiters(agentId: string): void {
    for (const waiter of this.waiters) {
      if (waiter.agentId !== agentId) continue;
      const matches = this.store.listInbox(agentId, {
        ...(waiter.afterSeq !== undefined ? { afterSeq: waiter.afterSeq } : {}),
        ...(waiter.threadId !== undefined ? { threadId: waiter.threadId } : {}),
        ...(waiter.unackedOnly ? { unackedOnly: true } : {}),
      });
      if (matches.length > 0) {
        waiter.resolve(matches);
      }
    }
  }

  private broadcastPresence(
    room: string,
    agent: AgentEndpoint,
    event: PresenceEvent["event"],
  ): void {
    const payload: PresenceEvent = { room, agent, event };
    for (const peer of this.store.listAgentsByRoom(room)) {
      const sink = this.pushSinks.get(peer.agentId);
      if (sink) {
        sink.presence(payload);
      }
    }
  }

  private broadcastThreadHalted(room: string, event: ThreadHaltedEvent): void {
    for (const peer of this.store.listAgentsByRoom(room)) {
      const sink = this.pushSinks.get(peer.agentId);
      if (sink) {
        sink.threadHalted(event);
      }
    }
  }
}
