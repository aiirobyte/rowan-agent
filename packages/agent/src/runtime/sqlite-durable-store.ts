import { Database } from "bun:sqlite";
import type {
  JsonObject,
  ScopeRef,
  StreamBlock,
  ToolCall,
  ToolCallContent,
  ToolCallLocation,
  ToolCallUpdate,
  ToolKind,
  ToolResult,
} from "@rowan-agent/models";
import { appendFileSync, chmodSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import type {
  AgentId,
  AgentDeletionRequest,
  AgentRecord,
  AssistantMessage,
  ConfigToken,
  ContextCandidate,
  ContextCompactionRecord,
  ContextStatus,
  ConsumerRegistration,
  DurableRunEvent,
  EntryPhaseSpec,
  ExecutionCheckpoint,
  ExecutionId,
  ExecutionToken,
  EventCursor,
  InteractionRaise,
  Message,
  MessageId,
  Outcome,
  OwnerLease,
  OwnerToken,
  RunClaim,
  RunFailure,
  RunId,
  RunRecord,
  RunSnapshot,
  RunState,
  RetentionResult,
  ToolBatchCommit,
  ToolCommit,
  ToolCallSnapshot,
  UserInput,
  DurableStore,
  OwnedStore,
} from "./contracts";
import { isAssistantMessage, normalizeUserInput } from "./contracts";
import { SqliteConfigRepository } from "./sqlite-config-repository";
import { configurationSnapshotDigest } from "./configuration-snapshot";
import type { InMemoryStoreState } from "./durable-store";
import {
  configureAgentRecord,
  answerInteractionTransition,
  applyClaimRun,
  assertAgentDeletionConfirmation,
  assertAgentDeletionRuns,
  assertContextCompactionRecord,
  assertContextWindow,
  assertExecutionToken,
  assertRunExecution,
  assertIdempotencyMatch,
  assertLeaseDuration,
  assertOperationReceiptMatch,
  assertOwner,
  assertOwnerId,
  assertRecentTokenBudget,
  assertRunCanClaim,
  assertRunRevision,
  assertToolCallReservations,
  assertToolResultForCommit,
  buildActiveHistory,
  buildDurableEvent,
  buildEventBase,
  buildInteractionRaise,
  buildRunClaim,
  buildRunSnapshot,
  buildToolBatchCommit,
  buildToolCommit,
  cancelRunTransition,
  commitInputRequiredTransition,
  commitOutcomeTransition,
  commitPhaseEnteredTransition,
  commitPhaseOutputTransition,
  commitToolResultTransition,
  computeContextStatus,
  computeNextOwnerLease,
  computeRetentionPlan,
  createAgentRecord,
  createQueuedRunRecord,
  failQueuedRunTransition,
  inferRunIdForReceipt,
  interruptOwnerRunTransition,
  isControlMetadata,
  isOperationReceiptForRun,
  materializeHistorySeed,
  nextReadySequenceForRuns,
  normalizeCreateRunInput,
  parseEventCursor,
  raiseInteractionTransition,
  recordToolCallTransition,
  replyToWaitingRun,
  reserveToolCallsTransition,
  reviseMessageTransition,
  selectContextMessages,
  startToolCallTransition,
  suspendToolCallTransition,
  updateAgentConfigTokenRecord,
} from "./store-kernel";
import type {
  IdempotencyReceipt,
  StoredAgent,
  StoredRun,
  StoredToolCall,
  TransitionResult,
} from "./store-kernel";
import { RuntimeError } from "./errors";
import { createId, createTimestamp } from "../utils";
import { canonicalJson } from "./json";
import {
  canonicalStartRunRequest,
  createIdempotencyScope,
  encodeIdempotencyScope,
} from "./idempotency";
import { isTerminalRunState } from "./state-machine";
import type { EventId, JsonValue, ToolCallId } from "../runtime-events";
import type { RunInteraction } from "../harness/phases/interactions";

const SCHEMA_VALUE = "rowan:1";
const OWNER_SINGLETON = 1;
const RETENTION_FLOOR_KEY = "retention_floor";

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

const AGENT_COLUMNS = "id, agent_sequence, metadata_json, parent_agent_id, config_token, config_identity, created_at, activated_at, updated_at";

type SqlParam = string | number | null;
type SessionArchiveEntry = { agentId: AgentId; value: unknown };

type OwnerRow = {
  singleton: number;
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
type StoreMeta = { incarnation: string; retentionFloor: number };

function parseJson<T>(value: string): T {
  return JSON.parse(value) as T;
}

function agentRecordFromRow(row: AgentRow): StoredAgent {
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

function unsupportedStoreVersion(found: string | null): RuntimeError<"unsupported_store_version"> {
  const error = new RuntimeError(
    "unsupported_store_version",
    { found, supported: SCHEMA_VALUE },
  );
  error.message = `Unsupported Rowan runtime database (found ${JSON.stringify(found)}, supported ${JSON.stringify(SCHEMA_VALUE)}). Delete or move aside the existing database and recreate it.`;
  return error;
}

export class SqliteStore implements DurableStore {
  private readonly database: Database;
  private readonly configRepository: SqliteConfigRepository;
  private readonly archiveRoot: string;
  private readonly runReceiptKeys = new Map<RunId, Set<string>>();
  private pendingSessionArchiveEntries: SessionArchiveEntry[] | undefined;
  private closed = false;
  private configured = false;

  constructor(filename = ":memory:") {
    // Opening the SQLite handle is the only constructor side effect.
    // Schema inspection, PRAGMAs, and all writes happen in openOwner().
    this.database = new Database(filename, { create: true, readwrite: true, strict: true });
    this.configRepository = new SqliteConfigRepository(this.database);
    this.archiveRoot = filename === ":memory:"
      ? join(tmpdir(), `rowan-context-archives-${crypto.randomUUID()}`)
      : join(dirname(resolve(filename)), "context-archives");
  }

  defaultConfigProvider(): SqliteConfigRepository {
    return this.configRepository;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.database.close();
  }

  /** Filesystem location owned by this Store for one Agent's readable archive. */
  contextArchiveDir(agentId: AgentId): string {
    return join(this.archiveRoot, String(agentId));
  }

  exportState(): InMemoryStoreState {
    this.assertOpen();
    if (!this.tableNames().includes("runtime_meta")) {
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
    const meta = this.readMeta();
    const agents = this.all<AgentRow>(
      `SELECT ${AGENT_COLUMNS} FROM agents ORDER BY created_at ASC, rowid ASC`,
    ).map(agentRecordFromRow);
    const runs = this.all<PayloadRow>("SELECT payload_json FROM runs ORDER BY rowid ASC")
      .map((row) => parseJson<StoredRun>(row.payload_json));
    const messages = this.all<PayloadRow>("SELECT payload_json FROM messages ORDER BY rowid ASC")
      .map((row) => parseJson<Message>(row.payload_json));
    const toolCalls = this.all<PayloadRow>("SELECT payload_json FROM tool_calls ORDER BY rowid ASC")
      .map((row) => parseJson<ToolCallSnapshot>(row.payload_json));
    const events = this.all<PayloadRow>("SELECT payload_json FROM run_events ORDER BY sequence ASC")
      .map((row) => parseJson<DurableRunEvent>(row.payload_json));
    const idempotency = this.all<{ scope: string; payload_json: string; result_json: string }>(
      "SELECT scope, payload_json, result_json FROM idempotency ORDER BY rowid ASC",
    ).map((row): readonly [string, IdempotencyReceipt] => [
      row.scope,
      { payload: row.payload_json, result: parseJson<unknown>(row.result_json) },
    ]);
    const operationReceipts = this.all<{ operation_key: string; payload_json: string; result_json: string }>(
      "SELECT operation_key, payload_json, result_json FROM operation_receipts ORDER BY rowid ASC",
    ).map((row): readonly [string, IdempotencyReceipt] => [
      row.operation_key,
      { payload: row.payload_json, result: parseJson<unknown>(row.result_json) },
    ]);
    const seedGroups = new Map<AgentId, Message[]>();
    for (const row of this.all<{ agent_id: string; payload_json: string }>(
      "SELECT agent_id, payload_json FROM history_seeds ORDER BY agent_id ASC, sequence ASC",
    )) {
      const agentId = row.agent_id as AgentId;
      const group = seedGroups.get(agentId) ?? [];
      group.push(parseJson<Message>(row.payload_json));
      seedGroups.set(agentId, group);
    }
    const consumerCheckpoints = this.all<{ consumer_id: string; sequence: number }>(
      "SELECT consumer_id, sequence FROM consumer_checkpoints ORDER BY consumer_id ASC",
    ).map((row): readonly [string, EventCursor] => [
      row.consumer_id,
      `${meta.incarnation}:${row.sequence}` as EventCursor,
    ]);
    const nextAgentSequence = this.all<{ id: string; agent_sequence: number }>(
      "SELECT id, agent_sequence FROM agents ORDER BY created_at ASC, rowid ASC",
    ).map((row): readonly [AgentId, number] => [row.id as AgentId, row.agent_sequence]);
    const contextCompactions = this.all<{ agent_id: string; payload_json: string }>(
      "SELECT agent_id, payload_json FROM context_compactions ORDER BY agent_id ASC",
    ).map((row): readonly [AgentId, ContextCompactionRecord] => [
      row.agent_id as AgentId,
      parseJson<ContextCompactionRecord>(row.payload_json),
    ]);
    return {
      incarnation: meta.incarnation,
      agents,
      runs,
      messages,
      toolCalls,
      events,
      idempotency,
      operationReceipts,
      historySeeds: [...seedGroups.entries()],
      consumerCheckpoints,
      retentionFloor: meta.retentionFloor,
      nextAgentSequence,
      eventSequence: this.readEventSequence(),
      contextCompactions,
    };
  }

  async openOwner(input: { ownerId: string; leaseMs: number }): Promise<OwnedStore> {
    this.assertOpen();
    assertOwnerId(input.ownerId);
    assertLeaseDuration(input.leaseMs);
    this.ensureStorage();
    const lease = this.immediateTransaction(() => {
      const meta = this.readMeta();
      const row = this.readOwnerRow();
      const now = Date.now();
      if (row.owner_id && row.owner_token && row.expires_at !== null && row.expires_at > now) {
        if (row.owner_id !== input.ownerId) {
          throw new RuntimeError("runtime_already_owned", {
            expiresAt: new Date(row.expires_at).toISOString(),
            retryAfterMs: Math.max(1, row.expires_at - now),
          });
        }
        const expiresAtMs = now + input.leaseMs;
        this.run("UPDATE runtime_owner SET expires_at = ? WHERE singleton = ?", expiresAtMs, OWNER_SINGLETON);
        return {
          ownerId: input.ownerId,
          token: row.owner_token as OwnerToken,
          epoch: row.epoch,
          expiresAt: new Date(expiresAtMs).toISOString(),
        };
      }
      const previousEpoch = row.epoch;
      const epoch = previousEpoch + 1;
      const nextLease = computeNextOwnerLease({
        incarnation: meta.incarnation,
        ownerId: input.ownerId,
        epoch,
        leaseMs: input.leaseMs,
        now,
      });
      this.run(
        `UPDATE runtime_owner
         SET owner_id = ?, owner_token = ?, epoch = ?, expires_at = ?, released_epoch = ?
         WHERE singleton = ?`,
        nextLease.ownerId,
        nextLease.token,
        nextLease.epoch,
        Date.parse(nextLease.expiresAt),
        row.released_epoch,
        OWNER_SINGLETON,
      );
      if (previousEpoch > 0) {
        this.interruptRunsForOwner(meta.incarnation, previousEpoch, "The previous Runtime owner expired or closed.");
      }
      this.dropSettledClaimReceipts();
      this.compactTerminalReceipts();
      this.runReceiptKeys.clear();
      return nextLease;
    });
    return new SqliteOwnedStore(this, lease);
  }

  async renewOwner(lease: OwnerLease, leaseMs: number): Promise<OwnerLease> {
    this.assertOpen();
    assertOwnerId(lease.ownerId);
    assertLeaseDuration(leaseMs);
    return this.immediateTransaction(() => {
      assertOwner(lease, this.readOwnerLease(), { requireLive: false });
      const expiresAtMs = Date.now() + leaseMs;
      this.run("UPDATE runtime_owner SET expires_at = ? WHERE singleton = ?", expiresAtMs, OWNER_SINGLETON);
      return { ...lease, expiresAt: new Date(expiresAtMs).toISOString() };
    });
  }

  async sealAndReleaseOwner(lease: OwnerLease): Promise<void> {
    this.assertOpen();
    this.immediateTransaction(() => {
      const meta = this.readMeta();
      const row = this.readOwnerRow();
      if (!row.owner_id && row.released_epoch === lease.epoch) return;
      assertOwner(lease, ownerLeaseFromRow(row), { requireLive: false });
      this.interruptRunsForOwner(meta.incarnation, lease.epoch, "The Runtime owner was sealed.");
      this.run(
        `UPDATE runtime_owner
         SET owner_id = NULL, owner_token = NULL, expires_at = NULL, released_epoch = ?
         WHERE singleton = ?`,
        lease.epoch,
        OWNER_SINGLETON,
      );
      this.runReceiptKeys.clear();
    });
  }

  createAgentWithConfiguration(
    lease: OwnerLease,
    input: {
      idempotencyKey: string;
      agentId?: AgentId;
      metadata?: JsonObject;
      parentAgentId?: AgentId;
      configuration?: import("./configuration-snapshot").AgentConfiguration | import("./configuration-snapshot").ConfigurationSnapshot;
      configToken?: ConfigToken;
      configIdentity?: string;
      configOperationId?: string;
      historySeed?: readonly Message[];
    },
  ): AgentRecord {
    const created = this.withWrite(lease, ({ incarnation }) => {
      const scope = createIdempotencyScope("create_agent", input.idempotencyKey);
      const configIdentity = input.configIdentity ?? input.configuration?.identity;
      const configDigest = input.configuration === undefined
        ? undefined
        : configurationSnapshotDigest(input.configuration);
      const payload = canonicalJson({
        ...(input.agentId === undefined ? {} : { agentId: input.agentId }),
        ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
        ...(input.parentAgentId === undefined ? {} : { parentAgentId: input.parentAgentId }),
        ...(configIdentity === undefined ? {} : { configIdentity }),
        ...(configDigest === undefined ? {} : { configDigest }),
        ...(input.configToken === undefined ? {} : { configToken: input.configToken }),
        ...(input.historySeed === undefined ? {} : { historySeed: input.historySeed }),
      } as never);
      const replay = this.replayIdempotency(incarnation, scope, payload);
      if (replay !== undefined) return replay as AgentRecord;
      if (input.parentAgentId !== undefined) this.requireAgentRow(input.parentAgentId);
      const agent = createAgentRecord({
        ...(input.agentId === undefined ? {} : { id: input.agentId }),
        metadata: input.metadata,
        parentAgentId: input.parentAgentId,
      });
      if (this.get<AgentRow>("SELECT * FROM agents WHERE id = ?", agent.id)) {
        throw new RuntimeError("idempotency_conflict", { scope: "create_agent", idempotencyKey: input.idempotencyKey });
      }
      let configToken = input.configToken;
      if (input.configuration !== undefined && configToken === undefined) {
        if (!input.configOperationId) throw new TypeError("configOperationId is required for an internal configuration snapshot.");
        const result = this.configRepository.putWithinTransaction({
          agentId: agent.id,
          config: input.configuration,
          operationId: input.configOperationId,
        });
        if (result.kind !== "stored") {
          throw new RuntimeError("idempotency_conflict", { scope: "create_agent", idempotencyKey: input.idempotencyKey });
        }
        configToken = result.token as ConfigToken;
      }
      const configured = configureAgentRecord(agent, { configToken, configIdentity });
      this.upsertAgent(configured, 0);
      if (input.historySeed && input.historySeed.length > 0) {
        this.replaceHistorySeed(configured.id, materializeHistorySeed(configured.id, input.historySeed));
      }
      this.writeIdempotency(incarnation, scope, payload, configured);
      this.ensureAgentArchive(configured.id);
      return configured;
    });
    if (input.configuration !== undefined && input.configToken === undefined && created.currentConfigToken) {
      this.configRepository.remember(created.currentConfigToken, created.id, input.configuration);
    }
    return created;
  }

  updateAgentConfigToken(
    lease: OwnerLease,
    input: { agentId: AgentId; token: ConfigToken; configIdentity?: string; idempotencyKey: string },
  ): AgentRecord {
    return this.withWrite(lease, ({ incarnation }) => {
      const row = this.requireAgentRow(input.agentId);
      const scope = createIdempotencyScope("update_agent_config", input.agentId, input.idempotencyKey);
      const payload = String(input.token);
      const replay = this.replayIdempotency(incarnation, scope, payload);
      if (replay !== undefined) return replay as AgentRecord;
      const updated = updateAgentConfigTokenRecord(agentRecordFromRow(row), input);
      this.upsertAgent(updated, row.agent_sequence);
      this.writeIdempotency(incarnation, scope, payload, updated);
      this.ensureAgentArchive(input.agentId);
      return updated;
    });
  }

  deleteAgent(lease: OwnerLease, input: AgentDeletionRequest): void {
    this.withWrite(lease, () => {
      assertAgentDeletionConfirmation(input);
      this.requireAgentRow(input.agentId);
      const runs = this.selectRunsForAgent(input.agentId);
      assertAgentDeletionRuns(input, runs);
      const runIds = new Set(runs.map((run) => run.id));
      const runIdList = [...runIds];
      this.configRepository.deleteAgentWithinTransaction(input.agentId);
      this.run("DELETE FROM agents WHERE id = ?", input.agentId);
      this.run("DELETE FROM history_seeds WHERE agent_id = ?", input.agentId);
      this.run("DELETE FROM context_compactions WHERE agent_id = ?", input.agentId);
      this.run("DELETE FROM messages WHERE agent_id = ?", input.agentId);
      for (const runId of runIdList) {
        this.run("DELETE FROM tool_calls WHERE run_id = ?", runId);
        this.run("DELETE FROM input_requests WHERE run_id = ?", runId);
        this.run("DELETE FROM run_events WHERE run_id = ?", runId);
        this.run("DELETE FROM runs WHERE id = ?", runId);
        this.runReceiptKeys.delete(runId);
      }
      const runIdMatchers = runIdList.map(String);
      for (const row of this.all<{ scope: string }>("SELECT scope FROM idempotency")) {
        if (row.scope.includes(input.agentId) || runIdMatchers.some((runId) => row.scope.includes(runId))) {
          this.run("DELETE FROM idempotency WHERE scope = ?", row.scope);
        }
      }
      for (const row of this.all<{ operation_key: string; result_json: string }>(
        "SELECT operation_key, result_json FROM operation_receipts",
      )) {
        if (
          row.operation_key.includes(input.agentId)
          || runIdList.some((runId) => isOperationReceiptForRun(
            row.operation_key,
            runId,
            parseJson<unknown>(row.result_json),
          ))
        ) {
          this.deleteOperationReceipt(row.operation_key);
        }
      }
      rmSync(this.contextArchiveDir(input.agentId), { recursive: true, force: true });
    });
    this.configRepository.forgetAgent(input.agentId);
  }

  reviseMessage(
    lease: OwnerLease,
    input: {
      agentId: AgentId;
      messageId: MessageId;
      expectedMessageRevision: number;
      content: import("../runtime-events").UserContent;
      operationId: string;
      effectDigestConfirmation?: string;
    },
  ): import("./contracts").MessageRevisionResult {
    return this.withWrite(lease, ({ incarnation }) => {
      if (!Number.isInteger(input.expectedMessageRevision) || input.expectedMessageRevision < 0) {
        throw new TypeError("expectedMessageRevision must be a non-negative integer");
      }
      if (typeof input.operationId !== "string" || input.operationId.length === 0) {
        throw new TypeError("operationId must be non-empty");
      }
      const normalized = normalizeUserInput({ content: input.content });
      const operationKey = `revise_message:${input.agentId}:${input.operationId}`;
      const operationPayload = canonicalJson([
        input.messageId,
        input.expectedMessageRevision,
        normalized,
        input.effectDigestConfirmation ?? null,
      ] as never);
      const replay = this.replayOperation(operationKey, operationPayload);
      if (replay !== undefined) return replay as import("./contracts").MessageRevisionResult;
      const agentRow = this.requireAgentRow(input.agentId);
      const agent = agentRecordFromRow(agentRow);
      const seed = this.selectHistorySeed(input.agentId);
      const runs = this.selectRunsForAgent(input.agentId);
      const messages = this.selectMessagesForAgent(input.agentId);
      const toolCalls = this.selectToolCallsForAgent(input.agentId);
      const compaction = this.selectContextCompaction(input.agentId);
      const agentSequence = agentRow.agent_sequence;
      const priorExecutions = new Map<RunId, ExecutionToken | undefined>();
      const priorStates = new Map<RunId, RunState>();
      for (const run of runs) {
        priorExecutions.set(run.id, run.execution);
        priorStates.set(run.id, run.state);
      }
      const transition = reviseMessageTransition({
        agent,
        seed,
        runs,
        messages,
        toolCalls,
        compaction,
        currentConfigToken: agent.currentConfigToken,
        messageId: input.messageId,
        expectedMessageRevision: input.expectedMessageRevision,
        normalized,
        effectDigestConfirmation: input.effectDigestConfirmation,
        agentSequence,
        readySequence: nextReadySequenceForRuns(runs, agent.id),
      });
      this.run(
        "UPDATE agents SET agent_sequence = ? WHERE id = ?",
        agentSequence + 1,
        input.agentId,
      );
      for (const run of transition.runs) {
        const prior = priorExecutions.get(run.id);
        if (prior && !run.execution) this.dropClaimReceipt(prior);
        const priorState = priorStates.get(run.id);
        if (priorState !== undefined && priorState !== "cancelled" && run.state === "cancelled") {
          this.dropRunOperationReceipts(run.id);
        }
      }
      this.applyTransition(incarnation, transition);
      if (transition.historySeed !== undefined) {
        this.replaceHistorySeed(agent.id, transition.historySeed);
      }
      this.writeOperationReceipt(
        operationKey,
        operationPayload,
        transition.result,
        transition.replacementRun.id,
      );
      return transition.result;
    });
  }

  createRun(
    lease: OwnerLease,
    input: {
      agentId: AgentId;
      input: UserInput;
      metadata?: JsonObject;
      scope?: ScopeRef;
      cwd?: string;
      phasePayload?: JsonValue;
      entryPhases?: readonly EntryPhaseSpec[];
      pinnedConfigToken?: ConfigToken;
      configuration?: import("../runtime-events").ContextConfiguration;
      idempotencyKey: string;
    },
  ): RunRecord {
    return this.withWrite(lease, ({ incarnation }) => {
      const agentRow = this.requireAgentRow(input.agentId);
      const normalizedInput = normalizeCreateRunInput(input);
      const scope = createIdempotencyScope("start_run", input.agentId, input.idempotencyKey);
      const payload = canonicalStartRunRequest(
        normalizedInput,
        input.metadata,
        input.phasePayload,
        input.entryPhases,
        input.scope,
        input.cwd,
      );
      const replay = this.replayIdempotency(incarnation, scope, payload);
      if (replay !== undefined) return replay as RunRecord;
      const waitingRun = isControlMetadata(input.metadata)
        ? undefined
        : this.selectWaitingRun(input.agentId);
      if (waitingRun) {
        const result = replyToWaitingRun({
          run: waitingRun,
          normalizedInput,
          configuration: input.configuration,
          pinnedConfigToken: input.pinnedConfigToken,
          baseSequence: this.nextMessageSequence(waitingRun.id),
          nextReadySequence: nextReadySequenceForRuns(
            this.selectRunsForAgent(waitingRun.agentId),
            waitingRun.agentId,
          ),
        });
        this.applyTransition(incarnation, result);
        this.writeIdempotency(incarnation, scope, payload, result.run);
        return result.run;
      }
      const agentSequence = agentRow.agent_sequence;
      const run = createQueuedRunRecord({
        agentId: input.agentId,
        agentSequence,
        readySequence: nextReadySequenceForRuns(
          this.selectRunsForAgent(input.agentId),
          input.agentId,
        ),
        input: normalizedInput,
        metadata: input.metadata,
        scope: input.scope,
        cwd: input.cwd,
        phasePayload: input.phasePayload,
        entryPhases: input.entryPhases,
        pinnedConfigToken: input.pinnedConfigToken,
      });
      this.run("UPDATE agents SET agent_sequence = ? WHERE id = ?", agentSequence + 1, input.agentId);
      this.applyTransition(incarnation, {
        run,
        events: [{
          kind: "run_state_changed",
          runId: run.id,
          runRevision: run.revision,
          from: null,
          to: "queued",
        }],
      });
      this.writeIdempotency(incarnation, scope, payload, run);
      return run;
    });
  }

  claimRun(
    lease: OwnerLease,
    input: {
      runId: RunId;
      expectedRevision: number;
      executionId?: ExecutionId;
      messageId?: MessageId;
      configToken?: ConfigToken;
      configuration?: import("../runtime-events").ContextConfiguration;
      additionalContexts?: readonly ContextCandidate[];
    },
  ): RunClaim {
    return this.withWrite(lease, ({ incarnation }) => {
      const executionId = input.executionId ?? (createId("exec") as ExecutionId);
      const operationKey = `claim:${executionId}`;
      const operationPayload = canonicalJson([
        input.runId,
        input.expectedRevision,
        input.messageId ?? null,
        input.configToken ?? null,
        input.configuration ?? null,
        input.additionalContexts ?? null,
      ] as never);
      const replay = this.replayOperation(operationKey, operationPayload);
      if (replay !== undefined) return replay as RunClaim;
      const run = this.requireRun(input.runId);
      assertRunRevision(run, input.expectedRevision);
      const execution: ExecutionToken = {
        runId: run.id,
        ownerEpoch: lease.epoch,
        executionId,
      };
      assertRunCanClaim(run, this.selectRunsForAgent(run.agentId));
      const transition = applyClaimRun({
        run,
        execution,
        configToken: input.configToken,
        configuration: input.configuration,
        additionalContexts: input.additionalContexts,
        messageId: input.messageId,
        baseSequence: this.nextMessageSequence(run.id),
      });
      this.applyTransition(incarnation, transition);
      const result = buildRunClaim({
        run: transition.run,
        execution,
        history: this.activeHistory(run.agentId, run.agentSequence),
      });
      this.writeOperationReceipt(operationKey, operationPayload, result, run.id);
      return result;
    });
  }

  failQueuedRun(
    lease: OwnerLease,
    input: {
      runId: RunId;
      expectedRevision: number;
      failure: Extract<RunFailure, { code: "configuration_unavailable" | "checkpoint_incompatible" }>;
    },
  ): RunRecord {
    return this.withWrite(lease, ({ incarnation }) => {
      const operationKey = `queued_failure:${input.runId}:${input.expectedRevision}:${input.failure.code}`;
      const operationPayload = canonicalJson(input.failure as never);
      const replay = this.replayOperation(operationKey, operationPayload);
      if (replay !== undefined) return replay as RunRecord;
      const run = this.requireRun(input.runId);
      assertRunRevision(run, input.expectedRevision);
      const transition = failQueuedRunTransition({ run, failure: input.failure });
      this.applyTransition(incarnation, transition);
      const result = transition.run;
      this.writeOperationReceipt(operationKey, operationPayload, result, run.id);
      return result;
    });
  }

  commitPhaseEntered(
    lease: OwnerLease,
    input: { runId: RunId; execution: ExecutionToken; expectedRevision: number; phaseId: string; visit: number },
  ): RunRecord {
    return this.withWrite(lease, ({ incarnation }) => {
      if (input.phaseId.length === 0) throw new TypeError("phaseId must be non-empty");
      const operationKey = `phase_entered:${input.runId}:${input.execution.executionId}:${input.visit}`;
      const operationPayload = canonicalJson([input.phaseId, input.expectedRevision] as never);
      const replay = this.replayOperation(operationKey, operationPayload);
      if (replay !== undefined) return replay as RunRecord;
      const run = this.requireRun(input.runId);
      assertExecutionToken(run, input.execution, input.expectedRevision, lease.epoch);
      const visit = this.selectEventsForRun(run.id)
        .filter((event) => event.kind === "phase_entered").length + 1;
      const transition = commitPhaseEnteredTransition({
        run,
        executionId: input.execution.executionId,
        phaseId: input.phaseId,
        visit,
      });
      this.applyTransition(incarnation, transition);
      const result = transition.run;
      this.writeOperationReceipt(operationKey, operationPayload, result, run.id);
      return result;
    });
  }

  commitPhaseOutput(
    lease: OwnerLease,
    input: {
      runId: RunId;
      execution: ExecutionToken;
      expectedRevision: number;
      message: AssistantMessage;
    },
  ): RunRecord {
    return this.withWrite(lease, ({ incarnation }) => {
      const operationKey = `phase_output:${input.message.id}`;
      const operationPayload = canonicalJson([
        input.runId,
        input.execution.executionId,
        input.expectedRevision,
        input.message,
      ] as never);
      const replay = this.replayOperation(operationKey, operationPayload);
      if (replay !== undefined) return replay as RunRecord;
      const run = this.requireRun(input.runId);
      assertExecutionToken(run, input.execution, input.expectedRevision, lease.epoch);
      const transition = commitPhaseOutputTransition({
        run,
        message: input.message,
        messageExists: this.messageExists(input.message.id),
        baseSequence: this.nextMessageSequence(run.id),
      });
      this.applyTransition(incarnation, transition);
      const result = transition.run;
      this.writeOperationReceipt(operationKey, operationPayload, result, run.id);
      return result;
    });
  }

  commitInputRequired(
    lease: OwnerLease,
    input: {
      runId: RunId;
      execution: ExecutionToken;
      expectedRevision: number;
      phase: string;
      prompt?: AssistantMessage;
      checkpoint: ExecutionCheckpoint;
      interactions?: readonly RunInteraction[];
      interactionAnswers?: Readonly<Record<string, import("../runtime-events").JsonValue>>;
      pendingToolCallIds?: readonly ToolCallId[];
    },
  ): RunRecord {
    return this.withWrite(lease, ({ incarnation }) => {
      if (typeof input.phase !== "string" || input.phase.length === 0) {
        throw new TypeError("phase must be non-empty");
      }
      const operationKey = `input_required:${input.runId}:${input.execution.executionId}`;
      const interactions = input.interactions ?? [];
      const operationPayload = canonicalJson([
        input.runId,
        input.expectedRevision,
        input.phase,
        input.prompt ? input.prompt.id : null,
        input.checkpoint,
        interactions,
        input.interactionAnswers ?? null,
      ] as never);
      const replay = this.replayOperation(operationKey, operationPayload);
      if (replay !== undefined) return replay as RunRecord;
      const run = this.requireRun(input.runId);
      assertExecutionToken(run, input.execution, input.expectedRevision, lease.epoch);
      const transition = commitInputRequiredTransition({
        run,
        toolCalls: this.selectToolCallsForRun(run.id),
        phase: input.phase,
        prompt: input.prompt,
        checkpoint: input.checkpoint,
        interactions,
        interactionAnswers: input.interactionAnswers,
        pendingToolCallIds: input.pendingToolCallIds,
        baseSequence: this.nextMessageSequence(run.id),
      });
      this.dropClaimReceipt(run.execution);
      this.applyTransition(incarnation, transition);
      const result = transition.run;
      this.writeOperationReceipt(operationKey, operationPayload, result, run.id);
      return result;
    });
  }

  raiseInteraction(
    lease: OwnerLease,
    input: { runId: RunId; execution: ExecutionToken; expectedRevision: number; interaction: RunInteraction },
  ): InteractionRaise {
    return this.withWrite(lease, ({ incarnation }) => {
      if (input.interaction.id.trim().length === 0) {
        throw new TypeError("interaction id must be non-empty");
      }
      if (input.interaction.prompt.trim().length === 0) {
        throw new TypeError("interaction prompt must be non-empty");
      }
      const operationKey = `interaction_raise:${input.runId}:${input.execution.executionId}:${input.interaction.id}`;
      const operationPayload = canonicalJson([
        input.interaction.id,
        input.interaction.kind,
        input.interaction.prompt,
        input.interaction.payload ?? null,
        input.interaction.toolCallId ?? null,
        input.interaction.createdAt,
        input.interaction.status,
        input.interaction.result ?? null,
      ] as never);
      const replay = this.replayOperation(operationKey, operationPayload);
      if (replay !== undefined) return replay as InteractionRaise;
      const run = this.requireRun(input.runId);
      assertExecutionToken(run, input.execution, input.expectedRevision, lease.epoch);
      const transition = raiseInteractionTransition({ run, interaction: input.interaction });
      if (transition.existing) {
        return buildInteractionRaise({ run, interaction: transition.existing });
      }
      this.applyTransition(incarnation, transition);
      const result = buildInteractionRaise({ run: transition.run, interaction: transition.interaction });
      this.writeOperationReceipt(operationKey, operationPayload, result, run.id);
      return result;
    });
  }

  answerInteraction(
    lease: OwnerLease,
    input: {
      runId: RunId;
      interactionId: string;
      expectedRevision: number;
      input?: JsonValue;
      cancel?: boolean;
      metadata?: JsonObject;
      pinnedConfigToken?: ConfigToken;
      configuration?: import("../runtime-events").ContextConfiguration;
    },
  ): RunRecord {
    return this.withWrite(lease, ({ incarnation }) => {
      if (input.interactionId.trim().length === 0) {
        throw new TypeError("interactionId must be non-empty");
      }
      const operationKey = `interaction_answer:${input.runId}:${input.interactionId}`;
      const operationPayload = canonicalJson([
        input.input ?? null,
        input.cancel ?? false,
        input.metadata ?? null,
      ] as never);
      const replay = this.replayOperation(operationKey, operationPayload);
      if (replay !== undefined) return replay as RunRecord;
      const run = this.requireRun(input.runId);
      assertRunRevision(run, input.expectedRevision);
      const transition = answerInteractionTransition({
        run,
        interactionId: input.interactionId,
        interactionInput: input.input,
        cancel: input.cancel,
        metadata: input.metadata,
        pinnedConfigToken: input.pinnedConfigToken,
        configuration: input.configuration,
        baseSequence: this.nextMessageSequence(run.id),
        nextReadySequence: !run.execution && run.openInteractions?.length === 1
          ? nextReadySequenceForRuns(this.selectRunsForAgent(run.agentId), run.agentId)
          : undefined,
      });
      this.applyTransition(incarnation, transition);
      const result = transition.run;
      this.writeOperationReceipt(operationKey, operationPayload, result, run.id);
      return result;
    });
  }

  reserveToolCall(
    lease: OwnerLease,
    input: {
      runId: RunId;
      execution: ExecutionToken;
      expectedRevision: number;
      requestMessageId: MessageId;
      name: string;
      args: JsonValue;
      toolCallId?: ToolCallId;
      providerToolCallId?: string;
      model?: import("@rowan-agent/models").ModelRef;
      usage?: import("@rowan-agent/models").LlmTokenUsage;
    },
  ): ToolCommit {
    const providerToolCallId = input.providerToolCallId
      ?? (input.toolCallId ? String(input.toolCallId) : createId("provider"));
    const result = this.reserveToolCalls(lease, {
      runId: input.runId,
      execution: input.execution,
      expectedRevision: input.expectedRevision,
      requestMessageId: input.requestMessageId,
      ...(input.model ? { model: input.model } : {}),
      ...(input.usage ? { usage: input.usage } : {}),
      calls: [{
        providerToolCallId,
        name: input.name,
        args: input.args,
        ...(input.toolCallId === undefined ? {} : { toolCallId: input.toolCallId }),
      }],
    });
    return { run: result.run, toolCall: result.toolCalls[0]! };
  }

  reserveToolCalls(
    lease: OwnerLease,
    input: {
      runId: RunId;
      execution: ExecutionToken;
      expectedRevision: number;
      requestMessageId: MessageId;
      calls: readonly import("./contracts").ToolCallReservation[];
      contentBlocks?: readonly StreamBlock[];
      model?: import("@rowan-agent/models").ModelRef;
      usage?: import("@rowan-agent/models").LlmTokenUsage;
    },
  ): ToolBatchCommit {
    return this.withWrite(lease, ({ incarnation }) => {
      assertToolCallReservations(input.calls);
      const operationKey = `tool_reserve_batch:${input.requestMessageId}`;
      const operationPayload = canonicalJson([
        input.runId,
        input.expectedRevision,
        input.execution.executionId,
        input.requestMessageId,
        input.calls,
        input.contentBlocks ?? null,
        input.model ?? null,
        input.usage ?? null,
      ] as never);
      const replay = this.replayOperation(operationKey, operationPayload);
      if (replay !== undefined) return replay as ToolBatchCommit;
      const run = this.requireRun(input.runId);
      assertExecutionToken(run, input.execution, input.expectedRevision, lease.epoch);
      const transition = reserveToolCallsTransition({
        run,
        executionId: input.execution.executionId,
        requestMessageId: input.requestMessageId,
        calls: input.calls,
        contentBlocks: input.contentBlocks,
        model: input.model,
        usage: input.usage,
        baseSequence: this.nextMessageSequence(run.id),
        messageExists: this.messageExists(input.requestMessageId),
        toolCallExists: (toolCallId) => this.toolCallExists(toolCallId),
      });
      this.applyTransition(incarnation, transition);
      const result = buildToolBatchCommit(transition);
      this.writeOperationReceipt(operationKey, operationPayload, result, run.id);
      return result;
    });
  }

  startToolCall(
    lease: OwnerLease,
    input: {
      runId: RunId;
      execution: ExecutionToken;
      expectedRevision: number;
      toolCallId: ToolCallId;
      title?: string;
      kind?: ToolKind;
      locations?: ToolCallLocation[];
      content?: ToolCallContent[];
      _meta?: JsonObject;
    },
  ): ToolCommit {
    return this.withWrite(lease, ({ incarnation }) => {
      const operationKey = `tool_start:${input.toolCallId}:${input.execution.executionId}`;
      const operationPayload = canonicalJson([
        input.runId,
        input.expectedRevision,
        input.execution.executionId,
      ] as never);
      const replay = this.replayOperation(operationKey, operationPayload);
      if (replay !== undefined) return replay as ToolCommit;
      const run = this.requireRun(input.runId);
      assertExecutionToken(run, input.execution, input.expectedRevision, lease.epoch);
      const toolCall = this.requireToolCall(input.toolCallId, run);
      const transition = startToolCallTransition({
        run,
        toolCall,
        executionId: input.execution.executionId,
        title: input.title,
        kind: input.kind,
        locations: input.locations,
        content: input.content,
        _meta: input._meta,
      });
      this.applyTransition(incarnation, transition);
      const result = buildToolCommit(transition);
      this.writeOperationReceipt(operationKey, operationPayload, result, run.id);
      return result;
    });
  }

  suspendToolCall(
    lease: OwnerLease,
    input: {
      runId: RunId;
      execution: ExecutionToken;
      expectedRevision: number;
      toolCallId: ToolCallId;
    },
  ): ToolCommit {
    return this.withWrite(lease, ({ incarnation }) => {
      const operationKey = `tool_suspend:${input.toolCallId}:${input.execution.executionId}`;
      const operationPayload = canonicalJson([
        input.runId,
        input.expectedRevision,
        input.execution.executionId,
      ] as never);
      const replay = this.replayOperation(operationKey, operationPayload);
      if (replay !== undefined) return replay as ToolCommit;
      const run = this.requireRun(input.runId);
      assertExecutionToken(run, input.execution, input.expectedRevision, lease.epoch);
      const toolCall = this.requireToolCall(input.toolCallId, run);
      const transition = suspendToolCallTransition({
        run,
        toolCall,
        executionId: input.execution.executionId,
      });
      this.applyTransition(incarnation, transition);
      const result = buildToolCommit(transition);
      this.writeOperationReceipt(operationKey, operationPayload, result, run.id);
      return result;
    });
  }

  commitToolResult(
    lease: OwnerLease,
    input: {
      runId: RunId;
      execution: ExecutionToken;
      expectedRevision: number;
      toolCallId: ToolCallId;
      result: ToolResult;
      state: "completed" | "failed" | "indeterminate";
      reason?: string;
      title?: string;
      kind?: ToolKind;
      content?: ToolCallContent[];
      locations?: ToolCallLocation[];
      rawOutput?: JsonValue;
      _meta?: JsonObject;
    },
  ): ToolCommit {
    return this.withWrite(lease, ({ incarnation }) => {
      assertToolResultForCommit(input);
      const operationKey = `tool_commit:${input.toolCallId}`;
      const operationPayload = canonicalJson([
        input.runId,
        input.expectedRevision,
        input.execution.executionId,
        input.state,
        input.result,
        input.reason ?? null,
      ] as never);
      const replay = this.replayOperation(operationKey, operationPayload);
      if (replay !== undefined) return replay as ToolCommit;
      const run = this.requireRun(input.runId);
      assertExecutionToken(run, input.execution, input.expectedRevision, lease.epoch);
      const toolCall = this.requireToolCall(input.toolCallId, run);
      if (toolCall.executionId !== input.execution.executionId) {
        throw new RuntimeError("runtime_ownership_lost", {
          reason: "epoch_advanced",
          expectedEpoch: input.execution.ownerEpoch,
          actualEpoch: lease.epoch,
        });
      }
      const priorExecution = run.execution;
      const transition = commitToolResultTransition({
        run,
        toolCall,
        otherToolCalls: this.selectToolCallsForRun(run.id),
        executionId: input.execution.executionId,
        result: input.result,
        state: input.state,
        reason: input.reason,
        title: input.title,
        kind: input.kind,
        content: input.content,
        locations: input.locations,
        rawOutput: input.rawOutput,
        _meta: input._meta,
        baseSequence: this.nextMessageSequence(run.id),
      });
      this.applyTransition(incarnation, transition);
      if (input.state === "indeterminate") {
        this.dropClaimReceipt(priorExecution);
        this.dropRunOperationReceipts(run.id);
      }
      const result = buildToolCommit(transition);
      this.writeOperationReceipt(operationKey, operationPayload, result, run.id);
      return result;
    });
  }

  commitOutcome(
    lease: OwnerLease,
    input: {
      runId: RunId;
      execution: ExecutionToken;
      expectedRevision: number;
      outcome?: Outcome;
      failure?: RunFailure;
      output?: AssistantMessage;
    },
  ): RunRecord {
    return this.withWrite(lease, ({ incarnation }) => {
      const operationKey = `outcome:${input.runId}:${input.execution.executionId}`;
      const operationPayload = canonicalJson([
        input.expectedRevision,
        input.outcome ?? null,
        input.failure ?? null,
        input.output ?? null,
      ] as never);
      const replay = this.replayOperation(operationKey, operationPayload);
      if (replay !== undefined) return replay as RunRecord;
      const run = this.requireRun(input.runId);
      assertExecutionToken(run, input.execution, input.expectedRevision, lease.epoch);
      const priorExecution = run.execution;
      const transition = commitOutcomeTransition({
        run,
        toolCalls: this.selectToolCallsForRun(run.id),
        runMessages: this.selectMessagesForRun(run.id),
        outcome: input.outcome,
        failure: input.failure,
        output: input.output,
        baseSequence: this.nextMessageSequence(run.id),
      });
      this.dropClaimReceipt(priorExecution);
      if (transition.deletedMessageId) {
        this.run("DELETE FROM messages WHERE id = ?", transition.deletedMessageId);
      }
      this.applyTransition(incarnation, transition);
      this.dropRunOperationReceipts(run.id);
      return transition.run;
    });
  }

  cancelRun(
    lease: OwnerLease,
    input: { runId: RunId; expectedRevision?: number; reason?: string; output?: AssistantMessage },
  ): RunRecord {
    return this.withWrite(lease, ({ incarnation }) => {
      const operationKey = `cancel:${input.runId}:${input.expectedRevision ?? "current"}`;
      const operationPayload = canonicalJson([input.reason ?? null, input.output ?? null] as never);
      const replay = this.replayOperation(operationKey, operationPayload);
      if (replay !== undefined) return replay as RunRecord;
      const run = this.requireRun(input.runId);
      if (input.expectedRevision !== undefined) assertRunRevision(run, input.expectedRevision);
      if (input.output !== undefined) {
        const existing = this.get<{ run_id: string }>(
          "SELECT run_id FROM messages WHERE id = ?",
          input.output.id,
        );
        if (existing && existing.run_id !== run.id) {
          throw new TypeError("cancelled output message id belongs to another Run");
        }
        if (
          !isAssistantMessage(input.output)
          || input.output.agentId !== run.agentId
          || input.output.runId !== run.id
          || input.output.interrupted !== true
        ) {
          throw new TypeError("cancelled output must be an interrupted AssistantMessage from this Run");
        }
      }
      const priorExecution = run.execution;
      const transition = cancelRunTransition({
        run,
        messages: this.selectMessagesForRun(run.id),
        toolCalls: this.selectToolCallsForRun(run.id),
        reason: input.reason,
        output: input.output,
      });
      this.dropClaimReceipt(priorExecution);
      this.applyTransition(incarnation, transition);
      this.dropRunOperationReceipts(run.id);
      return transition.run;
    });
  }

  recordToolCall(
    lease: OwnerLease,
    input: {
      runId: RunId;
      execution?: ExecutionToken;
      update: ToolCall | ToolCallUpdate;
      external?: boolean;
      contentIndex?: number;
    },
  ): DurableRunEvent {
    return this.withWrite(lease, ({ incarnation }) => {
      const run = this.requireRun(input.runId);
      if (input.execution) assertRunExecution(run, input.execution, lease.epoch);
      const toolCallId = input.update.toolCallId as ToolCallId;
      const transition = recordToolCallTransition({
        run,
        existing: this.selectToolCall(toolCallId),
        update: input.update,
        executionId: input.execution?.executionId,
        external: input.external,
        contentIndex: input.contentIndex,
      });
      const events = this.applyTransition(incarnation, transition);
      return events.at(-1)!;
    });
  }

  snapshotRun(lease: OwnerLease, runId: RunId): RunSnapshot {
    return this.withRead(lease, ({ incarnation }) => {
      const run = this.requireRun(runId);
      const messageCount = this.get<{ count: number }>(
        "SELECT COUNT(*) AS count FROM messages WHERE run_id = ?",
        runId,
      )!.count;
      const toolCallCount = this.get<{ count: number }>(
        "SELECT COUNT(*) AS count FROM tool_calls WHERE run_id = ?",
        runId,
      )!.count;
      const lastAssistant = this.get<PayloadRow>(
        `SELECT payload_json FROM messages
         WHERE run_id = ? AND role = 'assistant'
         ORDER BY sequence_within_run DESC LIMIT 1`,
        runId,
      );
      return buildRunSnapshot(run, {
        messageCount,
        toolCallCount,
        cursor: this.cursorForRun(incarnation, runId),
        lastAssistantMessage: lastAssistant ? parseJson<AssistantMessage>(lastAssistant.payload_json) : undefined,
      });
    });
  }

  runMessages(lease: OwnerLease, runId: RunId): readonly Message[] {
    return this.withRead(lease, () => {
      this.requireRun(runId);
      return this.selectMessagesForRun(runId);
    });
  }

  history(lease: OwnerLease, agentId: AgentId): readonly Message[] {
    return this.withRead(lease, () => {
      this.requireAgentRow(agentId);
      return this.activeHistory(agentId, Number.MAX_SAFE_INTEGER);
    });
  }

  listAgents(lease: OwnerLease): readonly AgentRecord[] {
    return this.withRead(lease, () =>
      this.all<AgentRow>(
        `SELECT ${AGENT_COLUMNS} FROM agents ORDER BY created_at ASC, rowid ASC`,
      ).map(agentRecordFromRow).sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
    );
  }

  listRuns(
    lease: OwnerLease,
    input: { agentId?: AgentId; states?: readonly RunState[] } = {},
  ): readonly RunRecord[] {
    return this.withRead(lease, () => {
      const clauses: string[] = [];
      const params: SqlParam[] = [];
      if (input.agentId !== undefined) {
        clauses.push("agent_id = ?");
        params.push(input.agentId);
      }
      if (input.states !== undefined) {
        if (input.states.length === 0) return [];
        clauses.push(`state IN (${input.states.map(() => "?").join(", ")})`);
        params.push(...input.states);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      return this.all<PayloadRow>(
        `SELECT payload_json FROM runs ${where} ORDER BY agent_sequence ASC, id ASC`,
        ...params,
      ).map((row) => parseJson<RunRecord>(row.payload_json))
        .sort((a, b) => a.agentSequence - b.agentSequence || a.id.localeCompare(b.id));
    });
  }

  listEvents(lease: OwnerLease, input: { after?: EventCursor } = {}): readonly DurableRunEvent[] {
    return this.withRead(lease, ({ incarnation, retentionFloor }) => {
      const after = input.after
        ? parseEventCursor(input.after, incarnation)
        : retentionFloor - 1;
      if (input.after && after < retentionFloor - 1) {
        throw new RuntimeError("invalid_cursor", { cursorType: "event", reason: "expired" });
      }
      if (after > this.readEventSequence()) {
        throw new RuntimeError("invalid_cursor", { cursorType: "event", reason: "beyond_waterline" });
      }
      return this.all<PayloadRow>(
        "SELECT payload_json FROM run_events WHERE sequence > ? ORDER BY sequence ASC",
        after,
      ).map((row) => parseJson<DurableRunEvent>(row.payload_json));
    });
  }

  openConsumer(lease: OwnerLease, consumerId: string): ConsumerRegistration {
    return this.withRead(lease, ({ incarnation }) => {
      if (consumerId.trim().length === 0) throw new TypeError("consumerId must be non-empty");
      const checkpoint = this.get<{ sequence: number }>(
        "SELECT sequence FROM consumer_checkpoints WHERE consumer_id = ?",
        consumerId,
      );
      return {
        ...(checkpoint ? { cursor: `${incarnation}:${checkpoint.sequence}` as EventCursor } : {}),
        waterline: `${incarnation}:${this.readEventSequence()}` as EventCursor,
      };
    });
  }

  advanceConsumerCheckpoint(
    lease: OwnerLease,
    input: { consumerId: string; cursor: EventCursor },
  ): void {
    this.withWrite(lease, ({ incarnation, retentionFloor }) => {
      const next = parseEventCursor(input.cursor, incarnation);
      if (next < retentionFloor - 1) {
        throw new RuntimeError("invalid_cursor", { cursorType: "event", reason: "expired" });
      }
      if (next > this.readEventSequence()) {
        throw new RuntimeError("invalid_cursor", { cursorType: "event", reason: "beyond_waterline" });
      }
      const previous = this.get<{ sequence: number }>(
        "SELECT sequence FROM consumer_checkpoints WHERE consumer_id = ?",
        input.consumerId,
      );
      if (previous && previous.sequence >= next) return;
      this.run(
        `INSERT INTO consumer_checkpoints (consumer_id, sequence, event_id, updated_at)
         VALUES (?, ?, NULL, ?)
         ON CONFLICT(consumer_id) DO UPDATE SET
           sequence = excluded.sequence,
           event_id = excluded.event_id,
           updated_at = excluded.updated_at`,
        input.consumerId,
        next,
        createTimestamp(),
      );
    });
  }

  contextStatus(lease: OwnerLease, agentId: AgentId, contextWindow: number): ContextStatus {
    return this.withRead(lease, () => {
      this.requireAgentRow(agentId);
      assertContextWindow(contextWindow);
      const history = this.activeHistory(agentId, Number.MAX_SAFE_INTEGER);
      const record = this.selectContextCompaction(agentId);
      const messages = selectContextMessages({
        agentId,
        history,
        record,
        recentTokenBudget: 20_000,
      });
      return computeContextStatus({ messages, record, contextWindow });
    });
  }

  contextMessages(lease: OwnerLease, agentId: AgentId, recentTokenBudget = 20_000): readonly Message[] {
    return this.withRead(lease, () => {
      this.requireAgentRow(agentId);
      assertRecentTokenBudget(recentTokenBudget);
      const history = this.activeHistory(agentId, Number.MAX_SAFE_INTEGER);
      return selectContextMessages({
        agentId,
        history,
        record: this.selectContextCompaction(agentId),
        recentTokenBudget,
      });
    });
  }

  async commitContextCompaction(lease: OwnerLease, record: ContextCompactionRecord): Promise<ContextCompactionRecord> {
    return this.withWrite(lease, () => {
      this.requireAgentRow(record.agentId);
      assertContextCompactionRecord(record);
      const existing = this.selectContextCompaction(record.agentId);
      if (existing?.id === record.id) return existing;
      const next = structuredClone(record);
      this.run(
        `INSERT INTO context_compactions (agent_id, payload_json) VALUES (?, ?)
         ON CONFLICT(agent_id) DO UPDATE SET payload_json = excluded.payload_json`,
        record.agentId,
        JSON.stringify(next),
      );
      this.queueSessionArchive([{
        agentId: record.agentId,
        value: { schemaVersion: 1, kind: "context_compacted", record: next },
      }]);
      return next;
    });
  }

  compact(lease: OwnerLease, input: { now?: string; retentionMs?: number } = {}): RetentionResult {
    const result = this.withWrite(lease, ({ incarnation, retentionFloor }) => {
      const retentionMs = input.retentionMs ?? 7 * 24 * 60 * 60 * 1000;
      if (!Number.isFinite(retentionMs) || retentionMs < 0) {
        throw new TypeError("retentionMs must be a non-negative finite number");
      }
      const now = input.now === undefined ? Date.now() : Date.parse(input.now);
      if (!Number.isFinite(now)) throw new TypeError("now must be an ISO timestamp");
      const plan = computeRetentionPlan({
        incarnation,
        retentionFloor,
        eventSequence: this.readEventSequence(),
        now,
        retentionMs,
        events: this.selectAllEvents(),
        runs: this.selectAllRuns(),
        messages: this.selectAllMessages(),
        toolCalls: this.selectAllToolCalls(),
        consumerCheckpoints: this.selectConsumerCheckpoints(incarnation),
      });
      if (plan.retentionFloor !== retentionFloor) {
        this.run(
          `INSERT INTO runtime_meta (key, value) VALUES (?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
          RETENTION_FLOOR_KEY,
          String(plan.retentionFloor),
        );
        this.run("DELETE FROM run_events WHERE sequence <= ?", plan.deleteThrough);
        for (const consumerId of plan.expiredConsumerIds) {
          this.run("DELETE FROM consumer_checkpoints WHERE consumer_id = ?", consumerId);
        }
      }
      for (const runId of plan.deletedRunIds) {
        this.run("DELETE FROM runs WHERE id = ?", runId);
        this.run("DELETE FROM input_requests WHERE run_id = ?", runId);
        this.runReceiptKeys.delete(runId);
      }
      for (const messageId of plan.deletedMessageIds) {
        this.run("DELETE FROM messages WHERE id = ?", messageId);
      }
      for (const toolCallId of plan.deletedToolCallIds) {
        this.run("DELETE FROM tool_calls WHERE id = ?", toolCallId);
      }
      return {
        deletedRunIds: [...plan.deletedRunIds],
        deletedToolCallIds: [...plan.deletedToolCallIds],
        deletedEventCount: plan.deletedEventIds.length,
        retentionFloor: `${incarnation}:${plan.retentionFloor}` as EventCursor,
        ...(plan.deletedRunIds.length === 0 && plan.deletedEventIds.length === 0
          ? { skipped: "no_eligible_events" as const }
          : {}),
      };
    });
    if (result.deletedEventCount > 0 || result.deletedRunIds.length > 0) {
      this.database.run("PRAGMA wal_checkpoint(PASSIVE)");
      this.database.run("PRAGMA incremental_vacuum");
    }
    return result;
  }

  private tableNames(): string[] {
    return this.all<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    ).map((row) => row.name);
  }

  private ensureStorage(): void {
    const tables = this.tableNames();
    if (tables.length === 0) {
      this.immediateTransaction(() => {
        for (const statement of CANONICAL_SCHEMA_SQL.split(";")) {
          const sql = statement.trim();
          if (sql.length > 0) this.database.run(sql);
        }
        const insertMeta = this.database.prepare("INSERT INTO runtime_meta (key, value) VALUES (?, ?)");
        insertMeta.run("schema", SCHEMA_VALUE);
        insertMeta.run("incarnation", createId("store"));
        insertMeta.run(RETENTION_FLOOR_KEY, "1");
        this.database.run(
          `INSERT INTO runtime_owner (singleton, owner_id, owner_token, epoch, expires_at, released_epoch)
           VALUES (?, NULL, NULL, 0, NULL, NULL)`,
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
      schema = this.get<{ value: string }>(
        "SELECT value FROM runtime_meta WHERE key = 'schema'",
      )?.value ?? null;
      if (schema === null) {
        schema = this.get<{ value: string }>(
          "SELECT value FROM runtime_meta WHERE key = 'schema_version'",
        )?.value ?? null;
      }
    }
    const complete = tableSet.size === expected.size
      && [...expected].every((table) => tableSet.has(table));
    if (schema !== SCHEMA_VALUE || !complete) {
      let found: string | null;
      if (schema === SCHEMA_VALUE) {
        const missing = [...expected].filter((table) => !tableSet.has(table)).sort();
        const unexpected = tables.filter((table) => !expected.has(table)).sort();
        found = [
          ...missing.map((table) => `missing:${table}`),
          ...unexpected.map((table) => `unexpected:${table}`),
        ].join(",");
      } else {
        found = schema ?? (tables.length > 0 ? tables.join(",") : null);
      }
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

  private immediateTransaction<T>(operation: () => T): T {
    this.database.run("BEGIN IMMEDIATE");
    const ownsArchiveBuffer = this.pendingSessionArchiveEntries === undefined;
    const archiveEntries = this.pendingSessionArchiveEntries ?? [];
    if (ownsArchiveBuffer) this.pendingSessionArchiveEntries = archiveEntries;
    let result: T;
    try {
      result = operation();
      this.database.run("COMMIT");
    } catch (error) {
      try {
        this.database.run("ROLLBACK");
      } catch {
        // Preserve the original failure when SQLite already rolled back.
      }
      throw error;
    } finally {
      if (ownsArchiveBuffer) this.pendingSessionArchiveEntries = undefined;
    }
    if (ownsArchiveBuffer) this.appendSessionArchive(archiveEntries);
    return result;
  }

  private readTransaction<T>(operation: () => T): T {
    this.database.run("BEGIN");
    try {
      const result = operation();
      this.database.run("COMMIT");
      return result;
    } catch (error) {
      try {
        this.database.run("ROLLBACK");
      } catch {
        // Preserve the original failure when SQLite already rolled back.
      }
      throw error;
    }
  }

  private withWrite<T>(lease: OwnerLease, operation: (meta: StoreMeta) => T): T {
    this.assertOpen();
    return this.immediateTransaction(() => {
      const meta = this.readMeta();
      assertOwner(lease, this.readOwnerLease(), { requireLive: true });
      return operation(meta);
    });
  }

  private withRead<T>(lease: OwnerLease, operation: (meta: StoreMeta) => T): T {
    this.assertOpen();
    return this.readTransaction(() => {
      const meta = this.readMeta();
      assertOwner(lease, this.readOwnerLease(), { requireLive: true });
      return operation(meta);
    });
  }

  private assertOpen(): void {
    if (this.closed) throw new RuntimeError("runtime_closed", null);
  }

  private readMeta(): StoreMeta {
    const rows = this.all<{ key: string; value: string }>("SELECT key, value FROM runtime_meta");
    const values = new Map(rows.map((row) => [row.key, row.value]));
    const schema = values.get("schema") ?? null;
    if (schema !== SCHEMA_VALUE) throw unsupportedStoreVersion(schema);
    const incarnation = values.get("incarnation");
    if (!incarnation) throw unsupportedStoreVersion(schema);
    const floorValue = values.get(RETENTION_FLOOR_KEY);
    const retentionFloor = floorValue === undefined ? 1 : Number(floorValue);
    if (!Number.isSafeInteger(retentionFloor) || retentionFloor < 0) {
      throw unsupportedStoreVersion(schema);
    }
    return { incarnation, retentionFloor };
  }

  private readOwnerRow(): OwnerRow {
    const row = this.get<OwnerRow>(
      `SELECT singleton, owner_id, owner_token, epoch, expires_at, released_epoch
       FROM runtime_owner WHERE singleton = ?`,
      OWNER_SINGLETON,
    );
    if (!row) {
      throw new Error("runtime_owner row is missing from a rowan:1 database.");
    }
    return row;
  }

  private readOwnerLease(): OwnerLease | undefined {
    return ownerLeaseFromRow(this.readOwnerRow());
  }

  private readEventSequence(): number {
    const row = this.get<{ seq: number }>(
      "SELECT seq FROM sqlite_sequence WHERE name = 'run_events'",
    );
    return row?.seq ?? 0;
  }

  private selectAgentRow(agentId: AgentId): AgentRow | undefined {
    return this.get<AgentRow>(
      `SELECT ${AGENT_COLUMNS} FROM agents WHERE id = ?`,
      agentId,
    ) ?? undefined;
  }

  private requireAgentRow(agentId: AgentId): AgentRow {
    const row = this.selectAgentRow(agentId);
    if (!row) throw new RuntimeError("agent_not_found", { agentId });
    return row;
  }

  private upsertAgent(agent: StoredAgent, agentSequence: number): void {
    this.run(
      `INSERT INTO agents (
         id, agent_sequence, metadata_json, parent_agent_id, config_token, config_identity,
         created_at, activated_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         agent_sequence = excluded.agent_sequence,
         metadata_json = excluded.metadata_json,
         parent_agent_id = excluded.parent_agent_id,
         config_token = excluded.config_token,
         config_identity = excluded.config_identity,
         created_at = excluded.created_at,
         activated_at = excluded.activated_at,
         updated_at = excluded.updated_at`,
      agent.id,
      agentSequence,
      agent.metadata === undefined ? null : JSON.stringify(agent.metadata),
      agent.parentAgentId ?? null,
      agent.currentConfigToken ?? null,
      agent.currentConfigIdentity ?? null,
      agent.createdAt,
      agent.activatedAt ?? null,
      agent.updatedAt,
    );
  }

  private requireRun(runId: RunId): StoredRun {
    const row = this.get<PayloadRow>("SELECT payload_json FROM runs WHERE id = ?", runId);
    if (!row) throw new RuntimeError("run_not_found", { runId });
    return parseJson<StoredRun>(row.payload_json);
  }

  private upsertRun(run: StoredRun): void {
    this.run(
      `INSERT INTO runs (
         id, agent_id, agent_sequence, state, revision, payload_json, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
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

  private selectRunsForAgent(agentId: AgentId): StoredRun[] {
    return this.all<PayloadRow>(
      "SELECT payload_json FROM runs WHERE agent_id = ? ORDER BY rowid ASC",
      agentId,
    ).map((row) => parseJson<StoredRun>(row.payload_json));
  }

  private selectWaitingRun(agentId: AgentId): StoredRun | undefined {
    const row = this.get<PayloadRow>(
      `SELECT payload_json FROM runs
       WHERE agent_id = ? AND state = 'input_required'
       ORDER BY agent_sequence ASC, id ASC LIMIT 1`,
      agentId,
    );
    return row ? parseJson<StoredRun>(row.payload_json) : undefined;
  }

  private upsertMessage(message: Message): void {
    this.run(
      `INSERT INTO messages (
         id, agent_id, run_id, sequence_within_run, role, payload_json, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?)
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

  private selectMessagesForRun(runId: RunId): Message[] {
    return this.all<PayloadRow>(
      `SELECT payload_json FROM messages
       WHERE run_id = ? ORDER BY sequence_within_run ASC`,
      runId,
    ).map((row) => parseJson<Message>(row.payload_json));
  }

  private selectMessagesForAgent(agentId: AgentId): Message[] {
    return this.all<PayloadRow>(
      `SELECT payload_json FROM messages
       WHERE agent_id = ? ORDER BY rowid ASC`,
      agentId,
    ).map((row) => parseJson<Message>(row.payload_json));
  }

  private nextMessageSequence(runId: RunId): number {
    return this.get<{ count: number }>(
      "SELECT COUNT(*) AS count FROM messages WHERE run_id = ?",
      runId,
    )!.count;
  }

  private messageExists(messageId: MessageId): boolean {
    return this.get<{ present: number }>(
      "SELECT 1 AS present FROM messages WHERE id = ?",
      messageId,
    ) !== null;
  }

  private requireToolCall(toolCallId: ToolCallId, run: StoredRun): StoredToolCall {
    const toolCall = this.selectToolCall(toolCallId);
    if (!toolCall || toolCall.runId !== run.id) {
      throw new RuntimeError("run_state_conflict", {
        runId: run.id,
        expected: ["running"],
        actual: run.state,
      });
    }
    return toolCall;
  }

  private selectToolCall(toolCallId: ToolCallId): StoredToolCall | undefined {
    const row = this.get<PayloadRow>(
      "SELECT payload_json FROM tool_calls WHERE id = ?",
      toolCallId,
    );
    return row ? parseJson<StoredToolCall>(row.payload_json) : undefined;
  }

  private toolCallExists(toolCallId: ToolCallId): boolean {
    return this.get<{ present: number }>(
      "SELECT 1 AS present FROM tool_calls WHERE id = ?",
      toolCallId,
    ) !== null;
  }

  private selectToolCallsForRun(runId: RunId): StoredToolCall[] {
    return this.all<PayloadRow>(
      "SELECT payload_json FROM tool_calls WHERE run_id = ? ORDER BY rowid ASC",
      runId,
    ).map((row) => parseJson<StoredToolCall>(row.payload_json));
  }

  private selectToolCallsForAgent(agentId: AgentId): StoredToolCall[] {
    return this.all<PayloadRow>(
      `SELECT payload_json FROM tool_calls
       WHERE run_id IN (SELECT id FROM runs WHERE agent_id = ?)
       ORDER BY rowid ASC`,
      agentId,
    ).map((row) => parseJson<StoredToolCall>(row.payload_json));
  }

  private upsertToolCall(toolCall: StoredToolCall): void {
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
      toolCall.state ?? toolCall.status ?? "",
      JSON.stringify(toolCall),
    );
  }

  private selectEventsForRun(runId: RunId): DurableRunEvent[] {
    return this.all<PayloadRow>(
      "SELECT payload_json FROM run_events WHERE run_id = ? ORDER BY sequence ASC",
      runId,
    ).map((row) => parseJson<DurableRunEvent>(row.payload_json));
  }

  private selectAllEvents(): DurableRunEvent[] {
    return this.all<PayloadRow>(
      "SELECT payload_json FROM run_events ORDER BY sequence ASC",
    ).map((row) => parseJson<DurableRunEvent>(row.payload_json));
  }

  private selectAllRuns(): StoredRun[] {
    return this.all<PayloadRow>(
      "SELECT payload_json FROM runs ORDER BY rowid ASC",
    ).map((row) => parseJson<StoredRun>(row.payload_json));
  }

  private selectAllMessages(): Message[] {
    return this.all<PayloadRow>(
      "SELECT payload_json FROM messages ORDER BY rowid ASC",
    ).map((row) => parseJson<Message>(row.payload_json));
  }

  private selectAllToolCalls(): StoredToolCall[] {
    return this.all<PayloadRow>(
      "SELECT payload_json FROM tool_calls ORDER BY rowid ASC",
    ).map((row) => parseJson<StoredToolCall>(row.payload_json));
  }

  private selectConsumerCheckpoints(incarnation: string): Array<readonly [string, EventCursor]> {
    return this.all<{ consumer_id: string; sequence: number }>(
      "SELECT consumer_id, sequence FROM consumer_checkpoints ORDER BY consumer_id ASC",
    ).map((row) => [row.consumer_id, `${incarnation}:${row.sequence}` as EventCursor]);
  }

  private selectHistorySeed(agentId: AgentId): Message[] {
    return this.all<PayloadRow>(
      "SELECT payload_json FROM history_seeds WHERE agent_id = ? ORDER BY sequence ASC",
      agentId,
    ).map((row) => parseJson<Message>(row.payload_json));
  }

  private replaceHistorySeed(agentId: AgentId, seed: readonly Message[]): void {
    this.run("DELETE FROM history_seeds WHERE agent_id = ?", agentId);
    for (let index = 0; index < seed.length; index += 1) {
      this.run(
        "INSERT INTO history_seeds (agent_id, sequence, payload_json) VALUES (?, ?, ?)",
        agentId,
        index,
        JSON.stringify(seed[index]!),
      );
    }
  }

  private selectContextCompaction(agentId: AgentId): ContextCompactionRecord | undefined {
    const row = this.get<PayloadRow>(
      "SELECT payload_json FROM context_compactions WHERE agent_id = ?",
      agentId,
    );
    return row ? parseJson<ContextCompactionRecord>(row.payload_json) : undefined;
  }

  private readIdempotencyReceipt(scope: string): IdempotencyReceipt | undefined {
    const row = this.get<{ payload_json: string; result_json: string }>(
      "SELECT payload_json, result_json FROM idempotency WHERE scope = ?",
      scope,
    );
    if (!row) return undefined;
    return { payload: row.payload_json, result: parseJson<unknown>(row.result_json) };
  }

  private writeIdempotencyReceipt(scope: string, payload: string, result: unknown): void {
    this.run(
      `INSERT INTO idempotency (scope, payload_json, result_json) VALUES (?, ?, ?)
       ON CONFLICT(scope) DO UPDATE SET
         payload_json = excluded.payload_json,
         result_json = excluded.result_json`,
      scope,
      payload,
      JSON.stringify(result),
    );
  }

  private replayIdempotency(
    incarnation: string,
    scope: readonly string[],
    payload: string,
  ): unknown | undefined {
    const key = encodeIdempotencyScope(incarnation, scope as never);
    return assertIdempotencyMatch(this.readIdempotencyReceipt(key), payload, scope);
  }

  private writeIdempotency(
    incarnation: string,
    scope: readonly string[],
    payload: string,
    result: unknown,
  ): void {
    const key = encodeIdempotencyScope(incarnation, scope as never);
    this.writeIdempotencyReceipt(key, payload, result);
  }

  private readOperationReceipt(key: string): IdempotencyReceipt | undefined {
    const row = this.get<{ payload_json: string; result_json: string }>(
      "SELECT payload_json, result_json FROM operation_receipts WHERE operation_key = ?",
      key,
    );
    if (!row) return undefined;
    return { payload: row.payload_json, result: parseJson<unknown>(row.result_json) };
  }

  private replayOperation(key: string, payload: string): unknown | undefined {
    return assertOperationReceiptMatch(this.readOperationReceipt(key), payload, key);
  }

  private writeOperationReceipt(
    key: string,
    payload: string,
    result: unknown,
    runId?: RunId,
  ): void {
    this.run(
      `INSERT INTO operation_receipts (operation_key, payload_json, result_json) VALUES (?, ?, ?)
       ON CONFLICT(operation_key) DO UPDATE SET
         payload_json = excluded.payload_json,
         result_json = excluded.result_json`,
      key,
      payload,
      JSON.stringify(result),
    );
    if (runId) {
      let keys = this.runReceiptKeys.get(runId);
      if (!keys) {
        keys = new Set();
        this.runReceiptKeys.set(runId, keys);
      }
      keys.add(key);
    }
  }

  private deleteOperationReceipt(key: string): void {
    this.run("DELETE FROM operation_receipts WHERE operation_key = ?", key);
    for (const [runId, keys] of this.runReceiptKeys) {
      if (!keys.delete(key)) continue;
      if (keys.size === 0) this.runReceiptKeys.delete(runId);
    }
  }

  private dropClaimReceipt(execution: ExecutionToken | undefined): void {
    if (!execution) return;
    this.deleteOperationReceipt(`claim:${execution.executionId}`);
  }

  private dropRunOperationReceipts(runId: RunId): void {
    const keys = new Set<string>(this.runReceiptKeys.get(runId));
    for (const row of this.all<{ operation_key: string; result_json: string }>(
      "SELECT operation_key, result_json FROM operation_receipts",
    )) {
      if (isOperationReceiptForRun(row.operation_key, runId, parseJson<unknown>(row.result_json))) {
        keys.add(row.operation_key);
      }
    }
    for (const key of keys) this.deleteOperationReceipt(key);
    this.runReceiptKeys.delete(runId);
  }

  private dropSettledClaimReceipts(): void {
    const activeExecutionIds = new Set<string>();
    for (const row of this.all<PayloadRow>(
      "SELECT payload_json FROM runs WHERE state IN ('running', 'input_required')",
    )) {
      const run = parseJson<StoredRun>(row.payload_json);
      if (run.execution) activeExecutionIds.add(run.execution.executionId);
    }
    for (const row of this.all<{ operation_key: string }>(
      "SELECT operation_key FROM operation_receipts WHERE substr(operation_key, 1, 6) = 'claim:'",
    )) {
      const executionId = row.operation_key.slice("claim:".length);
      if (!activeExecutionIds.has(executionId)) this.deleteOperationReceipt(row.operation_key);
    }
  }

  private compactTerminalReceipts(): void {
    const runStates = new Map<RunId, RunState>();
    for (const row of this.all<{ id: string; state: string }>("SELECT id, state FROM runs")) {
      runStates.set(row.id as RunId, row.state as RunState);
    }
    for (const row of this.all<{ operation_key: string; payload_json: string }>(
      "SELECT operation_key, payload_json FROM operation_receipts",
    )) {
      const runId = inferRunIdForReceipt(
        row.operation_key,
        row.payload_json,
        (candidate) => runStates.has(candidate),
      );
      if (!runId) continue;
      const state = runStates.get(runId);
      if (state !== undefined && !isTerminalRunState(state)) continue;
      this.deleteOperationReceipt(row.operation_key);
    }
  }

  private activeHistory(agentId: AgentId, beforeSequence: number): readonly Message[] {
    return buildActiveHistory({
      agentId,
      seed: this.selectHistorySeed(agentId),
      runs: this.selectRunsForAgent(agentId),
      messages: this.selectMessagesForAgent(agentId),
      beforeSequence,
    });
  }

  private interruptRunsForOwner(incarnation: string, ownerEpoch: number, message: string): void {
    const candidateRows = this.all<PayloadRow>(
      "SELECT payload_json FROM runs WHERE state NOT IN ('completed', 'failed', 'cancelled')",
    );
    for (const row of candidateRows) {
      const run = parseJson<StoredRun>(row.payload_json);
      if (!run.execution || run.execution.ownerEpoch > ownerEpoch) continue;
      const result = interruptOwnerRunTransition({
        run,
        messages: this.selectMessagesForRun(run.id),
        toolCalls: this.selectToolCallsForRun(run.id),
        ownerEpoch,
        message,
      });
      this.applyTransition(incarnation, result);
      this.dropClaimReceipt(run.execution);
      this.dropRunOperationReceipts(run.id);
    }
  }

  private applyTransition(incarnation: string, result: TransitionResult): DurableRunEvent[] {
    const runs = [...(result.runs ?? []), ...(result.run ? [result.run] : [])];
    for (const run of runs) this.upsertRun(run);
    for (const messageId of result.deletedMessageIds ?? []) {
      this.run("DELETE FROM messages WHERE id = ?", messageId);
    }
    const messages = new Map<MessageId, Message>();
    for (const message of result.messages ?? []) messages.set(message.id, message);
    const toolCalls = new Map<ToolCallId, StoredToolCall>();
    for (const toolCall of result.toolCalls ?? []) toolCalls.set(toolCall.id, toolCall);
    for (const event of result.events) {
      if (event.kind === "message_committed" || event.kind === "message_revised") {
        messages.set(event.message.id, event.message);
      } else if (event.kind === "tool_state_changed") {
        toolCalls.set(event.toolCall.id, event.toolCall);
      }
    }
    for (const message of messages.values()) this.upsertMessage(message);
    for (const toolCall of toolCalls.values()) this.upsertToolCall(toolCall);
    const events: DurableRunEvent[] = [];
    if (result.events.length > 0) {
      const runsById = new Map<string, StoredRun>(runs.map((run) => [run.id, run]));
      let sequence = this.readEventSequence();
      for (const draft of result.events) {
        const run = runsById.get(draft.runId) ?? this.requireRun(draft.runId);
        sequence += 1;
        const base = buildEventBase({
          id: createId("evt") as EventId,
          cursor: `${incarnation}:${sequence}` as EventCursor,
          createdAt: createTimestamp(),
          run,
          runRevision: draft.runRevision,
        });
        const event = buildDurableEvent(base, draft);
        this.run(
          `INSERT INTO run_events (sequence, id, run_id, payload_json, created_at)
           VALUES (?, ?, ?, ?, ?)`,
          sequence,
          event.id,
          event.runId,
          JSON.stringify(event),
          event.createdAt,
        );
        events.push(event);
      }
      this.queueSessionArchive(events.map((event) => ({
        agentId: event.agentId,
        value: { schemaVersion: 1, kind: "rowan_event", event },
      })));
    }
    return events;
  }

  private cursorForRun(incarnation: string, runId: RunId): EventCursor {
    const row = this.get<{ sequence: number; payload_json: string }>(
      `SELECT sequence, payload_json FROM run_events
       WHERE run_id = ? ORDER BY sequence DESC LIMIT 1`,
      runId,
    );
    if (!row) return `${incarnation}:0` as EventCursor;
    try {
      const event = parseJson<Partial<DurableRunEvent>>(row.payload_json);
      if (typeof event.cursor === "string") return event.cursor;
    } catch {
      // Fall through to the row sequence for archived/fixture payloads.
    }
    return `${incarnation}:${row.sequence}` as EventCursor;
  }

  private ensureAgentArchive(agentId: AgentId): void {
    mkdirSync(this.archiveRoot, { recursive: true, mode: 0o700 });
    chmodSync(this.archiveRoot, 0o700);
    const archiveDir = this.contextArchiveDir(agentId);
    const toolDir = join(archiveDir, "tool-results");
    mkdirSync(toolDir, { recursive: true, mode: 0o700 });
    chmodSync(archiveDir, 0o700);
    chmodSync(toolDir, 0o700);
  }

  private appendSessionArchive(
    entries: readonly SessionArchiveEntry[],
  ): void {
    if (entries.length === 0) return;
    mkdirSync(this.archiveRoot, { recursive: true, mode: 0o700 });
    chmodSync(this.archiveRoot, 0o700);
    const linesByAgent = new Map<string, string[]>();
    for (const entry of entries) {
      const agentId = String(entry.agentId);
      let lines = linesByAgent.get(agentId);
      if (!lines) {
        lines = [];
        linesByAgent.set(agentId, lines);
      }
      lines.push(`${JSON.stringify(entry.value)}\n`);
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

  private queueSessionArchive(entries: readonly SessionArchiveEntry[]): void {
    if (entries.length === 0) return;
    if (!this.pendingSessionArchiveEntries) {
      throw new Error("Session archive entries require an active transaction.");
    }
    this.pendingSessionArchiveEntries.push(...entries);
  }

  private all<T>(sql: string, ...params: SqlParam[]): T[] {
    return this.database.query(sql).all(...params) as T[];
  }

  private get<T>(sql: string, ...params: SqlParam[]): T | null {
    return this.database.query(sql).get(...params) as T | null;
  }

  private run(sql: string, ...params: SqlParam[]): void {
    this.database.query(sql).run(...params);
  }
}

class SqliteOwnedStore implements OwnedStore {
  constructor(private readonly store: SqliteStore, public lease: OwnerLease) {}

  contextArchiveDir(agentId: AgentId): string {
    return this.store.contextArchiveDir(agentId);
  }

  async createAgentWithConfiguration(input: {
    idempotencyKey: string;
    agentId?: AgentId;
    metadata?: JsonObject;
    parentAgentId?: AgentId;
    configuration?: import("./configuration-snapshot").AgentConfiguration | import("./configuration-snapshot").ConfigurationSnapshot;
    configToken?: ConfigToken;
    configIdentity?: string;
    configOperationId?: string;
    historySeed?: readonly Message[];
  }): Promise<AgentRecord> {
    return this.store.createAgentWithConfiguration(this.lease, input);
  }

  async updateAgentConfigToken(input: {
    agentId: AgentId;
    token: ConfigToken;
    configIdentity?: string;
    idempotencyKey: string;
  }): Promise<AgentRecord> {
    return this.store.updateAgentConfigToken(this.lease, input);
  }

  async deleteAgent(input: AgentDeletionRequest): Promise<void> {
    this.store.deleteAgent(this.lease, input);
  }

  async reviseMessage(input: {
    agentId: AgentId;
    messageId: MessageId;
    expectedMessageRevision: number;
    content: import("../runtime-events").UserContent;
    operationId: string;
    effectDigestConfirmation?: string;
  }): Promise<import("./contracts").MessageRevisionResult> {
    return this.store.reviseMessage(this.lease, input);
  }

  async createRun(input: {
    agentId: AgentId;
    input: UserInput;
    metadata?: JsonObject;
    scope?: ScopeRef;
    cwd?: string;
    phasePayload?: JsonValue;
    entryPhases?: readonly EntryPhaseSpec[];
    pinnedConfigToken?: ConfigToken;
    configuration?: import("../runtime-events").ContextConfiguration;
    idempotencyKey: string;
  }): Promise<RunRecord> {
    return this.store.createRun(this.lease, input);
  }

  async claimRun(input: {
    runId: RunId;
    expectedRevision: number;
    executionId?: ExecutionId;
    messageId?: MessageId;
    configToken?: ConfigToken;
    configuration?: import("../runtime-events").ContextConfiguration;
    additionalContexts?: readonly ContextCandidate[];
  }): Promise<RunClaim> {
    return this.store.claimRun(this.lease, input);
  }

  async failQueuedRun(input: {
    runId: RunId;
    expectedRevision: number;
    failure: Extract<RunFailure, { code: "configuration_unavailable" | "checkpoint_incompatible" }>;
  }): Promise<RunRecord> {
    return this.store.failQueuedRun(this.lease, input);
  }

  async commitPhaseEntered(input: {
    runId: RunId;
    execution: ExecutionToken;
    expectedRevision: number;
    phaseId: string;
    visit: number;
  }): Promise<RunRecord> {
    return this.store.commitPhaseEntered(this.lease, input);
  }

  async commitPhaseOutput(input: {
    runId: RunId;
    execution: ExecutionToken;
    expectedRevision: number;
    message: AssistantMessage;
  }): Promise<RunRecord> {
    return this.store.commitPhaseOutput(this.lease, input);
  }

  async commitInputRequired(input: {
    runId: RunId;
    execution: ExecutionToken;
    expectedRevision: number;
    phase: string;
    prompt?: AssistantMessage;
    checkpoint: ExecutionCheckpoint;
    interactions?: readonly RunInteraction[];
    interactionAnswers?: Readonly<Record<string, import("../runtime-events").JsonValue>>;
    pendingToolCallIds?: readonly ToolCallId[];
  }): Promise<RunRecord> {
    return this.store.commitInputRequired(this.lease, input);
  }

  async raiseInteraction(input: {
    runId: RunId;
    execution: ExecutionToken;
    expectedRevision: number;
    interaction: RunInteraction;
  }): Promise<InteractionRaise> {
    return this.store.raiseInteraction(this.lease, input);
  }

  async answerInteraction(input: {
    runId: RunId;
    interactionId: string;
    expectedRevision: number;
    input?: JsonValue;
    cancel?: boolean;
    metadata?: JsonObject;
    pinnedConfigToken?: ConfigToken;
    configuration?: import("../runtime-events").ContextConfiguration;
  }): Promise<RunRecord> {
    return this.store.answerInteraction(this.lease, input);
  }

  async reserveToolCall(input: {
    runId: RunId;
    execution: ExecutionToken;
    expectedRevision: number;
    requestMessageId: MessageId;
    name: string;
    args: JsonValue;
    toolCallId?: ToolCallId;
    providerToolCallId?: string;
    title?: string;
    kind?: ToolKind;
    locations?: ToolCallLocation[];
    content?: ToolCallContent[];
    _meta?: JsonObject;
    model?: import("@rowan-agent/models").ModelRef;
    usage?: import("@rowan-agent/models").LlmTokenUsage;
  }): Promise<ToolCommit> {
    return this.store.reserveToolCall(this.lease, input);
  }

  async reserveToolCalls(input: {
    runId: RunId;
    execution: ExecutionToken;
    expectedRevision: number;
    requestMessageId: MessageId;
    calls: readonly import("./contracts").ToolCallReservation[];
    contentBlocks?: readonly StreamBlock[];
    model?: import("@rowan-agent/models").ModelRef;
    usage?: import("@rowan-agent/models").LlmTokenUsage;
  }): Promise<ToolBatchCommit> {
    return this.store.reserveToolCalls(this.lease, input);
  }

  async startToolCall(input: {
    runId: RunId;
    execution: ExecutionToken;
    expectedRevision: number;
    toolCallId: ToolCallId;
    title?: string;
    kind?: ToolKind;
    locations?: ToolCallLocation[];
    content?: ToolCallContent[];
    _meta?: JsonObject;
  }): Promise<ToolCommit> {
    return this.store.startToolCall(this.lease, input);
  }

  async suspendToolCall(input: {
    runId: RunId;
    execution: ExecutionToken;
    expectedRevision: number;
    toolCallId: ToolCallId;
  }): Promise<ToolCommit> {
    return this.store.suspendToolCall(this.lease, input);
  }

  async commitToolResult(input: {
    runId: RunId;
    execution: ExecutionToken;
    expectedRevision: number;
    toolCallId: ToolCallId;
    result: ToolResult;
    state: "completed" | "failed" | "indeterminate";
    reason?: string;
    title?: string;
    kind?: ToolKind;
    content?: ToolCallContent[];
    locations?: ToolCallLocation[];
    rawOutput?: JsonValue;
    _meta?: JsonObject;
  }): Promise<ToolCommit> {
    return this.store.commitToolResult(this.lease, input);
  }

  async commitOutcome(input: {
    runId: RunId;
    execution: ExecutionToken;
    expectedRevision: number;
    outcome?: Outcome;
    failure?: RunFailure;
    output?: AssistantMessage;
  }): Promise<RunRecord> {
    return this.store.commitOutcome(this.lease, input);
  }

  async cancelRun(input: {
    runId: RunId;
    expectedRevision?: number;
    reason?: string;
    output?: AssistantMessage;
  }): Promise<RunRecord> {
    return this.store.cancelRun(this.lease, input);
  }

  async recordToolCall(input: {
    runId: RunId;
    execution?: ExecutionToken;
    update: ToolCall | ToolCallUpdate;
    external?: boolean;
    contentIndex?: number;
  }): Promise<DurableRunEvent> {
    return this.store.recordToolCall(this.lease, input);
  }

  async snapshotRun(runId: RunId): Promise<RunSnapshot> {
    return this.store.snapshotRun(this.lease, runId);
  }

  async runMessages(runId: RunId): Promise<readonly Message[]> {
    return this.store.runMessages(this.lease, runId);
  }

  async history(agentId: AgentId): Promise<readonly Message[]> {
    return this.store.history(this.lease, agentId);
  }

  async listAgents(): Promise<readonly AgentRecord[]> {
    return this.store.listAgents(this.lease);
  }

  async listRuns(input: { agentId?: AgentId; states?: readonly RunState[] } = {}): Promise<readonly RunRecord[]> {
    return this.store.listRuns(this.lease, input);
  }

  async listEvents(input: { after?: EventCursor } = {}): Promise<readonly DurableRunEvent[]> {
    return this.store.listEvents(this.lease, input);
  }

  async openConsumer(consumerId: string): Promise<ConsumerRegistration> {
    return this.store.openConsumer(this.lease, consumerId);
  }

  async advanceConsumerCheckpoint(input: { consumerId: string; cursor: EventCursor }): Promise<void> {
    this.store.advanceConsumerCheckpoint(this.lease, input);
  }

  async contextStatus(agentId: AgentId, contextWindow: number): Promise<ContextStatus> {
    return this.store.contextStatus(this.lease, agentId, contextWindow);
  }

  async contextMessages(agentId: AgentId, recentTokenBudget?: number): Promise<readonly Message[]> {
    return this.store.contextMessages(this.lease, agentId, recentTokenBudget);
  }

  async commitContextCompaction(record: ContextCompactionRecord): Promise<ContextCompactionRecord> {
    return this.store.commitContextCompaction(this.lease, record);
  }

  async compact(input?: { now?: string; retentionMs?: number }): Promise<RetentionResult> {
    return this.store.compact(this.lease, input);
  }

  async renewOwner(leaseMs: number): Promise<OwnerLease> {
    this.lease = await this.store.renewOwner(this.lease, leaseMs);
    return this.lease;
  }

  async sealAndReleaseOwner(): Promise<void> {
    await this.store.sealAndReleaseOwner(this.lease);
  }
}
