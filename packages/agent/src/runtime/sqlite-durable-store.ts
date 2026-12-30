import { Database } from "bun:sqlite";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import type {
  AgentId, AgentListCursor, AgentSummary, ConfigProvider, ConfigPutResult, ConfigResolution, ConfigToken,
  ContextCompactionRecord, DurableRunEvent, DurableStore, EventCursor, EventId,
  JsonObject, Message, MessageId, OwnerLease, OwnerToken, Page, RunId, RunListCursor, RunRecord,
  RunState, RunSummary, ToolCallId, ToolCallSnapshot,
} from "./contracts";
import { decodeCursor, encodeCursor, pageLimit } from "./read-models";
import { isTerminalRunState } from "./state-machine";
import { canonicalJson } from "./json";
import {
  configurationSnapshotDigest, ensureNormalizedConfiguration, hydrateConfigurationSnapshotValue,
  serializeConfigurationSnapshotValue, type AgentConfiguration, type ConfigurationSnapshot,
} from "./configuration-snapshot";
import { assertConfigIdentity } from "./config-identity";
import { throwIfAborted } from "./config-provider";
import { assertUtf8ByteLimit } from "./json";
import { RuntimeError } from "./errors";
import { createId, createTimestamp } from "../utils";
import {
  encodeBlob, externalizeLargeValues, hydrateBlobValues, isBlobRef,
  type BlobKind, type BlobPutResult,
} from "./blob-codec";
import type { InMemoryStoreState } from "./durable-store";
import { buildDurableEvent, buildEventBase, DurableStoreCore, inferRunIdForReceipt } from "./store-kernel";
import type {
  EventDraft, IdempotencyReceipt, OwnerState, StoredAgent, StoredRun, StoredToolCall, StoreRepository,
} from "./store-kernel";

const SCHEMA_VALUE = "rowan:1";
const OWNER_SINGLETON = 1;
const RETENTION_FLOOR_KEY = "retention_floor";
const DEFAULT_MAX_ARCHIVE_BYTES = 4 * 1024 * 1024;
const MAX_LIVE_SNAPSHOTS = 64;
const AGENT_COLUMNS = "id, agent_sequence, metadata_json, parent_agent_id, config_token, config_identity, created_at, activated_at, updated_at";

export interface SqliteStoreOptions {
  /** Mirror semantic events to `context-archives/<agentId>/session.jsonl` for debugging. Defaults to `false`. */
  archiveEvents?: boolean;
  /** Maximum byte size of each `session.jsonl` file when `archiveEvents` is enabled. Defaults to 4 MiB. */
  maxArchiveBytes?: number;
}

const CANONICAL_TABLES = [
  "agents", "blob_refs", "blobs", "config_operations", "config_snapshots", "consumer_checkpoints",
  "context_compactions", "history_seeds", "idempotency", "input_requests",
  "messages", "operation_receipts", "run_events", "runs",
  "runtime_meta", "runtime_owner", "tool_calls",
] as const;

const CANONICAL_SCHEMA_SQL = `
  CREATE TABLE runtime_meta (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
  CREATE TABLE runtime_owner (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), owner_id TEXT, owner_token TEXT, epoch INTEGER NOT NULL, expires_at INTEGER, released_epoch INTEGER);
  CREATE TABLE agents (id TEXT PRIMARY KEY NOT NULL, agent_sequence INTEGER NOT NULL, metadata_json TEXT, parent_agent_id TEXT, config_token TEXT, config_identity TEXT, created_at TEXT NOT NULL, activated_at TEXT, updated_at TEXT NOT NULL);
  CREATE TABLE blobs (hash TEXT PRIMARY KEY NOT NULL, codec TEXT NOT NULL, raw_bytes INTEGER NOT NULL, data BLOB NOT NULL, created_at TEXT NOT NULL);
  CREATE TABLE blob_refs (owner_kind TEXT NOT NULL, owner_id TEXT NOT NULL, agent_id TEXT NOT NULL, blob_hash TEXT NOT NULL, PRIMARY KEY (owner_kind, owner_id, blob_hash));
  CREATE TABLE config_snapshots (token TEXT PRIMARY KEY NOT NULL, agent_id TEXT NOT NULL, identity TEXT NOT NULL, digest TEXT NOT NULL, config_json TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE (agent_id, identity, digest));
  CREATE TABLE config_operations (operation_id TEXT PRIMARY KEY NOT NULL, agent_id TEXT NOT NULL, identity TEXT NOT NULL, digest TEXT NOT NULL, token TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE (agent_id, identity, digest));
  CREATE TABLE runs (id TEXT PRIMARY KEY NOT NULL, agent_id TEXT NOT NULL, agent_sequence INTEGER NOT NULL, state TEXT NOT NULL, revision INTEGER NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE (agent_id, agent_sequence));
  CREATE TABLE messages (id TEXT PRIMARY KEY NOT NULL, agent_id TEXT NOT NULL, run_id TEXT NOT NULL, sequence_within_run INTEGER NOT NULL, role TEXT NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE (run_id, sequence_within_run));
  CREATE TABLE input_requests (id TEXT PRIMARY KEY NOT NULL, run_id TEXT NOT NULL UNIQUE, payload_json TEXT NOT NULL);
  CREATE TABLE tool_calls (id TEXT PRIMARY KEY NOT NULL, run_id TEXT NOT NULL, execution_id TEXT NOT NULL, state TEXT NOT NULL, payload_json TEXT NOT NULL);
  CREATE TABLE run_events (sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, run_id TEXT NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL);
  CREATE TABLE consumer_checkpoints (consumer_id TEXT PRIMARY KEY NOT NULL, sequence INTEGER NOT NULL, event_id TEXT, updated_at TEXT NOT NULL);
  CREATE TABLE idempotency (scope TEXT PRIMARY KEY NOT NULL, payload_json TEXT NOT NULL, result_json TEXT NOT NULL);
  CREATE TABLE operation_receipts (operation_key TEXT PRIMARY KEY NOT NULL, payload_json TEXT NOT NULL, result_json TEXT NOT NULL);
  CREATE TABLE history_seeds (agent_id TEXT NOT NULL, sequence INTEGER NOT NULL, payload_json TEXT NOT NULL, PRIMARY KEY (agent_id, sequence));
  CREATE TABLE context_compactions (agent_id TEXT PRIMARY KEY NOT NULL, payload_json TEXT NOT NULL);
  CREATE INDEX agents_created_idx ON agents (created_at, id);
  CREATE INDEX blob_refs_hash_idx ON blob_refs (blob_hash);
  CREATE INDEX blob_refs_agent_idx ON blob_refs (agent_id);
  CREATE INDEX config_snapshots_agent_idx ON config_snapshots (agent_id, created_at);
  CREATE INDEX config_operations_agent_idx ON config_operations (agent_id, created_at);
  CREATE INDEX runs_active_idx ON runs (agent_id, state, agent_sequence);
  CREATE INDEX messages_run_idx ON messages (run_id, sequence_within_run);
  CREATE INDEX input_requests_run_idx ON input_requests (run_id);
  CREATE INDEX tool_calls_run_idx ON tool_calls (run_id, execution_id);
  CREATE INDEX run_events_run_idx ON run_events (run_id, sequence);
  CREATE INDEX history_seeds_agent_idx ON history_seeds (agent_id, sequence);
`;

type SqlParam = string | number | Uint8Array | null;
type BlobRow = { codec: string; raw_bytes: number; data: Uint8Array | ArrayBuffer };
type SessionArchiveEntry = { agentId: AgentId; value: unknown };
type LiveConfig = { token: ConfigToken; agentId: AgentId; config: AgentConfiguration | ConfigurationSnapshot };
type PayloadRow = { payload_json: string };
type ReceiptRow = { payload_json: string; result_json: string };
type OwnerRow = { owner_id: string | null; owner_token: string | null; epoch: number; expires_at: number | null; released_epoch: number | null };
type AgentRow = {
  id: string; agent_sequence: number; metadata_json: string | null; parent_agent_id: string | null;
  config_token: string | null; config_identity: string | null; created_at: string; activated_at: string | null; updated_at: string;
};

const parseJson = <T>(value: string): T => JSON.parse(value) as T;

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
  return { ownerId: row.owner_id, token: row.owner_token as OwnerToken, epoch: row.epoch, expiresAt: new Date(row.expires_at).toISOString() };
}

function unsupportedStoreVersion(found: string | null): RuntimeError<"unsupported_store_version"> {
  const error = new RuntimeError("unsupported_store_version", { found, supported: SCHEMA_VALUE });
  error.message = `Unsupported Rowan runtime database (found ${JSON.stringify(found)}, supported ${JSON.stringify(SCHEMA_VALUE)}). Delete or move aside the existing database and recreate it.`;
  return error;
}

