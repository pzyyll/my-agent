import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import type {
  AgentEndpoint,
  AgentStatus,
  Blackboard,
  DeliveryMode,
  FileClaim,
  HarnessKind,
  HubMessage,
  MessageKind,
  ThreadInfo,
} from "@agent-hub/core";

type SqlRow = Record<string, SQLOutputValue>;

function asString(value: SQLOutputValue | undefined): string {
  return typeof value === "string" ? value : "";
}

function asOptionalString(value: SQLOutputValue | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asNumber(value: SQLOutputValue | undefined): number {
  return typeof value === "number" ? value : 0;
}

function parseJsonArray(raw: SQLOutputValue | undefined): string[] {
  if (typeof raw !== "string") return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

function parseJsonObject(raw: SQLOutputValue | undefined): Record<string, unknown> | undefined {
  if (typeof raw !== "string") return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function mapAgentRow(row: SqlRow): AgentEndpoint {
  const title = asOptionalString(row.title);
  const metadata = parseJsonObject(row.metadata);
  return {
    agentId: asString(row.agent_id),
    room: asString(row.room),
    name: asString(row.name),
    ...(title !== undefined ? { title } : {}),
    harness: asString(row.harness) as HarnessKind,
    deliveryMode: asString(row.delivery_mode) as DeliveryMode,
    status: asString(row.status) as AgentStatus,
    capabilities: parseJsonArray(row.capabilities),
    ...(metadata !== undefined ? { metadata } : {}),
    lastSeenAt: asString(row.last_seen_at),
    registeredAt: asString(row.registered_at),
  };
}

function mapMessageRow(row: SqlRow): HubMessage {
  const acceptanceCriteria = asOptionalString(row.acceptance_criteria);
  const ackedAt = asOptionalString(row.acked_at);
  return {
    seq: asNumber(row.seq),
    messageId: asString(row.message_id),
    threadId: asString(row.thread_id),
    room: asString(row.room),
    fromAgentId: asString(row.from_agent_id),
    fromName: asString(row.from_name),
    toAgentId: asString(row.to_agent_id),
    toName: asString(row.to_name),
    kind: asString(row.kind) as MessageKind,
    summary: asString(row.summary),
    body: asString(row.body),
    files: parseJsonArray(row.files),
    ...(acceptanceCriteria !== undefined ? { acceptanceCriteria } : {}),
    artifacts: parseJsonArray(row.artifacts),
    hopCount: asNumber(row.hop_count),
    createdAt: asString(row.created_at),
    ...(ackedAt !== undefined ? { ackedAt } : {}),
  };
}

function mapClaimRow(row: SqlRow): FileClaim {
  const reason = asOptionalString(row.reason);
  return {
    room: asString(row.room),
    filePath: asString(row.file_path),
    agentId: asString(row.agent_id),
    agentName: asString(row.agent_name),
    ...(reason !== undefined ? { reason } : {}),
    expiresAt: asString(row.expires_at),
  };
}

function mapBlackboardRow(row: SqlRow): Blackboard {
  const goal = asOptionalString(row.goal);
  const verification = asOptionalString(row.verification);
  const updatedBy = asOptionalString(row.updated_by);
  return {
    room: asString(row.room),
    ...(goal !== undefined ? { goal } : {}),
    decisions: parseJsonArray(row.decisions),
    activeFiles: parseJsonArray(row.active_files),
    ...(verification !== undefined ? { verification } : {}),
    notes: asString(row.notes),
    updatedAt: asString(row.updated_at),
    ...(updatedBy !== undefined ? { updatedBy } : {}),
  };
}

export interface InsertMessageInput {
  messageId: string;
  threadId: string;
  room: string;
  fromAgentId: string;
  fromName: string;
  toAgentId: string;
  toName: string;
  kind: MessageKind;
  summary: string;
  body: string;
  files: string[];
  acceptanceCriteria?: string;
  artifacts: string[];
  hopCount: number;
  idempotencyKey?: string;
  createdAt: string;
}

export interface CreateThreadInput {
  threadId: string;
  room: string;
  initiatorAgentId: string;
  maxHops: number;
  createdAt: string;
}

export interface ThreadRecord {
  threadId: string;
  room: string;
  initiatorAgentId: string;
  hopCount: number;
  maxHops: number;
  halted: boolean;
  haltReason?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ListInboxOptions {
  afterSeq?: number;
  threadId?: string;
  unackedOnly?: boolean;
}

export interface PatchBlackboardInput {
  room: string;
  goal?: string;
  decisions?: string[];
  activeFiles?: string[];
  verification?: string;
  notes?: string;
  updatedBy?: string;
}

export interface UpsertFileClaimInput {
  room: string;
  filePath: string;
  agentId: string;
  agentName: string;
  reason?: string;
  expiresAt: string;
}

export class HubStore {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS agents (
        agent_id TEXT PRIMARY KEY,
        room TEXT NOT NULL,
        name TEXT NOT NULL,
        title TEXT,
        harness TEXT NOT NULL,
        delivery_mode TEXT NOT NULL,
        status TEXT NOT NULL,
        capabilities TEXT NOT NULL,
        metadata TEXT,
        last_seen_at TEXT NOT NULL,
        registered_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_agents_room ON agents(room);

      CREATE TABLE IF NOT EXISTS threads (
        thread_id TEXT PRIMARY KEY,
        room TEXT NOT NULL,
        initiator_agent_id TEXT NOT NULL,
        hop_count INTEGER NOT NULL,
        max_hops INTEGER NOT NULL,
        halted INTEGER NOT NULL DEFAULT 0,
        halt_reason TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        message_id TEXT NOT NULL UNIQUE,
        thread_id TEXT NOT NULL,
        room TEXT NOT NULL,
        from_agent_id TEXT NOT NULL,
        from_name TEXT NOT NULL,
        to_agent_id TEXT NOT NULL,
        to_name TEXT NOT NULL,
        kind TEXT NOT NULL,
        summary TEXT NOT NULL,
        body TEXT NOT NULL,
        files TEXT NOT NULL,
        acceptance_criteria TEXT,
        artifacts TEXT NOT NULL,
        hop_count INTEGER NOT NULL,
        idempotency_key TEXT,
        created_at TEXT NOT NULL,
        acked_at TEXT,
        FOREIGN KEY(thread_id) REFERENCES threads(thread_id)
      );
      CREATE INDEX IF NOT EXISTS idx_messages_to_seq ON messages(to_agent_id, seq);
      CREATE INDEX IF NOT EXISTS idx_messages_thread_seq ON messages(thread_id, seq);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_idempotency
        ON messages(from_agent_id, idempotency_key)
        WHERE idempotency_key IS NOT NULL;

      CREATE TABLE IF NOT EXISTS blackboards (
        room TEXT PRIMARY KEY,
        goal TEXT,
        decisions TEXT NOT NULL,
        active_files TEXT NOT NULL,
        verification TEXT,
        notes TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        updated_by TEXT
      );

      CREATE TABLE IF NOT EXISTS file_claims (
        room TEXT NOT NULL,
        file_path TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        agent_name TEXT NOT NULL,
        reason TEXT,
        expires_at TEXT NOT NULL,
        PRIMARY KEY (room, file_path)
      );
    `);
    this.ensureAgentTitleColumn();
  }

  private ensureAgentTitleColumn(): void {
    const columns = this.db.prepare("PRAGMA table_info(agents)").all() as SqlRow[];
    if (!columns.some((col) => asString(col.name) === "title")) {
      this.db.exec("ALTER TABLE agents ADD COLUMN title TEXT");
    }
  }

  close(): void {
    this.db.close();
  }

  upsertAgent(agent: AgentEndpoint): AgentEndpoint {
    this.db
      .prepare(
        `INSERT INTO agents (
          agent_id, room, name, title, harness, delivery_mode, status,
          capabilities, metadata, last_seen_at, registered_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(agent_id) DO UPDATE SET
          room = excluded.room,
          name = excluded.name,
          title = excluded.title,
          harness = excluded.harness,
          delivery_mode = excluded.delivery_mode,
          status = excluded.status,
          capabilities = excluded.capabilities,
          metadata = excluded.metadata,
          last_seen_at = excluded.last_seen_at`,
      )
      .run(
        agent.agentId,
        agent.room,
        agent.name,
        agent.title ?? null,
        agent.harness,
        agent.deliveryMode,
        agent.status,
        JSON.stringify(agent.capabilities),
        agent.metadata !== undefined ? JSON.stringify(agent.metadata) : null,
        agent.lastSeenAt,
        agent.registeredAt,
      );
    return this.getAgent(agent.agentId) ?? agent;
  }

  updateAgentProfile(
    agentId: string,
    patch: { name?: string; title?: string | null },
    lastSeenAt: string,
  ): AgentEndpoint | undefined {
    const current = this.getAgent(agentId);
    if (!current) return undefined;
    const nextName = patch.name !== undefined ? patch.name : current.name;
    const nextTitle = patch.title === undefined ? (current.title ?? null) : patch.title;
    this.db
      .prepare("UPDATE agents SET name = ?, title = ?, last_seen_at = ? WHERE agent_id = ?")
      .run(nextName, nextTitle, lastSeenAt, agentId);
    return this.getAgent(agentId);
  }

  getAgent(agentId: string): AgentEndpoint | undefined {
    const row = this.db.prepare("SELECT * FROM agents WHERE agent_id = ?").get(agentId) as
      | SqlRow
      | undefined;
    return row ? mapAgentRow(row) : undefined;
  }

  listAgentsByRoom(room: string): AgentEndpoint[] {
    const rows = this.db
      .prepare("SELECT * FROM agents WHERE room = ? ORDER BY registered_at ASC")
      .all(room) as SqlRow[];
    return rows.map(mapAgentRow);
  }

  listAllAgents(): AgentEndpoint[] {
    const rows = this.db
      .prepare("SELECT * FROM agents ORDER BY registered_at ASC")
      .all() as SqlRow[];
    return rows.map(mapAgentRow);
  }

  updateAgentState(
    agentId: string,
    status: AgentStatus,
    lastSeenAt: string,
  ): AgentEndpoint | undefined {
    this.db
      .prepare("UPDATE agents SET status = ?, last_seen_at = ? WHERE agent_id = ?")
      .run(status, lastSeenAt, agentId);
    return this.getAgent(agentId);
  }

  createThread(input: CreateThreadInput): ThreadRecord {
    this.db
      .prepare(
        `INSERT INTO threads (
          thread_id, room, initiator_agent_id, hop_count, max_hops,
          halted, halt_reason, created_at, updated_at
        ) VALUES (?, ?, ?, 0, ?, 0, NULL, ?, ?)`,
      )
      .run(
        input.threadId,
        input.room,
        input.initiatorAgentId,
        input.maxHops,
        input.createdAt,
        input.createdAt,
      );
    return {
      threadId: input.threadId,
      room: input.room,
      initiatorAgentId: input.initiatorAgentId,
      hopCount: 0,
      maxHops: input.maxHops,
      halted: false,
      createdAt: input.createdAt,
      updatedAt: input.createdAt,
    };
  }

  getThreadRecord(threadId: string): ThreadRecord | undefined {
    const row = this.db.prepare("SELECT * FROM threads WHERE thread_id = ?").get(threadId) as
      | SqlRow
      | undefined;
    if (!row) return undefined;
    const haltReason = asOptionalString(row.halt_reason);
    return {
      threadId: asString(row.thread_id),
      room: asString(row.room),
      initiatorAgentId: asString(row.initiator_agent_id),
      hopCount: asNumber(row.hop_count),
      maxHops: asNumber(row.max_hops),
      halted: asNumber(row.halted) === 1,
      ...(haltReason !== undefined ? { haltReason } : {}),
      createdAt: asString(row.created_at),
      updatedAt: asString(row.updated_at),
    };
  }

  getThread(threadId: string): ThreadInfo | undefined {
    const record = this.getThreadRecord(threadId);
    if (!record) return undefined;
    const rows = this.db
      .prepare("SELECT * FROM messages WHERE thread_id = ? ORDER BY seq ASC")
      .all(threadId) as SqlRow[];
    return {
      ...record,
      messages: rows.map(mapMessageRow),
    };
  }

  updateThreadHop(threadId: string, hopCount: number, updatedAt: string): void {
    this.db
      .prepare("UPDATE threads SET hop_count = ?, updated_at = ? WHERE thread_id = ?")
      .run(hopCount, updatedAt, threadId);
  }

  haltThread(threadId: string, reason: string, updatedAt: string): void {
    this.db
      .prepare("UPDATE threads SET halted = 1, halt_reason = ?, updated_at = ? WHERE thread_id = ?")
      .run(reason, updatedAt, threadId);
  }

  findMessageByIdempotency(fromAgentId: string, idempotencyKey: string): HubMessage | undefined {
    const row = this.db
      .prepare("SELECT * FROM messages WHERE from_agent_id = ? AND idempotency_key = ?")
      .get(fromAgentId, idempotencyKey) as SqlRow | undefined;
    return row ? mapMessageRow(row) : undefined;
  }

  getMessage(messageId: string): HubMessage | undefined {
    const row = this.db.prepare("SELECT * FROM messages WHERE message_id = ?").get(messageId) as
      | SqlRow
      | undefined;
    return row ? mapMessageRow(row) : undefined;
  }

  insertMessage(input: InsertMessageInput): HubMessage {
    this.db
      .prepare(
        `INSERT INTO messages (
          message_id, thread_id, room, from_agent_id, from_name,
          to_agent_id, to_name, kind, summary, body, files,
          acceptance_criteria, artifacts, hop_count, idempotency_key, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.messageId,
        input.threadId,
        input.room,
        input.fromAgentId,
        input.fromName,
        input.toAgentId,
        input.toName,
        input.kind,
        input.summary,
        input.body,
        JSON.stringify(input.files),
        input.acceptanceCriteria ?? null,
        JSON.stringify(input.artifacts),
        input.hopCount,
        input.idempotencyKey ?? null,
        input.createdAt,
      );
    const saved = this.getMessage(input.messageId);
    if (!saved) {
      throw new Error(`Failed to reload inserted message ${input.messageId}`);
    }
    return saved;
  }

  listInbox(agentId: string, options: ListInboxOptions = {}): HubMessage[] {
    const conditions: string[] = ["to_agent_id = ?"];
    const params: Array<string | number> = [agentId];

    if (options.afterSeq !== undefined) {
      conditions.push("seq > ?");
      params.push(options.afterSeq);
    }
    if (options.threadId !== undefined) {
      conditions.push("thread_id = ?");
      params.push(options.threadId);
    }
    if (options.unackedOnly) {
      conditions.push("acked_at IS NULL");
    }

    const sql = `SELECT * FROM messages WHERE ${conditions.join(" AND ")} ORDER BY seq ASC`;
    const rows = this.db.prepare(sql).all(...params) as SqlRow[];
    return rows.map(mapMessageRow);
  }

  ackMessage(messageId: string, ackedAt: string): HubMessage | undefined {
    this.db
      .prepare("UPDATE messages SET acked_at = COALESCE(acked_at, ?) WHERE message_id = ?")
      .run(ackedAt, messageId);
    return this.getMessage(messageId);
  }

  countUnackedMessages(): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS count FROM messages WHERE acked_at IS NULL")
      .get() as SqlRow | undefined;
    return asNumber(row?.count);
  }

  getBlackboard(room: string): Blackboard {
    const row = this.db.prepare("SELECT * FROM blackboards WHERE room = ?").get(room) as
      | SqlRow
      | undefined;
    if (!row) {
      return {
        room,
        decisions: [],
        activeFiles: [],
        notes: "",
        updatedAt: new Date(0).toISOString(),
      };
    }
    return mapBlackboardRow(row);
  }

  patchBlackboard(input: PatchBlackboardInput): Blackboard {
    const current = this.getBlackboard(input.room);
    const updatedAt = new Date().toISOString();
    const goal = input.goal !== undefined ? input.goal : current.goal;
    const decisions = input.decisions !== undefined ? input.decisions : current.decisions;
    const activeFiles = input.activeFiles !== undefined ? input.activeFiles : current.activeFiles;
    const verification =
      input.verification !== undefined ? input.verification : current.verification;
    const notes = input.notes !== undefined ? input.notes : current.notes;
    const updatedBy = input.updatedBy !== undefined ? input.updatedBy : current.updatedBy;

    this.db
      .prepare(
        `INSERT INTO blackboards (
          room, goal, decisions, active_files, verification, notes, updated_at, updated_by
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(room) DO UPDATE SET
          goal = excluded.goal,
          decisions = excluded.decisions,
          active_files = excluded.active_files,
          verification = excluded.verification,
          notes = excluded.notes,
          updated_at = excluded.updated_at,
          updated_by = excluded.updated_by`,
      )
      .run(
        input.room,
        goal ?? null,
        JSON.stringify(decisions),
        JSON.stringify(activeFiles),
        verification ?? null,
        notes,
        updatedAt,
        updatedBy ?? null,
      );
    return this.getBlackboard(input.room);
  }

  pruneExpiredClaims(nowIso: string = new Date().toISOString()): void {
    this.db.prepare("DELETE FROM file_claims WHERE expires_at <= ?").run(nowIso);
  }

  listActiveClaims(room: string, nowIso: string = new Date().toISOString()): FileClaim[] {
    this.pruneExpiredClaims(nowIso);
    const rows = this.db
      .prepare("SELECT * FROM file_claims WHERE room = ? ORDER BY file_path ASC")
      .all(room) as SqlRow[];
    return rows.map(mapClaimRow);
  }

  upsertFileClaim(claim: UpsertFileClaimInput): void {
    this.db
      .prepare(
        `INSERT INTO file_claims (room, file_path, agent_id, agent_name, reason, expires_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(room, file_path) DO UPDATE SET
          agent_id = excluded.agent_id,
          agent_name = excluded.agent_name,
          reason = excluded.reason,
          expires_at = excluded.expires_at`,
      )
      .run(
        claim.room,
        claim.filePath,
        claim.agentId,
        claim.agentName,
        claim.reason ?? null,
        claim.expiresAt,
      );
  }

  releaseClaims(room: string, agentId: string, files?: string[]): number {
    if (!files || files.length === 0) {
      const result = this.db
        .prepare("DELETE FROM file_claims WHERE room = ? AND agent_id = ?")
        .run(room, agentId);
      return Number(result.changes);
    }
    const stmt = this.db.prepare(
      "DELETE FROM file_claims WHERE room = ? AND agent_id = ? AND file_path = ?",
    );
    let total = 0;
    for (const filePath of files) {
      const result = stmt.run(room, agentId, filePath);
      total += Number(result.changes);
    }
    return total;
  }
}
