import { Database } from "bun:sqlite";
import { appendFileSync, chmodSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import type {
  AgentId,
  ConfigProvider,
  ConfigPutResult,
  ConfigResolution,
  ConfigToken,
  ContextCompactionRecord,
  DurableRunEvent,
  DurableStore,
  EventCursor,
  EventId,
  JsonObject,
  Message,
  MessageId,
  OwnedStore,
  OwnerLease,
  OwnerToken,
  RunId,
  RunRecord,
  RunState,
  ToolCallId,
  ToolCallSnapshot,
} from "./contracts";
import {
  configurationSnapshotDigest,
  deserializeConfigurationSnapshot,
  isConfigurationSnapshot,
  isNormalizedAgentConfiguration,
  normalizeAgentConfiguration,
  serializeConfigurationSnapshot,
  type AgentConfiguration,
  type ConfigurationSnapshot,
} from "./configuration-snapshot";
import { assertConfigIdentity } from "./config-identity";
import { assertUtf8ByteLimit } from "./json";
import { RuntimeError } from "./errors";
import { createId, createTimestamp } from "../utils";
import type { InMemoryStoreState } from "./durable-store";
import {
  buildDurableEvent,
  buildEventBase,
  DurableStoreCore,
  isOperationReceiptForRun,
} from "./store-kernel";
import type {
  EventDraft,
  IdempotencyReceipt,
  OwnerState,
  StoredAgent,
  StoredRun,
  StoredToolCall,
  StoreRepository,
} from "./store-kernel";

const SCHEMA_VALUE = "rowan:1";
const OWNER_SINGLETON = 1;
const RETENTION_FLOOR_KEY = "retention_floor";
const AGENT_COLUMNS = "id, agent_sequence, metadata_json, parent_agent_id, config_token, config_identity, created_at, activated_at, updated_at";

const CANONICAL_TABLES = [
  "agents",
  "config_operations",
  "config_snapshots",
  "consumer_checkpoints",
  "context_compactions",
  "history_seeds",
  "idempotency",
  "input_requests",
  "messages",
  "operation_receipts",
  "run_events",
  "runs",
  "runtime_meta",
  "runtime_owner",
  "tool_calls",
] as const;

const CANONICAL_SCHEMA_SQL = `
  CREATE TABLE runtime_meta (
    key TEXT PRIMARY KEY NOT NULL,
    value TEXT NOT NULL
  );
  CREATE TABLE runtime_owner (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    owner_id TEXT,
    owner_token TEXT,
    epoch INTEGER NOT NULL,
    expires_at INTEGER,
    released_epoch INTEGER
  );
  CREATE TABLE agents (
    id TEXT PRIMARY KEY NOT NULL,
    agent_sequence INTEGER NOT NULL,
    metadata_json TEXT,
    parent_agent_id TEXT,
    config_token TEXT,
    config_identity TEXT,
    created_at TEXT NOT NULL,
    activated_at TEXT,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE config_snapshots (
    token TEXT PRIMARY KEY NOT NULL,
    agent_id TEXT NOT NULL,
    identity TEXT NOT NULL,
    digest TEXT NOT NULL,
    config_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (agent_id, identity, digest)
  );
  CREATE TABLE config_operations (
    operation_id TEXT PRIMARY KEY NOT NULL,
    agent_id TEXT NOT NULL,
    identity TEXT NOT NULL,
    digest TEXT NOT NULL,
    token TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (agent_id, identity, digest)
  );
  CREATE TABLE runs (
    id TEXT PRIMARY KEY NOT NULL,
    agent_id TEXT NOT NULL,
    agent_sequence INTEGER NOT NULL,
    state TEXT NOT NULL,
    revision INTEGER NOT NULL,
    payload_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (agent_id, agent_sequence)
  );
  CREATE TABLE messages (
    id TEXT PRIMARY KEY NOT NULL,
    agent_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    sequence_within_run INTEGER NOT NULL,
    role TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (run_id, sequence_within_run)
  );
  CREATE TABLE input_requests (
    id TEXT PRIMARY KEY NOT NULL,
    run_id TEXT NOT NULL UNIQUE,
    payload_json TEXT NOT NULL
  );
  CREATE TABLE tool_calls (
    id TEXT PRIMARY KEY NOT NULL,
    run_id TEXT NOT NULL,
    execution_id TEXT NOT NULL,
    state TEXT NOT NULL,
    payload_json TEXT NOT NULL
  );
  CREATE TABLE run_events (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    run_id TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE consumer_checkpoints (
    consumer_id TEXT PRIMARY KEY NOT NULL,
    sequence INTEGER NOT NULL,
    event_id TEXT,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE idempotency (
    scope TEXT PRIMARY KEY NOT NULL,
    payload_json TEXT NOT NULL,
    result_json TEXT NOT NULL
  );
  CREATE TABLE operation_receipts (
    operation_key TEXT PRIMARY KEY NOT NULL,
    payload_json TEXT NOT NULL,
    result_json TEXT NOT NULL
  );
  CREATE TABLE history_seeds (
    agent_id TEXT NOT NULL,
    sequence INTEGER NOT NULL,
    payload_json TEXT NOT NULL,
    PRIMARY KEY (agent_id, sequence)
  );
  CREATE TABLE context_compactions (
    agent_id TEXT PRIMARY KEY NOT NULL,
    payload_json TEXT NOT NULL
  );
  CREATE INDEX agents_created_idx ON agents (created_at, id);
  CREATE INDEX config_snapshots_agent_idx ON config_snapshots (agent_id, created_at);
  CREATE INDEX config_operations_agent_idx ON config_operations (agent_id, created_at);
  CREATE INDEX runs_active_idx ON runs (agent_id, state, agent_sequence);
  CREATE INDEX messages_run_idx ON messages (run_id, sequence_within_run);
  CREATE INDEX input_requests_run_idx ON input_requests (run_id);
  CREATE INDEX tool_calls_run_idx ON tool_calls (run_id, execution_id);
  CREATE INDEX run_events_run_idx ON run_events (run_id, sequence);
  CREATE INDEX history_seeds_agent_idx ON history_seeds (agent_id, sequence);
`;

type SqlParam = string | number | null;
type SessionArchiveEntry = { agentId: AgentId; value: unknown };

type OwnerRow = {
  owner_id: string | null;
  owner_token: string | null;
  epoch: number;
  expires_at: number | null;
  released_epoch: number | null;
};

type AgentRow = {
  id: string;
  agent_sequence: number;
  metadata_json: string | null;
  parent_agent_id: string | null;
  config_token: string | null;
  config_identity: string | null;
  created_at: string;
  activated_at: string | null;
  updated_at: string;
};

type PayloadRow = { payload_json: string };
type ConfigOperationRow = { agent_id: string; identity: string; digest: string; token: string };
type ConfigSnapshotRow = { agent_id: string; identity: string; config_json: string };

function parseJson<T>(value: string): T {
  return JSON.parse(value) as T;
}

function agentFromRow(row: AgentRow): StoredAgent {
  return {
    id: row.id as AgentId,
    ...(row.metadata_json === null ? {} : { metadata: parseJson<JsonObject>(row.metadata_json) }),
    ...(row.parent_agent_id === null ? {} : { parentAgentId: row.parent_agent_id as AgentId }),
    ...(row.config_token === null ? {} : { currentConfigToken: row.config_token as ConfigToken }),
    ...(row.config_identity === null ? {} : { currentConfigIdentity: row.config_identity }),
    createdAt: row.created_at,
    ...(row.activated_at === null ? {} : { activatedAt: row.activated_at }),
    updatedAt: row.updated_at,
  };
}

function ownerLeaseFromRow(row: OwnerRow): OwnerLease | undefined {
  if (!row.owner_id || !row.owner_token || row.expires_at === null) return undefined;
  return {
    ownerId: row.owner_id,
    token: row.owner_token as OwnerToken,
    epoch: row.epoch,
    expiresAt: new Date(row.expires_at).toISOString(),
  };
}

function normalizeStoredConfig(
  config: AgentConfiguration | ConfigurationSnapshot,
): AgentConfiguration | ConfigurationSnapshot {
  return isConfigurationSnapshot(config)
    ? config
    : isNormalizedAgentConfiguration(config)
      ? config
      : normalizeAgentConfiguration(config);
}

function unsupportedStoreVersion(found: string | null): RuntimeError<"unsupported_store_version"> {
  const error = new RuntimeError("unsupported_store_version", { found, supported: SCHEMA_VALUE });
  error.message = `Unsupported Rowan runtime database (found ${JSON.stringify(found)}, supported ${JSON.stringify(SCHEMA_VALUE)}). Delete or move aside the existing database and recreate it.`;
  return error;
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

function assertOperationId(operationId: string): void {
  if (typeof operationId !== "string" || operationId.trim() === "") {
    throw new TypeError("operationId must be a non-blank string");
  }
  assertUtf8ByteLimit(operationId, 512, "operationId");
}

class SqliteRepository implements StoreRepository {
  private pendingArchive: SessionArchiveEntry[] | undefined;
  private pendingLiveConfigs: { token: ConfigToken; agentId: AgentId; config: AgentConfiguration | ConfigurationSnapshot }[] | undefined;
  private readonly liveSnapshots = new Map<ConfigToken, { agentId: AgentId; config: AgentConfiguration | ConfigurationSnapshot }>();
  private configured = false;

  constructor(
    readonly database: Database,
    readonly archiveRoot: string,
  ) {}

  private get<T>(sql: string, ...params: SqlParam[]): T | null {
    return this.database.query(sql).get(...params) as T | null;
  }

  private all<T>(sql: string, ...params: SqlParam[]): T[] {
    return this.database.query(sql).all(...params) as T[];
  }

  private run(sql: string, ...params: SqlParam[]): { changes: number; lastInsertRowid: number } {
    const result = this.database.query(sql).run(...params);
    return { changes: result.changes, lastInsertRowid: Number(result.lastInsertRowid) };
  }

  tableNames(): string[] {
    return this.all<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    ).map((row) => row.name);
  }

  ensureStorage(): void {
    const tables = this.tableNames();
    if (tables.length === 0) {
      this.withWrite(() => {
        for (const statement of CANONICAL_SCHEMA_SQL.split(";")) {
          const sql = statement.trim();
          if (sql.length > 0) this.database.run(sql);
        }
        const insertMeta = this.database.prepare("INSERT INTO runtime_meta (key, value) VALUES (?, ?)");
        insertMeta.run("schema", SCHEMA_VALUE);
        insertMeta.run("incarnation", createId("store"));
        insertMeta.run(RETENTION_FLOOR_KEY, "1");
        this.database.run(
          "INSERT INTO runtime_owner (singleton, owner_id, owner_token, epoch, expires_at, released_epoch) VALUES (?, NULL, NULL, 0, NULL, NULL)",
          [OWNER_SINGLETON],
        );
      });
      this.configure();
      return;
    }
    this.validateSchema(tables);
    this.configure();
  }

  private validateSchema(tables: readonly string[]): void {
    const tableSet = new Set(tables);
    const expected = new Set<string>(CANONICAL_TABLES);
    let schema: string | null = null;
    if (tableSet.has("runtime_meta")) {
      schema = this.get<{ value: string }>("SELECT value FROM runtime_meta WHERE key = 'schema'")?.value
        ?? this.get<{ value: string }>("SELECT value FROM runtime_meta WHERE key = 'schema_version'")?.value
        ?? null;
    }
    const complete = tableSet.size === expected.size && [...expected].every((t) => tableSet.has(t));
    if (schema !== SCHEMA_VALUE || !complete) {
      const found = schema === SCHEMA_VALUE
        ? [
            ...[...expected].filter((t) => !tableSet.has(t)).sort().map((t) => `missing:${t}`),
            ...tables.filter((t) => !expected.has(t)).sort().map((t) => `unexpected:${t}`),
          ].join(",")
        : (schema ?? (tables.length > 0 ? tables.join(",") : null));
      throw unsupportedStoreVersion(found);
    }
  }

  private configure(): void {
    if (this.configured) return;
    this.database.run("PRAGMA foreign_keys = ON");
    this.database.run("PRAGMA busy_timeout = 5000");
    this.database.run("PRAGMA journal_mode = WAL");
    this.database.run("PRAGMA synchronous = NORMAL");
    this.configured = true;
  }

  withWrite<T>(fn: () => T): T {
    if (this.pendingArchive !== undefined) return fn();
    this.database.run("BEGIN IMMEDIATE");
    const entries: SessionArchiveEntry[] = [];
    const liveConfigs: { token: ConfigToken; agentId: AgentId; config: AgentConfiguration | ConfigurationSnapshot }[] = [];
    this.pendingArchive = entries;
    this.pendingLiveConfigs = liveConfigs;
    let result: T;
    try {
      result = fn();
      this.database.run("COMMIT");
    } catch (error) {
      try {
        this.database.run("ROLLBACK");
      } catch {
        // Preserve original error when SQLite already rolled back.
      }
      throw error;
    } finally {
      this.pendingArchive = undefined;
      this.pendingLiveConfigs = undefined;
    }
    for (const item of liveConfigs) {
      this.liveSnapshots.set(item.token, { agentId: item.agentId, config: item.config });
    }
    this.appendSessionArchive(entries);
    return result;
  }

  withRead<T>(fn: () => T): T {
    return fn();
  }

  incarnation(): string {
    return this.get<{ value: string }>("SELECT value FROM runtime_meta WHERE key = 'incarnation'")?.value ?? "";
  }

  retentionFloor(): number {
    const raw = this.get<{ value: string }>("SELECT value FROM runtime_meta WHERE key = ?", RETENTION_FLOOR_KEY)?.value;
    return Math.max(1, Number(raw ?? "1"));
  }

  setRetentionFloor(floor: number): void {
    this.run(
      "INSERT INTO runtime_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      RETENTION_FLOOR_KEY,
      String(floor),
    );
  }

  getOwnerState(): OwnerState {
    const row = this.get<OwnerRow>(
      "SELECT owner_id, owner_token, epoch, expires_at, released_epoch FROM runtime_owner WHERE singleton = ?",
      OWNER_SINGLETON,
    )!;
    return {
      ...(ownerLeaseFromRow(row) ? { lease: ownerLeaseFromRow(row)! } : {}),
      epoch: row.epoch,
      ...(row.released_epoch === null ? {} : { releasedEpoch: row.released_epoch }),
    };
  }

  setOwnerState(state: OwnerState): void {
    this.run(
      "UPDATE runtime_owner SET owner_id = ?, owner_token = ?, epoch = ?, expires_at = ?, released_epoch = ? WHERE singleton = ?",
      state.lease?.ownerId ?? null,
      state.lease?.token ?? null,
      state.epoch,
      state.lease ? Date.parse(state.lease.expiresAt) : null,
      state.releasedEpoch ?? null,
      OWNER_SINGLETON,
    );
  }

  getAgent(agentId: AgentId): StoredAgent | undefined {
    const row = this.get<AgentRow>(`SELECT ${AGENT_COLUMNS} FROM agents WHERE id = ?`, agentId);
    return row ? agentFromRow(row) : undefined;
  }

  getAgentSequence(agentId: AgentId): number {
    return this.get<{ agent_sequence: number }>("SELECT agent_sequence FROM agents WHERE id = ?", agentId)?.agent_sequence ?? 0;
  }

  listAgents(): StoredAgent[] {
    return this.all<AgentRow>(`SELECT ${AGENT_COLUMNS} FROM agents ORDER BY created_at ASC, id ASC`).map(agentFromRow);
  }

  upsertAgent(agent: StoredAgent, nextSequence: number): void {
    this.run(
      `INSERT INTO agents (${AGENT_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         agent_sequence = excluded.agent_sequence,
         metadata_json = excluded.metadata_json,
         parent_agent_id = excluded.parent_agent_id,
         config_token = excluded.config_token,
         config_identity = excluded.config_identity,
         activated_at = excluded.activated_at,
         updated_at = excluded.updated_at`,
      agent.id,
      nextSequence,
      agent.metadata === undefined ? null : JSON.stringify(agent.metadata),
      agent.parentAgentId ?? null,
      agent.currentConfigToken ?? null,
      agent.currentConfigIdentity ?? null,
      agent.createdAt,
      agent.activatedAt ?? null,
      agent.updatedAt,
    );
  }

  deleteAgent(agentId: AgentId): void {
    this.run("DELETE FROM agents WHERE id = ?", agentId);
  }

  getRun(runId: RunId): StoredRun | undefined {
    const row = this.get<PayloadRow>("SELECT payload_json FROM runs WHERE id = ?", runId);
    return row ? parseJson<StoredRun>(row.payload_json) : undefined;
  }

  listRuns(filter?: { agentId?: AgentId; states?: readonly RunState[] }): StoredRun[] {
    const clauses: string[] = [];
    const params: SqlParam[] = [];
    if (filter?.agentId !== undefined) {
      clauses.push("agent_id = ?");
      params.push(filter.agentId);
    }
    if (filter?.states && filter.states.length > 0) {
      clauses.push(`state IN (${filter.states.map(() => "?").join(", ")})`);
      params.push(...filter.states);
    } else if (filter?.states && filter.states.length === 0) {
      return [];
    }
    const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
    return this.all<PayloadRow>(
      `SELECT payload_json FROM runs${where} ORDER BY agent_sequence ASC, id ASC`,
      ...params,
    ).map((row) => parseJson<StoredRun>(row.payload_json));
  }

  findWaitingRun(agentId: AgentId): StoredRun | undefined {
    const row = this.get<PayloadRow>(
      "SELECT payload_json FROM runs WHERE agent_id = ? AND state = 'input_required' ORDER BY agent_sequence ASC, id ASC LIMIT 1",
      agentId,
    );
    return row ? parseJson<StoredRun>(row.payload_json) : undefined;
  }

  upsertRun(run: StoredRun): void {
    this.run(
      `INSERT INTO runs (id, agent_id, agent_sequence, state, revision, payload_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         agent_id = excluded.agent_id,
         agent_sequence = excluded.agent_sequence,
         state = excluded.state,
         revision = excluded.revision,
         payload_json = excluded.payload_json,
         created_at = excluded.created_at,
         updated_at = excluded.updated_at`,
      run.id,
      run.agentId,
      run.agentSequence,
      run.state,
      run.revision,
      JSON.stringify(run),
      run.createdAt,
      run.updatedAt,
    );
  }

  deleteRuns(runIds: readonly RunId[]): void {
    for (const runId of runIds) {
      this.run("DELETE FROM runs WHERE id = ?", runId);
      this.run("DELETE FROM input_requests WHERE run_id = ?", runId);
    }
  }

  deleteRunsForAgent(agentId: AgentId): void {
    for (const row of this.all<{ id: string }>("SELECT id FROM runs WHERE agent_id = ?", agentId)) {
      this.run("DELETE FROM input_requests WHERE run_id = ?", row.id);
    }
    this.run("DELETE FROM runs WHERE agent_id = ?", agentId);
  }

  listMessagesForRun(runId: RunId): Message[] {
    return this.all<PayloadRow>(
      "SELECT payload_json FROM messages WHERE run_id = ? ORDER BY sequence_within_run ASC",
      runId,
    ).map((row) => parseJson<Message>(row.payload_json));
  }

  listMessagesForAgent(agentId: AgentId): Message[] {
    return this.all<PayloadRow>(
      "SELECT payload_json FROM messages WHERE agent_id = ? ORDER BY sequence_within_run ASC",
      agentId,
    ).map((row) => parseJson<Message>(row.payload_json));
  }

  listAllMessages(): Message[] {
    return this.all<PayloadRow>("SELECT payload_json FROM messages").map((row) => parseJson<Message>(row.payload_json));
  }

  hasMessage(messageId: MessageId): boolean {
    return this.get<{ id: string }>("SELECT id FROM messages WHERE id = ?", messageId) !== null;
  }

  getMessage(messageId: MessageId): Message | undefined {
    const row = this.get<PayloadRow>("SELECT payload_json FROM messages WHERE id = ?", messageId);
    return row ? parseJson<Message>(row.payload_json) : undefined;
  }

  nextMessageSequence(runId: RunId): number {
    const row = this.get<{ next_seq: number }>(
      "SELECT COALESCE(MAX(sequence_within_run), -1) + 1 AS next_seq FROM messages WHERE run_id = ?",
      runId,
    );
    return row?.next_seq ?? 0;
  }

  upsertMessage(message: Message): void {
    this.run(
      `INSERT INTO messages (id, agent_id, run_id, sequence_within_run, role, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         agent_id = excluded.agent_id,
         run_id = excluded.run_id,
         sequence_within_run = excluded.sequence_within_run,
         role = excluded.role,
         payload_json = excluded.payload_json,
         created_at = excluded.created_at`,
      message.id,
      message.agentId,
      message.runId,
      message.sequenceWithinRun,
      message.role,
      JSON.stringify(message),
      message.createdAt,
    );
  }

  deleteMessages(messageIds: readonly MessageId[]): void {
    for (const id of messageIds) this.run("DELETE FROM messages WHERE id = ?", id);
  }

  deleteMessagesForAgent(agentId: AgentId): void {
    this.run("DELETE FROM messages WHERE agent_id = ?", agentId);
  }

  getToolCall(toolCallId: ToolCallId): StoredToolCall | undefined {
    const row = this.get<PayloadRow>("SELECT payload_json FROM tool_calls WHERE id = ?", toolCallId);
    return row ? parseJson<StoredToolCall>(row.payload_json) : undefined;
  }

  listToolCallsForRun(runId: RunId): StoredToolCall[] {
    return this.all<PayloadRow>("SELECT payload_json FROM tool_calls WHERE run_id = ?", runId)
      .map((row) => parseJson<StoredToolCall>(row.payload_json));
  }

  listToolCallsForAgent(agentId: AgentId): StoredToolCall[] {
    return this.all<PayloadRow>("SELECT payload_json FROM tool_calls")
      .map((row) => parseJson<StoredToolCall>(row.payload_json))
      .filter((tc) => tc.agentId === agentId);
  }

  listAllToolCalls(): StoredToolCall[] {
    return this.all<PayloadRow>("SELECT payload_json FROM tool_calls")
      .map((row) => parseJson<StoredToolCall>(row.payload_json));
  }

  upsertToolCall(toolCall: StoredToolCall): void {
    this.run(
      `INSERT INTO tool_calls (id, run_id, execution_id, state, payload_json)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         run_id = excluded.run_id,
         execution_id = excluded.execution_id,
         state = excluded.state,
         payload_json = excluded.payload_json`,
      toolCall.id,
      toolCall.runId,
      toolCall.executionId ?? "",
      toolCall.status ?? toolCall.state ?? "pending",
      JSON.stringify(toolCall),
    );
  }

  deleteToolCallsForRuns(runIds: readonly RunId[]): void {
    for (const runId of runIds) this.run("DELETE FROM tool_calls WHERE run_id = ?", runId);
  }

  deleteToolCallsForAgent(agentId: AgentId): void {
    for (const row of this.all<{ id: string }>("SELECT id FROM runs WHERE agent_id = ?", agentId)) {
      this.run("DELETE FROM tool_calls WHERE run_id = ?", row.id);
    }
  }

  eventSequence(): number {
    const seqRow = this.get<{ seq: number }>("SELECT seq FROM sqlite_sequence WHERE name = 'run_events'");
    if (seqRow) return seqRow.seq;
    return this.get<{ max_seq: number }>("SELECT COALESCE(MAX(sequence), 0) AS max_seq FROM run_events")?.max_seq ?? 0;
  }

  appendEvent(
    run: Pick<RunRecord, "agentId" | "id" | "metadata">,
    runRevision: number,
    draft: EventDraft,
  ): DurableRunEvent {
    const id = createId("evt") as EventId;
    const createdAt = createTimestamp();
    const inserted = this.run(
      "INSERT INTO run_events (id, run_id, payload_json, created_at) VALUES (?, ?, '{}', ?)",
      id,
      run.id,
      createdAt,
    );
    const seq = inserted.lastInsertRowid;
    const incarnation = this.incarnation();
    const base = buildEventBase({
      id,
      cursor: `${incarnation}:${seq}` as EventCursor,
      createdAt,
      run,
      runRevision,
    });
    const event = buildDurableEvent(base, draft);
    this.run("UPDATE run_events SET payload_json = ? WHERE sequence = ?", JSON.stringify(event), seq);
    if (this.pendingArchive) {
      this.pendingArchive.push({ agentId: event.agentId, value: { schemaVersion: 1, kind: "rowan_event", event } });
    }
    return event;
  }

  listEvents(afterSequence?: number): DurableRunEvent[] {
    const rows = afterSequence === undefined
      ? this.all<PayloadRow>("SELECT payload_json FROM run_events ORDER BY sequence ASC")
      : this.all<PayloadRow>("SELECT payload_json FROM run_events WHERE sequence > ? ORDER BY sequence ASC", afterSequence);
    return rows.map((row) => parseJson<DurableRunEvent>(row.payload_json));
  }

  lastEventCursorForRun(runId: RunId): EventCursor | undefined {
    const row = this.get<{ sequence: number; payload_json: string }>(
      "SELECT sequence, payload_json FROM run_events WHERE run_id = ? ORDER BY sequence DESC LIMIT 1",
      runId,
    );
    if (!row) return undefined;
    try {
      const parsed = parseJson<Partial<DurableRunEvent>>(row.payload_json);
      if (typeof parsed.cursor === "string") return parsed.cursor;
    } catch {
      // Fall back to row sequence.
    }
    return `${this.incarnation()}:${row.sequence}` as EventCursor;
  }

  deleteEventsThrough(sequence: number): number {
    return this.run("DELETE FROM run_events WHERE sequence <= ?", sequence).changes;
  }

  deleteEventsForAgent(agentId: AgentId): void {
    for (const row of this.all<{ id: string }>("SELECT id FROM runs WHERE agent_id = ?", agentId)) {
      this.run("DELETE FROM run_events WHERE run_id = ?", row.id);
    }
  }

  listConsumerCheckpoints(): [string, EventCursor][] {
    const incarnation = this.incarnation();
    return this.all<{ consumer_id: string; sequence: number }>(
      "SELECT consumer_id, sequence FROM consumer_checkpoints",
    ).map((row) => [row.consumer_id, `${incarnation}:${row.sequence}` as EventCursor]);
  }

  getConsumerCheckpoint(consumerId: string): EventCursor | undefined {
    const row = this.get<{ sequence: number }>(
      "SELECT sequence FROM consumer_checkpoints WHERE consumer_id = ?",
      consumerId,
    );
    return row ? (`${this.incarnation()}:${row.sequence}` as EventCursor) : undefined;
  }

  upsertConsumerCheckpoint(consumerId: string, cursor: EventCursor): void {
    const seq = Number(String(cursor).split(":")[1]);
    this.run(
      `INSERT INTO consumer_checkpoints (consumer_id, sequence, event_id, updated_at)
       VALUES (?, ?, NULL, ?)
       ON CONFLICT(consumer_id) DO UPDATE SET sequence = excluded.sequence, updated_at = excluded.updated_at`,
      consumerId,
      seq,
      createTimestamp(),
    );
  }

  deleteConsumerCheckpoints(consumerIds: readonly string[]): void {
    for (const id of consumerIds) this.run("DELETE FROM consumer_checkpoints WHERE consumer_id = ?", id);
  }

  getIdempotency(key: string): IdempotencyReceipt | undefined {
    const row = this.get<{ payload_json: string; result_json: string }>(
      "SELECT payload_json, result_json FROM idempotency WHERE scope = ?",
      key,
    );
    return row ? { payload: row.payload_json, result: parseJson(row.result_json) } : undefined;
  }

  putIdempotency(key: string, receipt: IdempotencyReceipt): void {
    this.run(
      `INSERT INTO idempotency (scope, payload_json, result_json) VALUES (?, ?, ?)
       ON CONFLICT(scope) DO UPDATE SET payload_json = excluded.payload_json, result_json = excluded.result_json`,
      key,
      receipt.payload,
      JSON.stringify(receipt.result),
    );
  }

  deleteIdempotencyForAgent(agentId: AgentId, runIds: ReadonlySet<RunId>): void {
    const matchers = [...runIds].map(String);
    for (const row of this.all<{ scope: string }>("SELECT scope FROM idempotency")) {
      if (row.scope.includes(agentId) || matchers.some((id) => row.scope.includes(id))) {
        this.run("DELETE FROM idempotency WHERE scope = ?", row.scope);
      }
    }
  }

  getOperationReceipt(key: string): IdempotencyReceipt | undefined {
    const row = this.get<{ payload_json: string; result_json: string }>(
      "SELECT payload_json, result_json FROM operation_receipts WHERE operation_key = ?",
      key,
    );
    return row ? { payload: row.payload_json, result: parseJson(row.result_json) } : undefined;
  }

  putOperationReceipt(key: string, receipt: IdempotencyReceipt): void {
    this.run(
      `INSERT INTO operation_receipts (operation_key, payload_json, result_json) VALUES (?, ?, ?)
       ON CONFLICT(operation_key) DO UPDATE SET payload_json = excluded.payload_json, result_json = excluded.result_json`,
      key,
      receipt.payload,
      JSON.stringify(receipt.result),
    );
  }

  deleteOperationReceipt(key: string): void {
    this.run("DELETE FROM operation_receipts WHERE operation_key = ?", key);
  }

  listOperationReceipts(): [string, IdempotencyReceipt][] {
    return this.all<{ operation_key: string; payload_json: string; result_json: string }>(
      "SELECT operation_key, payload_json, result_json FROM operation_receipts",
    ).map((row) => [row.operation_key, { payload: row.payload_json, result: parseJson(row.result_json) }]);
  }

  getHistorySeed(agentId: AgentId): readonly Message[] {
    return this.all<PayloadRow>(
      "SELECT payload_json FROM history_seeds WHERE agent_id = ? ORDER BY sequence ASC",
      agentId,
    ).map((row) => parseJson<Message>(row.payload_json));
  }

  putHistorySeed(agentId: AgentId, messages: readonly Message[]): void {
    this.run("DELETE FROM history_seeds WHERE agent_id = ?", agentId);
    const insert = this.database.prepare(
      "INSERT INTO history_seeds (agent_id, sequence, payload_json) VALUES (?, ?, ?)",
    );
    messages.forEach((msg, index) => insert.run(agentId, index, JSON.stringify(msg)));
  }

  deleteHistorySeed(agentId: AgentId): void {
    this.run("DELETE FROM history_seeds WHERE agent_id = ?", agentId);
  }

  getContextCompaction(agentId: AgentId): ContextCompactionRecord | undefined {
    const row = this.get<PayloadRow>("SELECT payload_json FROM context_compactions WHERE agent_id = ?", agentId);
    return row ? parseJson<ContextCompactionRecord>(row.payload_json) : undefined;
  }

  upsertContextCompaction(record: ContextCompactionRecord): void {
    this.run(
      `INSERT INTO context_compactions (agent_id, payload_json) VALUES (?, ?)
       ON CONFLICT(agent_id) DO UPDATE SET payload_json = excluded.payload_json`,
      record.agentId,
      JSON.stringify(record),
    );
    if (this.pendingArchive) {
      this.pendingArchive.push({ agentId: record.agentId, value: { schemaVersion: 1, kind: "context_compacted", record } });
    }
  }

  deleteContextCompaction(agentId: AgentId): void {
    this.run("DELETE FROM context_compactions WHERE agent_id = ?", agentId);
  }

  putConfigSnapshot(input: {
    agentId: AgentId;
    config: AgentConfiguration | ConfigurationSnapshot;
    operationId: string;
  }): ConfigPutResult {
    const config = normalizeStoredConfig(input.config);
    assertConfigIdentity(config.identity);
    assertOperationId(input.operationId);
    const digest = configurationSnapshotDigest(config);
    const previous = this.get<ConfigOperationRow>(
      "SELECT agent_id, identity, digest, token FROM config_operations WHERE operation_id = ?",
      input.operationId,
    );
    if (previous) {
      return previous.agent_id === input.agentId && previous.identity === config.identity && previous.digest === digest
        ? { kind: "stored", token: previous.token as ConfigToken }
        : { kind: "identity_conflict" };
    }
    const existing = this.get<{ token: string }>(
      "SELECT token FROM config_snapshots WHERE agent_id = ? AND identity = ? AND digest = ?",
      input.agentId,
      config.identity,
      digest,
    );
    if (existing) return { kind: "stored", token: existing.token as ConfigToken };

    const serialized = serializeConfigurationSnapshot(config);
    assertUtf8ByteLimit(serialized, 4 * 1024 * 1024, "config snapshot");
    const token = createId("cfg") as ConfigToken;
    const createdAt = createTimestamp();
    this.run(
      "INSERT INTO config_snapshots (token, agent_id, identity, digest, config_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      token,
      input.agentId,
      config.identity,
      digest,
      serialized,
      createdAt,
    );
    this.run(
      "INSERT INTO config_operations (operation_id, agent_id, identity, digest, token, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      input.operationId,
      input.agentId,
      config.identity,
      digest,
      token,
      createdAt,
    );
    if (this.pendingLiveConfigs) {
      this.pendingLiveConfigs.push({ token, agentId: input.agentId, config });
    } else {
      this.liveSnapshots.set(token, { agentId: input.agentId, config });
    }
    return { kind: "stored", token };
  }

  resolveConfigSnapshot(agentId: AgentId, token: ConfigToken): ConfigResolution {
    const live = this.liveSnapshots.get(token);
    if (live) {
      if (live.agentId !== agentId) return { kind: "unavailable", reason: "Config Token belongs to another Agent." };
      return { kind: "available", config: live.config };
    }
    const row = this.get<ConfigSnapshotRow>(
      "SELECT agent_id, identity, config_json FROM config_snapshots WHERE token = ?",
      token,
    );
    if (!row) return { kind: "unavailable", reason: "Config Token is not retained." };
    if (row.agent_id !== agentId) return { kind: "unavailable", reason: "Config Token belongs to another Agent." };
    return { kind: "available", config: deserializeConfigurationSnapshot(row.config_json) };
  }

  deleteConfigForAgent(agentId: AgentId): void {
    this.run("DELETE FROM config_operations WHERE agent_id = ?", agentId);
    this.run("DELETE FROM config_snapshots WHERE agent_id = ?", agentId);
    for (const [token, entry] of this.liveSnapshots) {
      if (entry.agentId === agentId) this.liveSnapshots.delete(token);
    }
  }

  contextArchiveDir(agentId: AgentId): string {
    return join(this.archiveRoot, String(agentId));
  }

  ensureAgentArchive(agentId: AgentId): void {
    mkdirSync(this.archiveRoot, { recursive: true, mode: 0o700 });
    chmodSync(this.archiveRoot, 0o700);
    const archiveDir = this.contextArchiveDir(agentId);
    const toolDir = join(archiveDir, "tool-results");
    mkdirSync(toolDir, { recursive: true, mode: 0o700 });
    chmodSync(archiveDir, 0o700);
    chmodSync(toolDir, 0o700);
  }

  deleteContextArchive(agentId: AgentId): void {
    rmSync(this.contextArchiveDir(agentId), { recursive: true, force: true });
  }

  afterCompact(): void {
    this.database.run("PRAGMA wal_checkpoint(PASSIVE)");
    this.database.run("PRAGMA incremental_vacuum");
  }

  private appendSessionArchive(entries: readonly SessionArchiveEntry[]): void {
    if (entries.length === 0) return;
    mkdirSync(this.archiveRoot, { recursive: true, mode: 0o700 });
    chmodSync(this.archiveRoot, 0o700);
    const linesByAgent = new Map<string, string[]>();
    for (const entry of entries) {
      const id = String(entry.agentId);
      const lines = linesByAgent.get(id) ?? [];
      lines.push(`${JSON.stringify(entry.value)}\n`);
      linesByAgent.set(id, lines);
    }
    for (const [agentId, lines] of linesByAgent) {
      const archiveDir = join(this.archiveRoot, agentId);
      mkdirSync(archiveDir, { recursive: true, mode: 0o700 });
      chmodSync(archiveDir, 0o700);
      const sessionPath = join(archiveDir, "session.jsonl");
      appendFileSync(sessionPath, lines.join(""), { encoding: "utf8", mode: 0o600 });
      chmodSync(sessionPath, 0o600);
    }
  }
}

class SqliteConfigProviderAdapter implements ConfigProvider {
  constructor(private readonly repo: SqliteRepository) {}

  async put(input: {
    agentId: AgentId;
    agentMetadata?: JsonObject;
    config: AgentConfiguration | ConfigurationSnapshot;
    operationId: string;
    signal: AbortSignal;
  }): Promise<ConfigPutResult> {
    throwIfAborted(input.signal);
    return this.repo.withWrite(() => this.repo.putConfigSnapshot(input));
  }

  async resolve(input: {
    agentId: AgentId;
    agentMetadata?: JsonObject;
    token: ConfigToken;
    signal: AbortSignal;
  }): Promise<ConfigResolution> {
    throwIfAborted(input.signal);
    return this.repo.resolveConfigSnapshot(input.agentId, input.token);
  }

  async delete(input: { agentId: AgentId; signal: AbortSignal }): Promise<void> {
    throwIfAborted(input.signal);
    this.repo.withWrite(() => this.repo.deleteConfigForAgent(input.agentId));
  }
}

export class SqliteStore extends DurableStoreCore implements DurableStore {
  private readonly database: Database;
  private readonly sqliteRepo: SqliteRepository;
  private closed = false;

  constructor(filename = ":memory:") {
    // Opening the SQLite handle is the only constructor side effect.
    // Schema inspection, PRAGMAs, and all writes happen in openOwner().
    const database = new Database(filename, { create: true, readwrite: true, strict: true });
    const archiveRoot = filename === ":memory:"
      ? join(tmpdir(), `rowan-context-archives-${crypto.randomUUID()}`)
      : join(dirname(resolve(filename)), "context-archives");
    const repo = new SqliteRepository(database, archiveRoot);
    super(repo, () => repo.ensureStorage(), () => this.assertOpen());
    this.database = database;
    this.sqliteRepo = repo;
  }

  defaultConfigProvider(): ConfigProvider {
    return new SqliteConfigProviderAdapter(this.sqliteRepo);
  }

  contextArchiveDir(agentId: AgentId): string {
    return this.sqliteRepo.contextArchiveDir(agentId);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.database.close();
  }

  exportState(): InMemoryStoreState {
    this.assertOpen();
    if (!this.sqliteRepo.tableNames().includes("runtime_meta")) {
      return {
        incarnation: "",
        agents: [],
        runs: [],
        messages: [],
        toolCalls: [],
        events: [],
        idempotency: [],
        operationReceipts: [],
        historySeeds: [],
        consumerCheckpoints: [],
        retentionFloor: 1,
        nextAgentSequence: [],
        eventSequence: 0,
        contextCompactions: [],
      };
    }
    const repo = this.sqliteRepo;
    const agents = repo.listAgents();
    const nextAgentSequence: [AgentId, number][] = agents.map((a) => [a.id, repo.getAgentSequence(a.id)]);
    const historySeeds: [AgentId, readonly Message[]][] = [];
    const contextCompactions: [AgentId, ContextCompactionRecord][] = [];
    for (const agent of agents) {
      const seed = repo.getHistorySeed(agent.id);
      if (seed.length > 0) historySeeds.push([agent.id, seed]);
      const compaction = repo.getContextCompaction(agent.id);
      if (compaction) contextCompactions.push([agent.id, compaction]);
    }
    const idempotency = this.database
      .query("SELECT scope, payload_json, result_json FROM idempotency")
      .all() as { scope: string; payload_json: string; result_json: string }[];
    return {
      incarnation: repo.incarnation(),
      agents,
      runs: repo.listRuns(),
      messages: repo.listAllMessages(),
      toolCalls: repo.listAllToolCalls() as unknown as ToolCallSnapshot[],
      events: repo.listEvents(),
      idempotency: idempotency.map((r) => [r.scope, { payload: r.payload_json, result: parseJson(r.result_json) }]),
      operationReceipts: repo.listOperationReceipts(),
      historySeeds,
      consumerCheckpoints: repo.listConsumerCheckpoints(),
      retentionFloor: repo.retentionFloor(),
      nextAgentSequence,
      eventSequence: repo.eventSequence(),
      contextCompactions,
    };
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("SqliteStore is closed.");
  }
}