function assertOperationId(operationId: string): void {
  if (typeof operationId !== "string" || operationId.trim() === "") throw new TypeError("operationId must be a non-blank string");
  assertUtf8ByteLimit(operationId, 512, "operationId");
}

function hasNonSerializableStream(config: AgentConfiguration | ConfigurationSnapshot): boolean {
  return "stream" in config && typeof config.stream === "function";
}

function boundJsonlTail(existing: string, appendedLines: readonly string[], maxBytes: number): string {
  const combinedLines = (existing.length > 0 ? existing.split("\n").filter((line) => line.length > 0) : [])
    .concat(appendedLines.map((line) => line.endsWith("\n") ? line.slice(0, -1) : line));
  const kept: string[] = [];
  let totalBytes = 0;
  for (let i = combinedLines.length - 1; i >= 0; i--) {
    const line = combinedLines[i]!;
    const lineBytes = Buffer.byteLength(line, "utf8") + 1;
    if (lineBytes > maxBytes) continue;
    if (totalBytes + lineBytes > maxBytes) break;
    totalBytes += lineBytes;
    kept.push(line);
  }
  kept.reverse();
  return kept.length > 0 ? `${kept.join("\n")}\n` : "";
}

class SqliteRepository implements StoreRepository {
  readonly returnsFreshObjects = true;
  private pendingArchive: SessionArchiveEntry[] | undefined;
  private pendingArchiveDeletes: AgentId[] | undefined;
  private pendingLiveConfigs: LiveConfig[] | undefined;
  private pendingLiveDeletes: Set<AgentId> | undefined;
  // Retains in-process config objects ONLY when they carry a non-serializable `stream` callback.
  private readonly liveSnapshots = new Map<ConfigToken, { agentId: AgentId; config: AgentConfiguration | ConfigurationSnapshot }>();
  private configured = false;

  constructor(
    readonly database: Database,
    readonly archiveRoot: string,
    private readonly archiveEvents = false,
    private readonly maxArchiveBytes = DEFAULT_MAX_ARCHIVE_BYTES,
  ) {}

  private setLiveSnapshot(token: ConfigToken, entry: { agentId: AgentId; config: AgentConfiguration | ConfigurationSnapshot }): void {
    if (this.liveSnapshots.has(token)) this.liveSnapshots.delete(token);
    this.liveSnapshots.set(token, entry);
    while (this.liveSnapshots.size > MAX_LIVE_SNAPSHOTS) {
      const oldest = this.liveSnapshots.keys().next().value;
      if (oldest === undefined) break;
      this.liveSnapshots.delete(oldest);
    }
  }

  private get<T>(sql: string, ...params: SqlParam[]): T | null {
    return this.database.query(sql).get(...params) as T | null;
  }

  private all<T>(sql: string, ...params: SqlParam[]): T[] {
    return this.database.query(sql).all(...params) as T[];
  }

  private putBlob(raw: Uint8Array, kind: BlobKind): BlobPutResult {
    const encoded = encodeBlob(raw, { kind });
    this.run(
      "INSERT OR IGNORE INTO blobs (hash, codec, raw_bytes, data, created_at) VALUES (?, ?, ?, ?, ?)",
      encoded.hash, encoded.codec, encoded.rawBytes, encoded.data, createTimestamp(),
    );
    return { hash: encoded.hash, codec: encoded.codec, rawBytes: encoded.rawBytes };
  }

  private getBlob(hash: string): { data: Uint8Array; codec: string; rawBytes: number } | undefined {
    const row = this.get<BlobRow>("SELECT codec, raw_bytes, data FROM blobs WHERE hash = ?", hash);
    if (!row) return undefined;
    return {
      codec: row.codec,
      rawBytes: row.raw_bytes,
      data: row.data instanceof Uint8Array ? row.data : new Uint8Array(row.data),
    };
  }

  private gcUnreferencedBlobs(hashes: Iterable<string>): void {
    const unique = hashes instanceof Set ? hashes : new Set(hashes);
    for (const hash of unique) {
      this.run(
        "DELETE FROM blobs WHERE hash = ? AND NOT EXISTS (SELECT 1 FROM blob_refs WHERE blob_hash = blobs.hash)",
        hash,
      );
    }
  }

  private syncBlobRefs(ownerKind: string, ownerId: string, agentId: string, nextHashes: ReadonlySet<string>): void {
    const existingRows = this.all<{ blob_hash: string }>(
      "SELECT blob_hash FROM blob_refs WHERE owner_kind = ? AND owner_id = ?",
      ownerKind, ownerId,
    );
    const removed: string[] = [];
    const existing = new Set<string>();
    for (const row of existingRows) {
      existing.add(row.blob_hash);
      if (!nextHashes.has(row.blob_hash)) {
        this.run(
          "DELETE FROM blob_refs WHERE owner_kind = ? AND owner_id = ? AND blob_hash = ?",
          ownerKind, ownerId, row.blob_hash,
        );
        removed.push(row.blob_hash);
      }
    }
    for (const hash of nextHashes) {
      if (!existing.has(hash)) {
        this.run(
          "INSERT OR IGNORE INTO blob_refs (owner_kind, owner_id, agent_id, blob_hash) VALUES (?, ?, ?, ?)",
          ownerKind, ownerId, agentId, hash,
        );
      }
    }
    if (removed.length > 0) this.gcUnreferencedBlobs(removed);
  }

  private deleteBlobRefsForOwner(ownerKind: string, ownerId: string): void {
    const rows = this.all<{ blob_hash: string }>(
      "SELECT blob_hash FROM blob_refs WHERE owner_kind = ? AND owner_id = ?",
      ownerKind, ownerId,
    );
    if (rows.length === 0) return;
    this.run("DELETE FROM blob_refs WHERE owner_kind = ? AND owner_id = ?", ownerKind, ownerId);
    this.gcUnreferencedBlobs(rows.map((r) => r.blob_hash));
  }

  private deleteBlobRefsForOwners(ownerKind: string, ownerIds: readonly string[]): void {
    if (ownerIds.length === 0) return;
    const hashes: string[] = [];
    for (const ownerId of ownerIds) {
      const rows = this.all<{ blob_hash: string }>(
        "SELECT blob_hash FROM blob_refs WHERE owner_kind = ? AND owner_id = ?",
        ownerKind, ownerId,
      );
      if (rows.length === 0) continue;
      this.run("DELETE FROM blob_refs WHERE owner_kind = ? AND owner_id = ?", ownerKind, ownerId);
      for (const row of rows) hashes.push(row.blob_hash);
    }
    if (hashes.length > 0) this.gcUnreferencedBlobs(hashes);
  }

  private deleteBlobRefsForKindAndAgent(ownerKind: string, agentId: AgentId): void {
    const rows = this.all<{ blob_hash: string }>(
      "SELECT blob_hash FROM blob_refs WHERE owner_kind = ? AND agent_id = ?",
      ownerKind, agentId,
    );
    if (rows.length === 0) return;
    this.run("DELETE FROM blob_refs WHERE owner_kind = ? AND agent_id = ?", ownerKind, agentId);
    this.gcUnreferencedBlobs(rows.map((r) => r.blob_hash));
  }

  private deleteBlobRefsForAgent(agentId: AgentId): void {
    const rows = this.all<{ blob_hash: string }>(
      "SELECT blob_hash FROM blob_refs WHERE agent_id = ?",
      agentId,
    );
    if (rows.length === 0) return;
    this.run("DELETE FROM blob_refs WHERE agent_id = ?", agentId);
    this.gcUnreferencedBlobs(rows.map((r) => r.blob_hash));
  }

  private encodeValue(ownerKind: string, ownerId: string, agentId: string, value: unknown, kind: BlobKind): string {
    const refs = new Set<string>();
    const externalized = externalizeLargeValues(
      value,
      (raw, blobKind) => {
        const stored = this.putBlob(raw, blobKind);
        refs.add(stored.hash);
        return stored;
      },
      { kind },
    );
    this.syncBlobRefs(ownerKind, ownerId, agentId, refs);
    return JSON.stringify(externalized);
  }

  private decodeStringPayload(value: string): string {
    if (!value.startsWith('{"$blob":')) return value;
    try {
      const parsed = parseJson<unknown>(value);
      if (isBlobRef(parsed)) return hydrateBlobValues<string>(parsed, (hash) => this.getBlob(hash));
    } catch { /* raw string */ }
    return value;
  }

  private decodeValue<T>(json: string): T {
    const parsed = parseJson<unknown>(json);
    if (!json.includes("$blob") && !json.includes("$esc")) return parsed as T;
    return hydrateBlobValues<T>(parsed, (hash) => this.getBlob(hash));
  }

  private getPayload<T>(sql: string, ...params: SqlParam[]): T | undefined {
    const row = this.get<PayloadRow>(sql, ...params);
    return row ? this.decodeValue<T>(row.payload_json) : undefined;
  }

  private allPayloads<T>(sql: string, ...params: SqlParam[]): T[] {
    return this.all<PayloadRow>(sql, ...params).map((row) => this.decodeValue<T>(row.payload_json));
  }

  private run(sql: string, ...params: SqlParam[]): { changes: number; lastInsertRowid: number } {
    const result = this.database.query(sql).run(...params);
    return { changes: result.changes, lastInsertRowid: Number(result.lastInsertRowid) };
  }

  private deleteForAgentRuns(table: "input_requests" | "tool_calls" | "run_events", agentId: AgentId): void {
    this.run(`DELETE FROM ${table} WHERE run_id IN (SELECT id FROM runs WHERE agent_id = ?)`, agentId);
  }

  private getReceipt(table: "idempotency" | "operation_receipts", keyCol: "scope" | "operation_key", key: string): IdempotencyReceipt | undefined {
    const row = this.get<ReceiptRow>(`SELECT payload_json, result_json FROM ${table} WHERE ${keyCol} = ?`, key);
    if (!row) return undefined;
    return { payload: this.decodeStringPayload(row.payload_json), result: this.decodeValue(row.result_json) };
  }

  private putReceipt(table: "idempotency" | "operation_receipts", keyCol: "scope" | "operation_key", key: string, receipt: IdempotencyReceipt): void {
    const ownerKind = table === "idempotency" ? "idempotency" : "operation_receipt";
    const resultAgentId = (receipt.result && typeof receipt.result === "object" && "agentId" in receipt.result && typeof (receipt.result as { agentId?: unknown }).agentId === "string")
      ? (receipt.result as { agentId: string }).agentId
      : "";
    const refs = new Set<string>();
    const put = (raw: Uint8Array, blobKind: BlobKind): BlobPutResult => {
      const stored = this.putBlob(raw, blobKind);
      refs.add(stored.hash);
      return stored;
    };
    const encodedPayload = externalizeLargeValues(receipt.payload, put, { kind: "json" });
    const payloadJson = typeof encodedPayload === "string" ? receipt.payload : JSON.stringify(encodedPayload);
    const resultJson = JSON.stringify(externalizeLargeValues(receipt.result, put, { kind: "json" }));
    this.syncBlobRefs(ownerKind, key, resultAgentId, refs);
    this.run(
      `INSERT INTO ${table} (${keyCol}, payload_json, result_json) VALUES (?, ?, ?)
       ON CONFLICT(${keyCol}) DO UPDATE SET payload_json = excluded.payload_json, result_json = excluded.result_json`,
      key, payloadJson, resultJson,
    );
  }

  tableNames(): string[] {
    return this.all<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    ).map((row) => row.name);
  }

  ensureStorage(): void {
    const tables = this.tableNames();
    if (tables.length === 0) {
      this.database.run("PRAGMA auto_vacuum = INCREMENTAL");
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
    const schema = tableSet.has("runtime_meta")
      ? (this.get<{ value: string }>("SELECT value FROM runtime_meta WHERE key = 'schema'")?.value
        ?? this.get<{ value: string }>("SELECT value FROM runtime_meta WHERE key = 'schema_version'")?.value
        ?? null)
      : null;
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
    for (const pragma of ["foreign_keys = ON", "busy_timeout = 5000", "auto_vacuum = INCREMENTAL", "journal_mode = WAL", "synchronous = NORMAL"]) {
      this.database.run(`PRAGMA ${pragma}`);
    }
    this.configured = true;
  }

  withWrite<T>(fn: () => T): T {
    if (this.pendingArchive !== undefined) return fn();
    this.database.run("BEGIN IMMEDIATE");
    const entries: SessionArchiveEntry[] = [];
    const archiveDeletes: AgentId[] = [];
    const liveConfigs: LiveConfig[] = [];
    const liveDeletes = new Set<AgentId>();
    this.pendingArchive = entries;
    this.pendingArchiveDeletes = archiveDeletes;
    this.pendingLiveConfigs = liveConfigs;
    this.pendingLiveDeletes = liveDeletes;
    let result: T;
    try {
      result = fn();
      this.database.run("COMMIT");
    } catch (error) {
      try { this.database.run("ROLLBACK"); } catch { /* preserve original error */ }
      throw error;
    } finally {
      this.pendingArchive = undefined;
      this.pendingArchiveDeletes = undefined;
      this.pendingLiveConfigs = undefined;
      this.pendingLiveDeletes = undefined;
    }
    for (const agentId of liveDeletes) {
      for (const [token, entry] of this.liveSnapshots) {
        if (entry.agentId === agentId) this.liveSnapshots.delete(token);
      }
    }
    for (const item of liveConfigs) this.setLiveSnapshot(item.token, { agentId: item.agentId, config: item.config });
    this.appendSessionArchive(entries);
    for (const agentId of archiveDeletes) {
      rmSync(this.contextArchiveDir(agentId), { recursive: true, force: true });
    }
    return result;
  }

  withRead<T>(fn: () => T): T { return fn(); }

  incarnation(): string {
    return this.get<{ value: string }>("SELECT value FROM runtime_meta WHERE key = 'incarnation'")?.value ?? "";
  }

  retentionFloor(): number {
    return Math.max(1, Number(this.get<{ value: string }>("SELECT value FROM runtime_meta WHERE key = ?", RETENTION_FLOOR_KEY)?.value ?? "1"));
  }

  setRetentionFloor(floor: number): void {
    this.run("INSERT INTO runtime_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", RETENTION_FLOOR_KEY, String(floor));
  }

  getOwnerState(): OwnerState {
    const row = this.get<OwnerRow>("SELECT owner_id, owner_token, epoch, expires_at, released_epoch FROM runtime_owner WHERE singleton = ?", OWNER_SINGLETON)!;
    const lease = ownerLeaseFromRow(row);
    return { ...(lease ? { lease } : {}), epoch: row.epoch, ...(row.released_epoch === null ? {} : { releasedEpoch: row.released_epoch }) };
  }

  setOwnerState(state: OwnerState): void {
    this.run(
      "UPDATE runtime_owner SET owner_id = ?, owner_token = ?, epoch = ?, expires_at = ?, released_epoch = ? WHERE singleton = ?",
      state.lease?.ownerId ?? null, state.lease?.token ?? null, state.epoch,
      state.lease ? Date.parse(state.lease.expiresAt) : null, state.releasedEpoch ?? null, OWNER_SINGLETON,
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

  listAgentsPage(input: { after?: AgentListCursor; limit?: number }): Page<AgentSummary, AgentListCursor> {
    const storeIncarnation = this.incarnation();
    const filter = canonicalJson({ state: "active" } as never);
    const after = decodeCursor(input.after, storeIncarnation, "agents", filter);
    const limit = pageLimit(input.limit);
    const rows = after
      ? this.all<AgentRow>(
          `SELECT ${AGENT_COLUMNS} FROM agents
           WHERE activated_at IS NOT NULL AND (activated_at > ? OR (activated_at = ? AND id > ?))
           ORDER BY activated_at ASC, id ASC LIMIT ?`,
          after.key[0], after.key[0], after.key[1], limit + 1,
        )
      : this.all<AgentRow>(
          `SELECT ${AGENT_COLUMNS} FROM agents
           WHERE activated_at IS NOT NULL
           ORDER BY activated_at ASC, id ASC LIMIT ?`,
          limit + 1,
        );
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const items: AgentSummary[] = pageRows.map((row) => {
      const record = agentFromRow(row);
      return {
        id: record.id,
        ...(record.metadata === undefined ? {} : { metadata: record.metadata }),
        ...(record.parentAgentId === undefined ? {} : { parentAgentId: record.parentAgentId }),
        ...(record.currentConfigIdentity === undefined ? {} : { currentConfigIdentity: record.currentConfigIdentity }),
        createdAt: record.createdAt,
        activatedAt: record.activatedAt!,
        updatedAt: record.updatedAt,
      };
    });
    const last = items.at(-1);
    return {
      items,
      ...(hasMore && last
        ? { next: encodeCursor({ store: storeIncarnation, collection: "agents", filter, key: [last.activatedAt, last.id] }) }
        : {}),
    };
  }

  upsertAgent(agent: StoredAgent, nextSequence: number): void {
    this.run(
      `INSERT INTO agents (${AGENT_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET agent_sequence = excluded.agent_sequence, metadata_json = excluded.metadata_json,
         parent_agent_id = excluded.parent_agent_id, config_token = excluded.config_token,
         config_identity = excluded.config_identity, activated_at = excluded.activated_at, updated_at = excluded.updated_at`,
      agent.id, nextSequence, agent.metadata === undefined ? null : JSON.stringify(agent.metadata),
      agent.parentAgentId ?? null, agent.currentConfigToken ?? null, agent.currentConfigIdentity ?? null,
      agent.createdAt, agent.activatedAt ?? null, agent.updatedAt,
    );
  }

  deleteAgent(agentId: AgentId): void {
    this.deleteBlobRefsForAgent(agentId);
    this.run("DELETE FROM agents WHERE id = ?", agentId);
  }

  getRun(runId: RunId): StoredRun | undefined {
    return this.getPayload<StoredRun>("SELECT payload_json FROM runs WHERE id = ?", runId);
  }

  listRuns(filter?: { agentId?: AgentId; states?: readonly RunState[] }): StoredRun[] {
    const clauses: string[] = [];
    const params: SqlParam[] = [];
    if (filter?.agentId !== undefined) { clauses.push("agent_id = ?"); params.push(filter.agentId); }
    if (filter?.states) {
      if (filter.states.length === 0) return [];
      clauses.push(`state IN (${filter.states.map(() => "?").join(", ")})`);
      params.push(...filter.states);
    }
    const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
    return this.allPayloads<StoredRun>(`SELECT payload_json FROM runs${where} ORDER BY agent_sequence ASC, id ASC`, ...params);
  }

  listRunsPage(input: { agentId?: AgentId; states?: readonly RunState[]; after?: RunListCursor; limit?: number }): Page<RunSummary, RunListCursor> {
    const storeIncarnation = this.incarnation();
    const filter = canonicalJson({
      ...(input.agentId === undefined ? {} : { agentId: input.agentId }),
      ...(input.states === undefined ? {} : { states: [...input.states].sort() }),
    } as never);
    const after = decodeCursor(input.after, storeIncarnation, "runs", filter);
    const limit = pageLimit(input.limit);
    const clauses: string[] = [];
    const params: SqlParam[] = [];
    if (input.agentId !== undefined) { clauses.push("agent_id = ?"); params.push(input.agentId); }
    if (input.states) {
      if (input.states.length === 0) return { items: [] };
      clauses.push(`state IN (${input.states.map(() => "?").join(", ")})`);
      params.push(...input.states);
    }
    if (after) {
      clauses.push("(created_at > ? OR (created_at = ? AND id > ?))");
      params.push(after.key[0], after.key[0], after.key[1]);
    }
    const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.all<PayloadRow>(
      `SELECT payload_json FROM runs${where} ORDER BY created_at ASC, id ASC LIMIT ?`,
      ...params,
      limit + 1,
    );
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const items: RunSummary[] = pageRows.map((row) => {
      const record = this.decodeValue<StoredRun>(row.payload_json);
      return {
        id: record.id,
        agentId: record.agentId,
        agentSequence: record.agentSequence,
        state: record.state,
        ...(record.metadata === undefined ? {} : { metadata: record.metadata }),
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
      };
    });
    const last = items.at(-1);
    return {
      items,
      ...(hasMore && last
        ? { next: encodeCursor({ store: storeIncarnation, collection: "runs", filter, key: [last.createdAt, last.id] }) }
        : {}),
    };
  }

  findWaitingRun(agentId: AgentId): StoredRun | undefined {
    return this.getPayload<StoredRun>(
      "SELECT payload_json FROM runs WHERE agent_id = ? AND state = 'input_required' ORDER BY agent_sequence ASC, id ASC LIMIT 1",
      agentId,
    );
  }

  upsertRun(run: StoredRun): void {
    const payloadJson = this.encodeValue("run", run.id, run.agentId, run, "json");
    this.run(
      `INSERT INTO runs (id, agent_id, agent_sequence, state, revision, payload_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET agent_id = excluded.agent_id, agent_sequence = excluded.agent_sequence,
         state = excluded.state, revision = excluded.revision, payload_json = excluded.payload_json,
         created_at = excluded.created_at, updated_at = excluded.updated_at`,
      run.id, run.agentId, run.agentSequence, run.state, run.revision, payloadJson, run.createdAt, run.updatedAt,
    );
  }

  deleteRuns(runIds: readonly RunId[]): void {
    for (const runId of runIds) {
      this.deleteBlobRefsForOwner("run", runId);
      this.run("DELETE FROM runs WHERE id = ?", runId);
      this.run("DELETE FROM input_requests WHERE run_id = ?", runId);
    }
  }

  deleteRunsForAgent(agentId: AgentId): void {
    this.deleteBlobRefsForKindAndAgent("run", agentId);
    this.deleteForAgentRuns("input_requests", agentId);
    this.run("DELETE FROM runs WHERE agent_id = ?", agentId);
  }

  listMessagesForRun(runId: RunId): Message[] {
    return this.allPayloads<Message>("SELECT payload_json FROM messages WHERE run_id = ? ORDER BY sequence_within_run ASC", runId);
  }

  listMessagesForAgent(agentId: AgentId): Message[] {
    return this.allPayloads<Message>("SELECT payload_json FROM messages WHERE agent_id = ? ORDER BY sequence_within_run ASC", agentId);
  }

  listMessagesForAgentAfterCompaction(
    agentId: AgentId,
    coveredThroughMessageId: MessageId,
  ): { coveredMessage?: Message; messages: Message[] } | undefined {
    const normalizeRev = (msg: Message): Message =>
      msg.role === "interaction" ? msg : { ...msg, messageRevision: msg.messageRevision ?? 0 };
    const boundary = this.get<{ run_id: string; sequence_within_run: number; payload_json: string; agent_sequence: number }>(
      `SELECT m.run_id, m.sequence_within_run, m.payload_json, r.agent_sequence
       FROM messages m
       JOIN runs r ON r.id = m.run_id
       WHERE m.id = ? AND m.agent_id = ?`,
      coveredThroughMessageId,
      agentId,
    );
    if (boundary) {
      const coveredMessage = normalizeRev(this.decodeValue<Message>(boundary.payload_json));
      const messages = this.allPayloads<Message>(
        `SELECT m.payload_json
         FROM messages m
         JOIN runs r ON r.id = m.run_id
         WHERE m.agent_id = ?
           AND (r.agent_sequence > ? OR (r.agent_sequence = ? AND m.sequence_within_run > ?))
         ORDER BY r.agent_sequence ASC, m.sequence_within_run ASC`,
        agentId,
        boundary.agent_sequence,
        boundary.agent_sequence,
        boundary.sequence_within_run,
      ).map(normalizeRev);
      return { coveredMessage, messages };
    }
    // Check if the compaction boundary points into history_seeds.
    const seedRows = this.all<{ sequence: number; payload_json: string }>(
      "SELECT sequence, payload_json FROM history_seeds WHERE agent_id = ? ORDER BY sequence ASC",
      agentId,
    );
    const seedIdx = seedRows.findIndex((row) => {
      const parsed = this.decodeValue<Message>(row.payload_json);
      return parsed.id === coveredThroughMessageId;
    });
    if (seedIdx >= 0) {
      const coveredMessage = normalizeRev(this.decodeValue<Message>(seedRows[seedIdx]!.payload_json));
      const seedSuffix = seedRows.slice(seedIdx + 1).map((row) => normalizeRev(this.decodeValue<Message>(row.payload_json)));
      const runMessages = this.allPayloads<Message>(
        `SELECT m.payload_json
         FROM messages m
         JOIN runs r ON r.id = m.run_id
         WHERE m.agent_id = ?
         ORDER BY r.agent_sequence ASC, m.sequence_within_run ASC`,
        agentId,
      ).map(normalizeRev);
      return { coveredMessage, messages: [...seedSuffix, ...runMessages] };
    }
    return undefined;
  }

  exportMessages(): Message[] { return this.allPayloads<Message>("SELECT payload_json FROM messages"); }
  hasMessage(messageId: MessageId): boolean { return this.get<{ id: string }>("SELECT id FROM messages WHERE id = ?", messageId) !== null; }
  getMessage(messageId: MessageId): Message | undefined { return this.getPayload<Message>("SELECT payload_json FROM messages WHERE id = ?", messageId); }

  nextMessageSequence(runId: RunId): number {
    return this.get<{ next_seq: number }>("SELECT COALESCE(MAX(sequence_within_run), -1) + 1 AS next_seq FROM messages WHERE run_id = ?", runId)?.next_seq ?? 0;
  }

  private materializeEventMessageRefs(runId: string, messageId: string, payloadJson: string): void {
    const rows = this.all<{ sequence: number; id: string; payload_json: string }>(
      "SELECT sequence, id, payload_json FROM run_events WHERE run_id = ? AND (payload_json LIKE ? OR payload_json LIKE ?)",
      runId,
      `%"messageId":"${messageId}"%`,
      `%"outputMessageId":"${messageId}"%`,
    );
    if (rows.length === 0) return;
    const message = this.decodeValue<Message>(payloadJson);
    for (const row of rows) {
      const event = this.decodeValue<Record<string, unknown>>(row.payload_json);
      let changed = false;
      if (event.kind === "message_committed" && event.messageId === messageId && event.message === undefined) {
        delete event.messageId;
        event.message = message;
        changed = true;
      }
      if (event.kind === "run_state_changed" && event.outputMessageId === messageId && event.output === undefined) {
        delete event.outputMessageId;
        event.output = message;
        changed = true;
      }
      if (!changed) continue;
      const updatedJson = this.encodeValue("run_event", row.id, String(event.agentId ?? ""), event, "json");
      this.run("UPDATE run_events SET payload_json = ? WHERE sequence = ?", updatedJson, row.sequence);
    }
  }

  private batchLoadMessages(ids: ReadonlySet<string>): Map<string, Message> {
    const map = new Map<string, Message>();
    if (ids.size === 0) return map;
    const list = [...ids];
    const chunkSize = 900;
    for (let i = 0; i < list.length; i += chunkSize) {
      const chunk = list.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = this.all<{ id: string; payload_json: string }>(
        `SELECT id, payload_json FROM messages WHERE id IN (${placeholders})`,
        ...chunk,
      );
      for (const row of rows) map.set(row.id, this.decodeValue<Message>(row.payload_json));
    }
    return map;
  }

  private hydrateEventRows(rows: readonly PayloadRow[]): DurableRunEvent[] {
    if (rows.length === 0) return [];
    const parsed = rows.map((row) => this.decodeValue<Record<string, unknown>>(row.payload_json));
    const neededIds = new Set<string>();
    for (const event of parsed) {
      if (event.kind === "message_committed" && typeof event.messageId === "string" && event.message === undefined) {
        neededIds.add(event.messageId);
      }
      if (event.kind === "run_state_changed" && typeof event.outputMessageId === "string" && event.output === undefined) {
        neededIds.add(event.outputMessageId);
      }
    }
    const messages = this.batchLoadMessages(neededIds);
    return parsed.map((event) => {
      if (event.kind === "message_committed" && typeof event.messageId === "string" && event.message === undefined) {
        const message = messages.get(event.messageId);
        if (!message) throw new Error(`Missing referenced message ${event.messageId} for run_event ${String(event.id)}`);
        const { messageId: _omit, ...rest } = event;
        return { ...rest, message } as unknown as DurableRunEvent;
      }
      if (event.kind === "run_state_changed" && typeof event.outputMessageId === "string" && event.output === undefined) {
        const output = messages.get(event.outputMessageId);
        if (!output) throw new Error(`Missing referenced output message ${event.outputMessageId} for run_event ${String(event.id)}`);
        const { outputMessageId: _omit, ...rest } = event;
        return { ...rest, output } as unknown as DurableRunEvent;
      }
      return event as unknown as DurableRunEvent;
    });
  }

  upsertMessage(message: Message): void {
    const prev = this.get<{ run_id: string; payload_json: string }>("SELECT run_id, payload_json FROM messages WHERE id = ?", message.id);
    const payloadJson = this.encodeValue("message", message.id, message.agentId, message, "message_content");
    if (prev && (prev.run_id !== message.runId || prev.payload_json !== payloadJson)) {
      this.materializeEventMessageRefs(prev.run_id, message.id, prev.payload_json);
    }
    this.run(
      `INSERT INTO messages (id, agent_id, run_id, sequence_within_run, role, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET agent_id = excluded.agent_id, run_id = excluded.run_id,
         sequence_within_run = excluded.sequence_within_run, role = excluded.role,
         payload_json = excluded.payload_json, created_at = excluded.created_at`,
      message.id, message.agentId, message.runId, message.sequenceWithinRun, message.role, payloadJson, message.createdAt,
    );
  }

  deleteMessages(messageIds: readonly MessageId[]): void {
    for (const id of messageIds) {
      const prev = this.get<{ run_id: string; payload_json: string }>("SELECT run_id, payload_json FROM messages WHERE id = ?", id);
      if (prev) this.materializeEventMessageRefs(prev.run_id, id, prev.payload_json);
      this.deleteBlobRefsForOwner("message", id);
      this.run("DELETE FROM messages WHERE id = ?", id);
    }
  }
  deleteMessagesForAgent(agentId: AgentId): void {
    this.deleteBlobRefsForKindAndAgent("message", agentId);
    this.run("DELETE FROM messages WHERE agent_id = ?", agentId);
  }

  getToolCall(toolCallId: ToolCallId): StoredToolCall | undefined {
    return this.getPayload<StoredToolCall>("SELECT payload_json FROM tool_calls WHERE id = ?", toolCallId);
  }
  listToolCallsForRun(runId: RunId): StoredToolCall[] {
    return this.allPayloads<StoredToolCall>("SELECT payload_json FROM tool_calls WHERE run_id = ?", runId);
  }
  listToolCallsForAgent(agentId: AgentId): StoredToolCall[] {
    return this.allPayloads<StoredToolCall>(
      "SELECT payload_json FROM tool_calls WHERE run_id IN (SELECT id FROM runs WHERE agent_id = ?)",
      agentId,
    );
  }
  exportToolCalls(): StoredToolCall[] { return this.allPayloads<StoredToolCall>("SELECT payload_json FROM tool_calls"); }

  upsertToolCall(toolCall: StoredToolCall): void {
    const payloadJson = this.encodeValue("tool_call", toolCall.id, toolCall.agentId ?? "", toolCall, "tool_result");
    this.run(
      `INSERT INTO tool_calls (id, run_id, execution_id, state, payload_json) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET run_id = excluded.run_id, execution_id = excluded.execution_id,
         state = excluded.state, payload_json = excluded.payload_json`,
      toolCall.id, toolCall.runId, toolCall.executionId ?? "", toolCall.status ?? toolCall.state ?? "pending", payloadJson,
    );
  }

  deleteToolCallsForRuns(runIds: readonly RunId[]): void {
    for (const runId of runIds) {
      const ids = this.all<{ id: string }>("SELECT id FROM tool_calls WHERE run_id = ?", runId);
      for (const row of ids) this.deleteBlobRefsForOwner("tool_call", row.id);
      this.run("DELETE FROM tool_calls WHERE run_id = ?", runId);
    }
  }
  deleteToolCallsForAgent(agentId: AgentId): void {
    const ids = this.all<{ id: string }>(
      "SELECT id FROM tool_calls WHERE run_id IN (SELECT id FROM runs WHERE agent_id = ?)",
      agentId,
    ).map((row) => row.id);
    this.deleteBlobRefsForOwners("tool_call", ids);
    this.deleteBlobRefsForKindAndAgent("tool_call", agentId);
    this.deleteForAgentRuns("tool_calls", agentId);
  }

  eventSequence(): number {
    const seqRow = this.get<{ seq: number }>("SELECT seq FROM sqlite_sequence WHERE name = 'run_events'");
    return seqRow ? seqRow.seq : (this.get<{ max_seq: number }>("SELECT COALESCE(MAX(sequence), 0) AS max_seq FROM run_events")?.max_seq ?? 0);
  }

  appendEvent(run: Pick<RunRecord, "agentId" | "id" | "metadata">, runRevision: number, draft: EventDraft): DurableRunEvent {
    const id = createId("evt") as EventId;
    const createdAt = createTimestamp();
    const seq = this.run("INSERT INTO run_events (id, run_id, payload_json, created_at) VALUES (?, ?, '{}', ?)", id, run.id, createdAt).lastInsertRowid;
    const event = buildDurableEvent(buildEventBase({ id, cursor: `${this.incarnation()}:${seq}` as EventCursor, createdAt, run, runRevision }), draft);
    let storedEvent: unknown = event;
    if (event.kind === "message_committed" && this.hasMessage(event.message.id)) {
      const { message: _omit, ...rest } = event;
      storedEvent = { ...rest, messageId: event.message.id };
    } else if (event.kind === "run_state_changed" && event.to === "completed" && event.output !== undefined) {
      const storedMsg = this.getMessage(event.output.id);
      if (storedMsg !== undefined && JSON.stringify(storedMsg) === JSON.stringify(event.output)) {
        const { output: _omit, ...rest } = event;
        storedEvent = { ...rest, outputMessageId: event.output.id };
      }
    }
    const payloadJson = this.encodeValue("run_event", id, event.agentId, storedEvent, "json");
    this.run("UPDATE run_events SET payload_json = ? WHERE sequence = ?", payloadJson, seq);
    if (this.archiveEvents) {
      this.pendingArchive?.push({ agentId: event.agentId, value: { schemaVersion: 1, kind: "rowan_event", event } });
    }
    return event;
  }

  listEvents(afterSequence?: number, limit?: number): DurableRunEvent[] {
    let rows: PayloadRow[];
    if (afterSequence === undefined && limit === undefined) {
      rows = this.all<PayloadRow>("SELECT payload_json FROM run_events ORDER BY sequence ASC");
    } else if (afterSequence === undefined) {
      rows = this.all<PayloadRow>("SELECT payload_json FROM run_events ORDER BY sequence ASC LIMIT ?", limit!);
    } else if (limit === undefined) {
      rows = this.all<PayloadRow>("SELECT payload_json FROM run_events WHERE sequence > ? ORDER BY sequence ASC", afterSequence);
    } else {
      rows = this.all<PayloadRow>("SELECT payload_json FROM run_events WHERE sequence > ? ORDER BY sequence ASC LIMIT ?", afterSequence, limit);
    }
    return this.hydrateEventRows(rows);
  }

  lastEventCursorForRun(runId: RunId): EventCursor | undefined {
    const row = this.get<{ sequence: number; payload_json: string }>("SELECT sequence, payload_json FROM run_events WHERE run_id = ? ORDER BY sequence DESC LIMIT 1", runId);
    if (!row) return undefined;
    try {
      const parsed = parseJson<Partial<DurableRunEvent>>(row.payload_json);
      if (typeof parsed.cursor === "string") return parsed.cursor;
    } catch { /* fall back to row sequence */ }
    return `${this.incarnation()}:${row.sequence}` as EventCursor;
  }

  deleteEventsThrough(sequence: number): number {
    const ids = this.all<{ id: string }>("SELECT id FROM run_events WHERE sequence <= ?", sequence).map((row) => row.id);
    this.deleteBlobRefsForOwners("run_event", ids);
    return this.run("DELETE FROM run_events WHERE sequence <= ?", sequence).changes;
  }

  private collectBlockedRunIds(): Set<RunId> {
    const blocked = new Set<RunId>();
    const activeRuns = this.all<{ id: string; state: string; payload_json: string }>(
      "SELECT id, state, payload_json FROM runs WHERE state IN ('running', 'input_required')",
    );
    for (const row of activeRuns) {
      if (row.state === "running") {
        blocked.add(row.id as RunId);
      } else {
        const parsed = this.decodeValue<StoredRun>(row.payload_json);
        if (parsed.execution) blocked.add(row.id as RunId);
      }
    }
    const openTools = this.all<{ run_id: string }>(
      "SELECT DISTINCT run_id FROM tool_calls WHERE state IN ('pending', 'in_progress')",
    );
    for (const row of openTools) blocked.add(row.run_id as RunId);
    return blocked;
  }

  compactEventsBatch(input: {
    cutoffMs: number;
    currentFloor: number;
    consumerFloor: number;
    pruneConsumedEvents: boolean;
    batchSize: number;
  }): { deletedEventCount: number; nextFloor: number; hasMore: boolean } {
    const blockedRunIds = this.collectBlockedRunIds();
    const rows = this.all<{ sequence: number; id: string; run_id: string; created_at: string }>(
      "SELECT sequence, id, run_id, created_at FROM run_events WHERE sequence >= ? ORDER BY sequence ASC LIMIT ?",
      input.currentFloor,
      input.batchSize,
    );
    if (rows.length === 0) return { deletedEventCount: 0, nextFloor: input.currentFloor, hasMore: false };

    const runCache = new Map<string, StoredRun | null>();
    const getCachedRun = (runId: string): StoredRun | null => {
      if (runCache.has(runId)) return runCache.get(runId)!;
      const run = this.getRun(runId as RunId) ?? null;
      runCache.set(runId, run);
      return run;
    };

    let deleteThrough = input.currentFloor - 1;
    let stopped = false;
    for (const row of rows) {
      if (row.sequence > input.consumerFloor || Date.parse(row.created_at) > input.cutoffMs || blockedRunIds.has(row.run_id as RunId)) {
        stopped = true;
        break;
      }
      const run = getCachedRun(row.run_id);
      if (!run || !isTerminalRunState(run.state) || Date.parse(run.updatedAt) > input.cutoffMs) {
        stopped = true;
        break;
      }
      if (!input.pruneConsumedEvents && run.invalidatedBy === undefined) {
        stopped = true;
        break;
      }
      deleteThrough = row.sequence;
    }

    let deletedEventCount = 0;
    let nextFloor = input.currentFloor;
    if (deleteThrough >= input.currentFloor) {
      nextFloor = deleteThrough + 1;
      deletedEventCount = this.deleteEventsThrough(deleteThrough);
      this.setRetentionFloor(nextFloor);
      this.run("DELETE FROM consumer_checkpoints WHERE sequence < ?", nextFloor - 1);
    }
    return { deletedEventCount, nextFloor, hasMore: !stopped && rows.length === input.batchSize && deletedEventCount > 0 };
  }

  compactRunsBatch(input: {
    cutoffMs: number;
    consumerFloor: number;
    batchSize: number;
  }): { deletedRunIds: RunId[]; deletedToolCallIds: ToolCallId[]; hasMore: boolean } {
    const blockedRunIds = this.collectBlockedRunIds();
    const cutoffIso = new Date(input.cutoffMs).toISOString();
    const candidates = this.all<{ id: string; updated_at: string; payload_json: string }>(
      `SELECT r.id, r.updated_at, r.payload_json
       FROM runs r
       WHERE r.state IN ('completed', 'failed', 'cancelled')
         AND r.updated_at <= ?
         AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.run_id = r.id)
         AND NOT EXISTS (
           SELECT 1 FROM run_events e
           WHERE e.run_id = r.id AND (e.sequence > ? OR e.created_at > ?)
         )
       LIMIT ?`,
      cutoffIso,
      input.consumerFloor,
      cutoffIso,
      input.batchSize,
    );
    const deletedRunIds: RunId[] = [];
    for (const row of candidates) {
      if (blockedRunIds.has(row.id as RunId)) continue;
      if (Date.parse(row.updated_at) > input.cutoffMs) continue;
      const run = this.decodeValue<StoredRun>(row.payload_json);
      if (run.invalidatedBy === undefined || !isTerminalRunState(run.state)) continue;
      deletedRunIds.push(row.id as RunId);
    }
    const deletedToolCallIds: ToolCallId[] = [];
    if (deletedRunIds.length > 0) {
      const deletedRunSet = new Set(deletedRunIds);
      const chunkSize = 900;
      for (let i = 0; i < deletedRunIds.length; i += chunkSize) {
        const chunk = deletedRunIds.slice(i, i + chunkSize);
        const placeholders = chunk.map(() => "?").join(", ");
        const tcRows = this.all<{ id: string }>(`SELECT id FROM tool_calls WHERE run_id IN (${placeholders})`, ...chunk);
        for (const tc of tcRows) deletedToolCallIds.push(tc.id as ToolCallId);
      }
      this.deleteToolCallsForRuns(deletedRunIds);
      this.deleteRuns(deletedRunIds);
      let lastKey = "";
      while (true) {
        const receipts = this.all<{ operation_key: string; payload_json: string }>(
          "SELECT operation_key, payload_json FROM operation_receipts WHERE operation_key > ? ORDER BY operation_key ASC LIMIT 1000",
          lastKey,
        );
        if (receipts.length === 0) break;
        for (const r of receipts) {
          const inferred = inferRunIdForReceipt(r.operation_key, r.payload_json, (id) => deletedRunSet.has(id));
          if (inferred && deletedRunSet.has(inferred)) this.deleteOperationReceipt(r.operation_key);
        }
        lastKey = receipts.at(-1)!.operation_key;
        if (receipts.length < 1000) break;
      }
    }
    return { deletedRunIds, deletedToolCallIds, hasMore: candidates.length === input.batchSize && deletedRunIds.length > 0 };
  }

  compactOrphansBatch(input: {
    cutoffIso: string;
    pruneOrphanSnapshots: boolean;
    batchSize: number;
  }): { deletedSnapshotCount: number; deletedBlobCount: number; hasMore: boolean } {
    let deletedSnapshotCount = 0;
    let hasMoreSnapshots = false;

    if (input.pruneOrphanSnapshots) {
      const referencedTokens = new Set<string>();
      for (const row of this.all<{ config_token: string }>("SELECT DISTINCT config_token FROM agents WHERE config_token IS NOT NULL")) {
        referencedTokens.add(row.config_token);
      }
      const activeRuns = this.all<PayloadRow>(
        "SELECT payload_json FROM runs WHERE state IN ('queued', 'running', 'input_required')",
      );
      for (const row of activeRuns) {
        const parsed = this.decodeValue<StoredRun>(row.payload_json);
        if (parsed.pinnedConfigToken) referencedTokens.add(parsed.pinnedConfigToken);
      }
      const candidateSnapshots = this.all<{ token: string }>(
        "SELECT token FROM config_snapshots WHERE created_at <= ? LIMIT ?",
        input.cutoffIso,
        input.batchSize,
      );
      const orphanTokens: string[] = [];
      for (const row of candidateSnapshots) {
        if (!referencedTokens.has(row.token)) orphanTokens.push(row.token);
      }
      if (orphanTokens.length > 0) {
        this.deleteBlobRefsForOwners("config_snapshot", orphanTokens);
        const chunkSize = 900;
        for (let i = 0; i < orphanTokens.length; i += chunkSize) {
          const chunk = orphanTokens.slice(i, i + chunkSize);
          const placeholders = chunk.map(() => "?").join(", ");
          this.run(`DELETE FROM config_operations WHERE token IN (${placeholders})`, ...chunk);
          deletedSnapshotCount += this.run(`DELETE FROM config_snapshots WHERE token IN (${placeholders})`, ...chunk).changes;
        }
        hasMoreSnapshots = candidateSnapshots.length === input.batchSize && deletedSnapshotCount > 0;
      }
    }

    const orphanBlobs = this.all<{ hash: string }>(
      `SELECT b.hash FROM blobs b
       WHERE NOT EXISTS (SELECT 1 FROM blob_refs r WHERE r.blob_hash = b.hash)
       LIMIT ?`,
      input.batchSize,
    );
    let deletedBlobCount = 0;
    if (orphanBlobs.length > 0) {
      const chunkSize = 900;
      const hashes = orphanBlobs.map((r) => r.hash);
      for (let i = 0; i < hashes.length; i += chunkSize) {
        const chunk = hashes.slice(i, i + chunkSize);
        const placeholders = chunk.map(() => "?").join(", ");
        deletedBlobCount += this.run(`DELETE FROM blobs WHERE hash IN (${placeholders})`, ...chunk).changes;
      }
    }
    const hasMoreBlobs = orphanBlobs.length === input.batchSize && deletedBlobCount > 0;
    return { deletedSnapshotCount, deletedBlobCount, hasMore: hasMoreSnapshots || hasMoreBlobs };
  }
  deleteEventsForAgent(agentId: AgentId): void {
    this.deleteBlobRefsForKindAndAgent("run_event", agentId);
    this.deleteForAgentRuns("run_events", agentId);
  }

  listConsumerCheckpoints(): [string, EventCursor][] {
    const inc = this.incarnation();
    return this.all<{ consumer_id: string; sequence: number }>("SELECT consumer_id, sequence FROM consumer_checkpoints")
      .map((row) => [row.consumer_id, `${inc}:${row.sequence}` as EventCursor]);
  }

  getConsumerCheckpoint(consumerId: string): EventCursor | undefined {
    const row = this.get<{ sequence: number }>("SELECT sequence FROM consumer_checkpoints WHERE consumer_id = ?", consumerId);
    return row ? (`${this.incarnation()}:${row.sequence}` as EventCursor) : undefined;
  }

  upsertConsumerCheckpoint(consumerId: string, cursor: EventCursor): void {
    this.run(
      `INSERT INTO consumer_checkpoints (consumer_id, sequence, event_id, updated_at) VALUES (?, ?, NULL, ?)
       ON CONFLICT(consumer_id) DO UPDATE SET sequence = excluded.sequence, updated_at = excluded.updated_at`,
      consumerId, Number(String(cursor).split(":")[1]), createTimestamp(),
    );
  }

  deleteConsumerCheckpoints(consumerIds: readonly string[]): void { for (const id of consumerIds) this.run("DELETE FROM consumer_checkpoints WHERE consumer_id = ?", id); }

  getIdempotency(key: string): IdempotencyReceipt | undefined { return this.getReceipt("idempotency", "scope", key); }
  putIdempotency(key: string, receipt: IdempotencyReceipt): void { this.putReceipt("idempotency", "scope", key, receipt); }

  deleteIdempotencyForAgent(agentId: AgentId, runIds: ReadonlySet<RunId>): void {
    const matchers = [...runIds].map(String);
    for (const row of this.all<{ scope: string }>("SELECT scope FROM idempotency")) {
      if (row.scope.includes(agentId) || matchers.some((id) => row.scope.includes(id))) {
        this.deleteBlobRefsForOwner("idempotency", row.scope);
        this.run("DELETE FROM idempotency WHERE scope = ?", row.scope);
      }
    }
  }

  getOperationReceipt(key: string): IdempotencyReceipt | undefined { return this.getReceipt("operation_receipts", "operation_key", key); }
  putOperationReceipt(key: string, receipt: IdempotencyReceipt): void { this.putReceipt("operation_receipts", "operation_key", key, receipt); }
  deleteOperationReceipt(key: string): void {
    this.deleteBlobRefsForOwner("operation_receipt", key);
    this.run("DELETE FROM operation_receipts WHERE operation_key = ?", key);
  }
  listOperationReceipts(): [string, IdempotencyReceipt][] {
    return this.all<{ operation_key: string; payload_json: string; result_json: string }>(
      "SELECT operation_key, payload_json, result_json FROM operation_receipts",
    ).map((r) => [r.operation_key, { payload: this.decodeStringPayload(r.payload_json), result: this.decodeValue(r.result_json) }]);
  }

  getHistorySeed(agentId: AgentId): readonly Message[] {
    return this.allPayloads<Message>("SELECT payload_json FROM history_seeds WHERE agent_id = ? ORDER BY sequence ASC", agentId);
  }

  putHistorySeed(agentId: AgentId, messages: readonly Message[]): void {
    this.deleteBlobRefsForKindAndAgent("history_seed", agentId);
    this.run("DELETE FROM history_seeds WHERE agent_id = ?", agentId);
    const insert = this.database.prepare("INSERT INTO history_seeds (agent_id, sequence, payload_json) VALUES (?, ?, ?)");
    messages.forEach((msg, index) => {
      const payloadJson = this.encodeValue("history_seed", `${agentId}:${index}`, agentId, msg, "message_content");
      insert.run(agentId, index, payloadJson);
    });
  }

  deleteHistorySeed(agentId: AgentId): void {
    this.deleteBlobRefsForKindAndAgent("history_seed", agentId);
    this.run("DELETE FROM history_seeds WHERE agent_id = ?", agentId);
  }

  getContextCompaction(agentId: AgentId): ContextCompactionRecord | undefined {
    return this.getPayload<ContextCompactionRecord>("SELECT payload_json FROM context_compactions WHERE agent_id = ?", agentId);
  }

  upsertContextCompaction(record: ContextCompactionRecord): void {
    const payloadJson = this.encodeValue("context_compaction", record.agentId, record.agentId, record, "checkpoint");
    this.run(
      "INSERT INTO context_compactions (agent_id, payload_json) VALUES (?, ?) ON CONFLICT(agent_id) DO UPDATE SET payload_json = excluded.payload_json",
      record.agentId, payloadJson,
    );
    if (this.archiveEvents) {
      this.pendingArchive?.push({ agentId: record.agentId, value: { schemaVersion: 1, kind: "context_compacted", record } });
    }
  }

  deleteContextCompaction(agentId: AgentId): void {
    this.deleteBlobRefsForOwner("context_compaction", agentId);
    this.run("DELETE FROM context_compactions WHERE agent_id = ?", agentId);
  }

  putConfigSnapshot(input: { agentId: AgentId; config: AgentConfiguration | ConfigurationSnapshot; operationId: string }): ConfigPutResult {
    const config = ensureNormalizedConfiguration(input.config);
    assertConfigIdentity(config.identity);
    assertOperationId(input.operationId);
    const digest = configurationSnapshotDigest(config);
    const prev = this.get<{ agent_id: string; identity: string; digest: string; token: string }>(
      "SELECT agent_id, identity, digest, token FROM config_operations WHERE operation_id = ?", input.operationId,
    );
    if (prev) {
      return prev.agent_id === input.agentId && prev.identity === config.identity && prev.digest === digest
        ? { kind: "stored", token: prev.token as ConfigToken }
        : { kind: "identity_conflict" };
    }
    const existing = this.get<{ token: string }>(
      "SELECT token FROM config_snapshots WHERE agent_id = ? AND identity = ? AND digest = ?", input.agentId, config.identity, digest,
    );
    if (existing) {
      if (hasNonSerializableStream(config)) {
        const token = existing.token as ConfigToken;
        if (this.pendingLiveConfigs) this.pendingLiveConfigs.push({ token, agentId: input.agentId, config });
        else this.setLiveSnapshot(token, { agentId: input.agentId, config });
      }
      return { kind: "stored", token: existing.token as ConfigToken };
    }

    const serializedObject = serializeConfigurationSnapshotValue(config);
    const configByteCheck = JSON.stringify(serializedObject);
    assertUtf8ByteLimit(configByteCheck, 4 * 1024 * 1024, "config snapshot");
    const token = createId("cfg") as ConfigToken;
    const createdAt = createTimestamp();
    const configJson = this.encodeValue("config_snapshot", token, input.agentId, serializedObject, "config_resource");
    this.run(
      "INSERT INTO config_snapshots (token, agent_id, identity, digest, config_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      token, input.agentId, config.identity, digest, configJson, createdAt,
    );
    this.run(
      "INSERT INTO config_operations (operation_id, agent_id, identity, digest, token, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      input.operationId, input.agentId, config.identity, digest, token, createdAt,
    );
    if (hasNonSerializableStream(config)) {
      if (this.pendingLiveConfigs) this.pendingLiveConfigs.push({ token, agentId: input.agentId, config });
      else this.setLiveSnapshot(token, { agentId: input.agentId, config });
    }
    return { kind: "stored", token };
  }

  resolveConfigSnapshot(agentId: AgentId, token: ConfigToken): ConfigResolution {
    const live = this.liveSnapshots.get(token);
    if (live) {
      if (live.agentId !== agentId) {
        return { kind: "unavailable", reason: "Config Token belongs to another Agent." };
      }
      this.setLiveSnapshot(token, live);
      return { kind: "available", config: live.config };
    }
    const row = this.get<{ agent_id: string; config_json: string }>("SELECT agent_id, config_json FROM config_snapshots WHERE token = ?", token);
    if (!row) return { kind: "unavailable", reason: "Config Token is not retained." };
    if (row.agent_id !== agentId) return { kind: "unavailable", reason: "Config Token belongs to another Agent." };
    const hydrated = this.decodeValue<unknown>(row.config_json);
    return { kind: "available", config: hydrateConfigurationSnapshotValue(hydrated) };
  }

  deleteConfigForAgent(agentId: AgentId): void {
    this.deleteBlobRefsForKindAndAgent("config_snapshot", agentId);
    this.run("DELETE FROM config_operations WHERE agent_id = ?", agentId);
    this.run("DELETE FROM config_snapshots WHERE agent_id = ?", agentId);
    if (this.pendingLiveDeletes) {
      this.pendingLiveDeletes.add(agentId);
      if (this.pendingLiveConfigs) {
        for (let i = this.pendingLiveConfigs.length - 1; i >= 0; i--) {
          if (this.pendingLiveConfigs[i]!.agentId === agentId) this.pendingLiveConfigs.splice(i, 1);
        }
      }
      return;
    }
    for (const [token, entry] of this.liveSnapshots) {
      if (entry.agentId === agentId) this.liveSnapshots.delete(token);
    }
  }

  listIdempotencyEntries(): [string, IdempotencyReceipt][] {
    return this.all<{ scope: string; payload_json: string; result_json: string }>(
      "SELECT scope, payload_json, result_json FROM idempotency",
    ).map((r) => [r.scope, { payload: this.decodeStringPayload(r.payload_json), result: this.decodeValue(r.result_json) }]);
  }

  contextArchiveDir(agentId: AgentId): string { return join(this.archiveRoot, String(agentId)); }

  ensureAgentArchive(agentId: AgentId): void {
    const archiveDir = this.contextArchiveDir(agentId);
    const toolDir = join(archiveDir, "tool-results");
    for (const dir of [this.archiveRoot, toolDir, archiveDir]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      chmodSync(dir, 0o700);
    }
  }

  deleteContextArchive(agentId: AgentId): void {
    if (this.pendingArchiveDeletes) this.pendingArchiveDeletes.push(agentId);
    else rmSync(this.contextArchiveDir(agentId), { recursive: true, force: true });
  }

  afterCompact(): void {
    this.database.run("PRAGMA incremental_vacuum");
    this.database.run("PRAGMA wal_checkpoint(PASSIVE)");
  }

  private appendSessionArchive(entries: readonly SessionArchiveEntry[]): void {
    if (!this.archiveEvents || entries.length === 0) return;
    mkdirSync(this.archiveRoot, { recursive: true, mode: 0o700 });
    chmodSync(this.archiveRoot, 0o700);
    const linesByAgent = new Map<string, string[]>();
    for (const entry of entries) {
      const id = String(entry.agentId);
      linesByAgent.set(id, [...(linesByAgent.get(id) ?? []), `${JSON.stringify(entry.value)}\n`]);
    }
    for (const [agentId, lines] of linesByAgent) {
      const archiveDir = join(this.archiveRoot, agentId);
      mkdirSync(archiveDir, { recursive: true, mode: 0o700 });
      chmodSync(archiveDir, 0o700);
      const sessionPath = join(archiveDir, "session.jsonl");
      const chunk = lines.join("");
      const chunkBytes = Buffer.byteLength(chunk, "utf8");
      const existingBytes = existsSync(sessionPath) ? statSync(sessionPath).size : 0;
      if (existingBytes + chunkBytes <= this.maxArchiveBytes) {
        appendFileSync(sessionPath, chunk, { encoding: "utf8", mode: 0o600 });
      } else {
        const existing = existingBytes > 0 ? readFileSync(sessionPath, "utf8") : "";
        const bounded = boundJsonlTail(existing, lines, this.maxArchiveBytes);
        writeFileSync(sessionPath, bounded, { encoding: "utf8", mode: 0o600 });
      }
      chmodSync(sessionPath, 0o600);
    }
  }
}

class SqliteConfigProviderAdapter implements ConfigProvider {
  constructor(private readonly repo: SqliteRepository) {}

  async put(input: { agentId: AgentId; agentMetadata?: JsonObject; config: AgentConfiguration | ConfigurationSnapshot; operationId: string; signal: AbortSignal }): Promise<ConfigPutResult> {
    throwIfAborted(input.signal);
    return this.repo.withWrite(() => this.repo.putConfigSnapshot(input));
  }

  async resolve(input: { agentId: AgentId; agentMetadata?: JsonObject; token: ConfigToken; signal: AbortSignal }): Promise<ConfigResolution> {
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

  constructor(filename = ":memory:", options: SqliteStoreOptions = {}) {
    const archiveEvents = options.archiveEvents ?? false;
    const maxArchiveBytes = options.maxArchiveBytes ?? DEFAULT_MAX_ARCHIVE_BYTES;
    if (!Number.isInteger(maxArchiveBytes) || maxArchiveBytes <= 0) {
      throw new RangeError("maxArchiveBytes must be a positive integer");
    }
    // Only open the handle here; schema inspection, PRAGMAs, and writes happen in openOwner().
    const database = new Database(filename, { create: true, readwrite: true, strict: true });
    const archiveRoot = filename === ":memory:"
      ? join(tmpdir(), `rowan-context-archives-${crypto.randomUUID()}`)
      : join(dirname(resolve(filename)), "context-archives");
    const repo = new SqliteRepository(database, archiveRoot, archiveEvents, maxArchiveBytes);
    super(repo, () => repo.ensureStorage(), () => this.assertOpen());
    this.database = database;
    this.sqliteRepo = repo;
  }

  defaultConfigProvider(): ConfigProvider { return new SqliteConfigProviderAdapter(this.sqliteRepo); }
  contextArchiveDir(agentId: AgentId): string { return this.sqliteRepo.contextArchiveDir(agentId); }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.database.close();
  }

  exportState(): InMemoryStoreState {
    this.assertOpen();
    if (!this.sqliteRepo.tableNames().includes("runtime_meta")) {
      return {
        incarnation: "", agents: [], runs: [], messages: [], toolCalls: [], events: [],
        idempotency: [], operationReceipts: [], historySeeds: [], consumerCheckpoints: [],
        retentionFloor: 1, nextAgentSequence: [], eventSequence: 0, contextCompactions: [],
      };
    }
    const repo = this.sqliteRepo;
    const agents = repo.listAgents();
    const historySeeds: [AgentId, readonly Message[]][] = [];
    const contextCompactions: [AgentId, ContextCompactionRecord][] = [];
    for (const agent of agents) {
      const seed = repo.getHistorySeed(agent.id);
      if (seed.length > 0) historySeeds.push([agent.id, seed]);
      const compaction = repo.getContextCompaction(agent.id);
      if (compaction) contextCompactions.push([agent.id, compaction]);
    }
    const idempotency = repo.listIdempotencyEntries();
    return {
      incarnation: repo.incarnation(),
      agents,
      runs: repo.listRuns(),
      messages: repo.exportMessages(),
      toolCalls: repo.exportToolCalls() as unknown as ToolCallSnapshot[],
      events: repo.listEvents(),
      idempotency,
      operationReceipts: repo.listOperationReceipts(),
      historySeeds,
      consumerCheckpoints: repo.listConsumerCheckpoints(),
      retentionFloor: repo.retentionFloor(),
      nextAgentSequence: agents.map((a) => [a.id, repo.getAgentSequence(a.id)]),
      eventSequence: repo.eventSequence(),
      contextCompactions,
    };
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("SqliteStore is closed.");
  }
}
