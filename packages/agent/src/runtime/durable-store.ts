import { createId, createTimestamp } from "../utils";
import type {
  AgentId,
  AgentRecord,
  ConfigToken,
  ContextCompactionRecord,
  DurableRunEvent,
  DurableStore,
  EventCursor,
  EventId,
  Message,
  MessageId,
  OwnedStore,
  RunId,
  RunRecord,
  RunState,
  ToolCallId,
  ToolCallSnapshot,
} from "./contracts";
import {
  configurationSnapshotDigest,
  hydrateConfigurationSnapshotValue,
  serializeConfigurationSnapshotValue,
  type ConfigurationSnapshot,
} from "./configuration-snapshot";
import {
  assertToolValue,
  buildDurableEvent,
  buildEventBase,
  clone,
  defaultToolCallContent,
  digestToolEffects,
  DurableStoreCore,
  estimateMessageTokens,
  hasUserInput,
  inferRunIdForReceipt,
  isControlMetadata,
  isControlRun,
  isOperationReceiptForRun,
  materializeHistorySeed,
  messageContentText,
  parseEventCursor,
  remapSeedContent,
  requestMessageContent,
  targetInput,
  userInputContent,
  userInputMetadata,
  userInputReplyText,
} from "./store-kernel";
import { isTerminalRunState } from "./state-machine";
import type {
  EventDraft,
  IdempotencyReceipt,
  Mutable,
  OwnerState,
  StoredAgent,
  StoredOwner,
  StoredRun,
  StoredToolCall,
  StoreRepository,
} from "./store-kernel";

export type {
  IdempotencyReceipt,
  Mutable,
  StoredAgent,
  StoredOwner,
  StoredRun,
  StoredToolCall,
};

export {
  defaultToolCallContent,
  hasUserInput,
  isControlMetadata,
  isControlRun,
  digestToolEffects,
  assertToolValue,
  userInputContent,
  userInputMetadata,
  targetInput,
  userInputReplyText,
  materializeHistorySeed,
  remapSeedContent,
  requestMessageContent,
  messageContentText,
  estimateMessageTokens,
};

export type InMemoryStoreState = Readonly<{
  incarnation: string;
  agents: readonly AgentRecord[];
  runs: readonly RunRecord[];
  messages: readonly Message[];
  toolCalls: readonly ToolCallSnapshot[];
  events: readonly DurableRunEvent[];
  idempotency: readonly (readonly [string, IdempotencyReceipt])[];
  operationReceipts: readonly (readonly [string, IdempotencyReceipt])[];
  historySeeds?: readonly (readonly [AgentId, readonly Message[]])[];
  consumerCheckpoints?: readonly (readonly [string, EventCursor])[];
  retentionFloor?: number;
  nextAgentSequence: readonly (readonly [AgentId, number])[];
  eventSequence: number;
  contextCompactions?: readonly (readonly [AgentId, ContextCompactionRecord])[];
  configSnapshots?: readonly (readonly [ConfigToken, Readonly<{ agentId: AgentId; digest: string; snapshot: ConfigurationSnapshot; createdAt: string }>])[];
}>;

type StoredSnapshot = Readonly<{
  token: ConfigToken;
  agentId: AgentId;
  digest: string;
  snapshot: ConfigurationSnapshot;
  createdAt: string;
}>;

class InMemoryRepository implements StoreRepository {
  readonly returnsFreshObjects = false;
  readonly storeIncarnation: string;
  readonly agents = new Map<AgentId, StoredAgent>();
  readonly runs = new Map<RunId, StoredRun>();
  readonly messages = new Map<MessageId, Message>();
  readonly toolCalls = new Map<ToolCallId, StoredToolCall>();
  readonly events: DurableRunEvent[] = [];
  readonly idempotency = new Map<string, IdempotencyReceipt>();
  readonly operationReceipts = new Map<string, IdempotencyReceipt>();
  readonly historySeeds = new Map<AgentId, readonly Message[]>();
  readonly consumerCheckpoints = new Map<string, EventCursor>();
  readonly nextAgentSequence = new Map<AgentId, number>();
  readonly contextCompactions = new Map<AgentId, ContextCompactionRecord>();
  readonly configSnapshots = new Map<ConfigToken, StoredSnapshot>();
  readonly configSnapshotIndex = new Map<string, ConfigToken>();
  ownerState: OwnerState = { epoch: 0 };
  eventSeq = 0;
  floor = 1;
  private writeDepth = 0;

  constructor(incarnation: string) {
    this.storeIncarnation = incarnation;
  }

  withWrite<T>(fn: () => T): T {
    if (this.writeDepth > 0) return fn();
    const snap = {
      agents: new Map(this.agents),
      runs: new Map(this.runs),
      messages: new Map(this.messages),
      toolCalls: new Map(this.toolCalls),
      eventsLen: this.events.length,
      idempotency: new Map(this.idempotency),
      operationReceipts: new Map(this.operationReceipts),
      historySeeds: new Map(this.historySeeds),
      consumerCheckpoints: new Map(this.consumerCheckpoints),
      nextAgentSequence: new Map(this.nextAgentSequence),
      contextCompactions: new Map(this.contextCompactions),
      configSnapshots: new Map(this.configSnapshots),
      configSnapshotIndex: new Map(this.configSnapshotIndex),
      ownerState: { ...this.ownerState },
      eventSeq: this.eventSeq,
      floor: this.floor,
    };
    this.writeDepth += 1;
    try {
      return fn();
    } catch (error) {
      replaceMap(this.agents, snap.agents);
      replaceMap(this.runs, snap.runs);
      replaceMap(this.messages, snap.messages);
      replaceMap(this.toolCalls, snap.toolCalls);
      this.events.length = snap.eventsLen;
      replaceMap(this.idempotency, snap.idempotency);
      replaceMap(this.operationReceipts, snap.operationReceipts);
      replaceMap(this.historySeeds, snap.historySeeds);
      replaceMap(this.consumerCheckpoints, snap.consumerCheckpoints);
      replaceMap(this.nextAgentSequence, snap.nextAgentSequence);
      replaceMap(this.contextCompactions, snap.contextCompactions);
      replaceMap(this.configSnapshots, snap.configSnapshots);
      replaceMap(this.configSnapshotIndex, snap.configSnapshotIndex);
      this.ownerState = snap.ownerState;
      this.eventSeq = snap.eventSeq;
      this.floor = snap.floor;
      throw error;
    } finally {
      this.writeDepth -= 1;
    }
  }

  withRead<T>(fn: () => T): T {
    return fn();
  }

  incarnation(): string {
    return this.storeIncarnation;
  }

  retentionFloor(): number {
    return this.floor;
  }

  setRetentionFloor(floor: number): void {
    this.floor = floor;
  }

  getOwnerState(): OwnerState {
    return { ...this.ownerState };
  }

  setOwnerState(state: OwnerState): void {
    this.ownerState = { ...state };
  }

  getAgent(agentId: AgentId): StoredAgent | undefined {
    return this.agents.get(agentId);
  }

  getAgentSequence(agentId: AgentId): number {
    return this.nextAgentSequence.get(agentId) ?? 0;
  }

  listAgents(): StoredAgent[] {
    return [...this.agents.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  upsertAgent(agent: StoredAgent, nextSequence: number): void {
    this.agents.set(agent.id, clone(agent));
    this.nextAgentSequence.set(agent.id, nextSequence);
  }

  deleteAgent(agentId: AgentId): void {
    this.agents.delete(agentId);
    this.nextAgentSequence.delete(agentId);
  }

  getRun(runId: RunId): StoredRun | undefined {
    return this.runs.get(runId);
  }

  listRuns(filter?: { agentId?: AgentId; states?: readonly RunState[] }): StoredRun[] {
    return [...this.runs.values()]
      .filter((run) => filter?.agentId === undefined || run.agentId === filter.agentId)
      .filter((run) => !filter?.states || filter.states.includes(run.state))
      .sort((a, b) => a.agentSequence - b.agentSequence || a.id.localeCompare(b.id));
  }

  findWaitingRun(agentId: AgentId): StoredRun | undefined {
    return [...this.runs.values()].find((run) => run.agentId === agentId && run.state === "input_required");
  }

  upsertRun(run: StoredRun): void {
    this.runs.set(run.id, clone(run));
  }

  deleteRuns(runIds: readonly RunId[]): void {
    for (const runId of runIds) this.runs.delete(runId);
  }

  deleteRunsForAgent(agentId: AgentId): void {
    for (const [id, run] of this.runs) {
      if (run.agentId === agentId) this.runs.delete(id);
    }
  }

  listMessagesForRun(runId: RunId): Message[] {
    return [...this.messages.values()]
      .filter((m) => m.runId === runId)
      .sort((a, b) => a.sequenceWithinRun - b.sequenceWithinRun);
  }

  listMessagesForAgent(agentId: AgentId): Message[] {
    return [...this.messages.values()]
      .filter((m) => m.agentId === agentId)
      .sort((a, b) => a.sequenceWithinRun - b.sequenceWithinRun);
  }

  hasMessage(messageId: MessageId): boolean {
    return this.messages.has(messageId);
  }

  getMessage(messageId: MessageId): Message | undefined {
    return this.messages.get(messageId);
  }

  nextMessageSequence(runId: RunId): number {
    let max = -1;
    for (const m of this.messages.values()) {
      if (m.runId === runId && m.sequenceWithinRun > max) max = m.sequenceWithinRun;
    }
    return max + 1;
  }

  upsertMessage(message: Message): void {
    this.messages.set(message.id, clone(message));
  }

  deleteMessages(messageIds: readonly MessageId[]): void {
    for (const id of messageIds) this.messages.delete(id);
  }

  deleteMessagesForAgent(agentId: AgentId): void {
    for (const [id, m] of this.messages) {
      if (m.agentId === agentId) this.messages.delete(id);
    }
  }

  getToolCall(toolCallId: ToolCallId): StoredToolCall | undefined {
    return this.toolCalls.get(toolCallId);
  }

  listToolCallsForRun(runId: RunId): StoredToolCall[] {
    return [...this.toolCalls.values()].filter((tc) => tc.runId === runId);
  }

  listToolCallsForAgent(agentId: AgentId): StoredToolCall[] {
    return [...this.toolCalls.values()].filter((tc) => tc.agentId === agentId);
  }

  upsertToolCall(toolCall: StoredToolCall): void {
    this.toolCalls.set(toolCall.id, clone(toolCall));
  }

  deleteToolCallsForRuns(runIds: readonly RunId[]): void {
    const set = new Set(runIds);
    for (const [id, tc] of this.toolCalls) {
      if (set.has(tc.runId)) this.toolCalls.delete(id);
    }
  }

  deleteToolCallsForAgent(agentId: AgentId): void {
    for (const [id, tc] of this.toolCalls) {
      if (tc.agentId === agentId) this.toolCalls.delete(id);
    }
  }

  eventSequence(): number {
    return this.eventSeq;
  }

  appendEvent(
    run: Pick<RunRecord, "agentId" | "id" | "metadata">,
    runRevision: number,
    draft: EventDraft,
  ): DurableRunEvent {
    this.eventSeq += 1;
    const base = buildEventBase({
      id: createId("evt") as EventId,
      cursor: `${this.storeIncarnation}:${this.eventSeq}` as EventCursor,
      createdAt: createTimestamp(),
      run,
      runRevision,
    });
    const event = buildDurableEvent(base, draft);
    this.events.push(event);
    return event;
  }

  listEvents(afterSequence?: number, limit?: number): DurableRunEvent[] {
    const filtered = afterSequence === undefined
      ? [...this.events]
      : this.events.filter((e) => parseEventCursor(e.cursor, this.storeIncarnation) > afterSequence);
    return limit === undefined ? filtered : filtered.slice(0, limit);
  }

  private collectBlockedRunIds(): Set<RunId> {
    const blocked = new Set<RunId>();
    for (const r of this.runs.values()) {
      if (r.state === "running" || (r.state === "input_required" && r.execution)) blocked.add(r.id);
    }
    for (const tc of this.toolCalls.values()) {
      if (tc.status === "pending" || tc.status === "in_progress" || tc.state === "pending" || tc.state === "in_progress") {
        blocked.add(tc.runId);
      }
    }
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
    let deleteThrough = input.currentFloor - 1;
    let inspected = 0;
    let stopped = false;
    for (const event of this.events) {
      const seq = parseEventCursor(event.cursor, this.storeIncarnation);
      if (seq < input.currentFloor) continue;
      if (inspected >= input.batchSize) break;
      inspected += 1;
      if (seq > input.consumerFloor || Date.parse(event.createdAt) > input.cutoffMs || blockedRunIds.has(event.runId)) {
        stopped = true;
        break;
      }
      const r = this.runs.get(event.runId);
      if (!r || !isTerminalRunState(r.state) || Date.parse(r.updatedAt) > input.cutoffMs) {
        stopped = true;
        break;
      }
      if (!input.pruneConsumedEvents && r.invalidatedBy === undefined) {
        stopped = true;
        break;
      }
      deleteThrough = seq;
    }
    let deletedEventCount = 0;
    let nextFloor = input.currentFloor;
    if (deleteThrough >= input.currentFloor) {
      nextFloor = deleteThrough + 1;
      deletedEventCount = this.deleteEventsThrough(deleteThrough);
      this.setRetentionFloor(nextFloor);
      const expired = [...this.consumerCheckpoints.entries()]
        .filter(([, c]) => parseEventCursor(c, this.storeIncarnation) < nextFloor - 1)
        .map(([id]) => id);
      if (expired.length > 0) this.deleteConsumerCheckpoints(expired);
    }
    return { deletedEventCount, nextFloor, hasMore: !stopped && inspected === input.batchSize && deletedEventCount > 0 };
  }

  compactRunsBatch(input: {
    cutoffMs: number;
    consumerFloor: number;
    batchSize: number;
  }): { deletedRunIds: RunId[]; deletedToolCallIds: ToolCallId[]; hasMore: boolean } {
    const blockedRunIds = this.collectBlockedRunIds();
    const activeMessageRunIds = new Set<RunId>();
    for (const m of this.messages.values()) activeMessageRunIds.add(m.runId);
    const deletedRunIds: RunId[] = [];
    for (const r of this.runs.values()) {
      if (deletedRunIds.length >= input.batchSize) break;
      if (
        r.invalidatedBy !== undefined
        && isTerminalRunState(r.state)
        && Date.parse(r.updatedAt) <= input.cutoffMs
        && !activeMessageRunIds.has(r.id)
        && !blockedRunIds.has(r.id)
        && this.events.every((e) => e.runId !== r.id || (parseEventCursor(e.cursor, this.storeIncarnation) <= input.consumerFloor && Date.parse(e.createdAt) <= input.cutoffMs))
      ) {
        deletedRunIds.push(r.id);
      }
    }
    const deletedRunSet = new Set(deletedRunIds);
    const deletedToolCallIds: ToolCallId[] = [];
    for (const tc of this.toolCalls.values()) {
      if (deletedRunSet.has(tc.runId)) deletedToolCallIds.push(tc.id);
    }
    if (deletedRunIds.length > 0) {
      this.deleteToolCallsForRuns(deletedRunIds);
      this.deleteRuns(deletedRunIds);
      for (const [key, receipt] of this.operationReceipts.entries()) {
        const inferred = inferRunIdForReceipt(key, receipt.payload, (id) => deletedRunSet.has(id));
        if (inferred && deletedRunSet.has(inferred)) this.operationReceipts.delete(key);
      }
    }
    return { deletedRunIds, deletedToolCallIds, hasMore: deletedRunIds.length === input.batchSize };
  }

  compactOrphansBatch(input: {
    cutoffIso: string;
    pruneOrphanSnapshots: boolean;
    batchSize: number;
  }): { deletedSnapshotCount: number; deletedBlobCount: number; hasMore: boolean } {
    if (!input.pruneOrphanSnapshots) {
      return { deletedSnapshotCount: 0, deletedBlobCount: 0, hasMore: false };
    }
    const referenced = new Set<string>();
    for (const run of this.runs.values()) {
      if ((run.state === "queued" || run.state === "running" || run.state === "input_required") && run.pinnedConfigToken) {
        referenced.add(run.pinnedConfigToken);
      }
    }
    for (const msg of this.messages.values()) {
      if (msg.configuration?.token) referenced.add(msg.configuration.token);
    }
    for (const seed of this.historySeeds.values()) {
      for (const msg of seed) {
        if (msg.configuration?.token) referenced.add(msg.configuration.token);
      }
    }
    for (const compaction of this.contextCompactions.values()) {
      if (compaction.configuration?.token) referenced.add(compaction.configuration.token);
    }
    let deletedSnapshotCount = 0;
    for (const [token, entry] of [...this.configSnapshots.entries()]) {
      if (deletedSnapshotCount >= input.batchSize) {
        return { deletedSnapshotCount, deletedBlobCount: 0, hasMore: true };
      }
      if (entry.createdAt <= input.cutoffIso && !referenced.has(token)) {
        this.configSnapshots.delete(token);
        this.configSnapshotIndex.delete(`${entry.agentId}\u0000${entry.digest}`);
        deletedSnapshotCount += 1;
      }
    }
    return { deletedSnapshotCount, deletedBlobCount: 0, hasMore: false };
  }

  lastEventCursorForRun(runId: RunId): EventCursor | undefined {
    for (let i = this.events.length - 1; i >= 0; i -= 1) {
      if (this.events[i]!.runId === runId) return this.events[i]!.cursor;
    }
    return undefined;
  }

  deleteEventsThrough(sequence: number): number {
    const before = this.events.length;
    const retained = this.events.filter((e) => parseEventCursor(e.cursor, this.storeIncarnation) > sequence);
    this.events.splice(0, this.events.length, ...retained);
    return before - retained.length;
  }

  deleteEventsForAgent(agentId: AgentId): void {
    const retained = this.events.filter((e) => e.agentId !== agentId);
    this.events.splice(0, this.events.length, ...retained);
  }

  listConsumerCheckpoints(): [string, EventCursor][] {
    return [...this.consumerCheckpoints.entries()];
  }

  getConsumerCheckpoint(consumerId: string): EventCursor | undefined {
    return this.consumerCheckpoints.get(consumerId);
  }

  upsertConsumerCheckpoint(consumerId: string, cursor: EventCursor): void {
    this.consumerCheckpoints.set(consumerId, cursor);
  }

  deleteConsumerCheckpoints(consumerIds: readonly string[]): void {
    for (const id of consumerIds) this.consumerCheckpoints.delete(id);
  }

  getIdempotency(key: string): IdempotencyReceipt | undefined {
    return this.idempotency.get(key);
  }

  putIdempotency(key: string, receipt: IdempotencyReceipt): void {
    this.idempotency.set(key, clone(receipt));
  }

  deleteIdempotencyForAgent(agentId: AgentId, runIds: ReadonlySet<RunId>): void {
    const matchers = [...runIds].map(String);
    for (const key of this.idempotency.keys()) {
      if (key.includes(agentId) || matchers.some((id) => key.includes(id))) {
        this.idempotency.delete(key);
      }
    }
  }

  getOperationReceipt(key: string): IdempotencyReceipt | undefined {
    return this.operationReceipts.get(key);
  }

  putOperationReceipt(key: string, receipt: IdempotencyReceipt): void {
    this.operationReceipts.set(key, clone(receipt));
  }

  deleteOperationReceipt(key: string): void {
    this.operationReceipts.delete(key);
  }

  listOperationReceipts(): [string, IdempotencyReceipt][] {
    return [...this.operationReceipts.entries()];
  }

  getHistorySeed(agentId: AgentId): readonly Message[] {
    return this.historySeeds.get(agentId) ?? [];
  }

  putHistorySeed(agentId: AgentId, messages: readonly Message[]): void {
    this.historySeeds.set(agentId, clone(messages));
  }

  deleteHistorySeed(agentId: AgentId): void {
    this.historySeeds.delete(agentId);
  }

  getContextCompaction(agentId: AgentId): ContextCompactionRecord | undefined {
    return this.contextCompactions.get(agentId);
  }

  upsertContextCompaction(record: ContextCompactionRecord): void {
    this.contextCompactions.set(record.agentId, clone(record));
  }

  deleteContextCompaction(agentId: AgentId): void {
    this.contextCompactions.delete(agentId);
  }

  putSnapshot(agentId: AgentId, snapshot: ConfigurationSnapshot): ConfigToken {
    const hydrated = hydrateConfigurationSnapshotValue(serializeConfigurationSnapshotValue(snapshot));
    const digest = configurationSnapshotDigest(hydrated);
    const indexKey = `${agentId}\u0000${digest}`;
    const existing = this.configSnapshotIndex.get(indexKey);
    if (existing) return existing;
    const token = createId("cfg") as ConfigToken;
    this.configSnapshots.set(token, {
      token,
      agentId,
      digest,
      snapshot: hydrated,
      createdAt: createTimestamp(),
    });
    this.configSnapshotIndex.set(indexKey, token);
    return token;
  }

  getSnapshot(agentId: AgentId, token: ConfigToken): ConfigurationSnapshot | undefined {
    const entry = this.configSnapshots.get(token);
    if (!entry || entry.agentId !== agentId) return undefined;
    if (configurationSnapshotDigest(entry.snapshot) !== entry.digest) {
      throw new TypeError(`Stored configuration snapshot "${token}" failed digest verification.`);
    }
    return clone(entry.snapshot);
  }

  deleteSnapshotsForAgent(agentId: AgentId): void {
    for (const [token, entry] of [...this.configSnapshots.entries()]) {
      if (entry.agentId === agentId) {
        this.configSnapshots.delete(token);
        this.configSnapshotIndex.delete(`${agentId}\u0000${entry.digest}`);
      }
    }
  }
}

function replaceMap<K, V>(target: Map<K, V>, source: Map<K, V>): void {
  target.clear();
  for (const [k, v] of source) target.set(k, v);
}

export class InMemoryStore extends DurableStoreCore implements DurableStore {
  private readonly memRepo: InMemoryRepository;

  constructor(options: { incarnation?: string } = {}) {
    const repo = new InMemoryRepository(options.incarnation ?? createId("store"));
    super(repo);
    this.memRepo = repo;
  }

  static fromState(state: InMemoryStoreState): InMemoryStore {
    const store = new InMemoryStore({ incarnation: state.incarnation });
    const repo = store.memRepo;
    for (const agent of state.agents) repo.agents.set(agent.id, clone(agent));
    for (const [agentId, seq] of state.nextAgentSequence) repo.nextAgentSequence.set(agentId, seq);
    for (const message of state.messages) repo.messages.set(message.id, clone(message));
    for (const tc of state.toolCalls ?? []) {
      const id = (tc.id ?? (tc as any).toolCallId) as ToolCallId;
      repo.toolCalls.set(id, clone(tc) as StoredToolCall);
    }
    repo.events.push(...clone(state.events));
    repo.eventSeq = state.eventSequence;
    repo.floor = Math.max(1, state.retentionFloor ?? 1);
    for (const [key, receipt] of state.idempotency) repo.idempotency.set(key, clone(receipt));
    for (const [key, receipt] of state.operationReceipts) repo.operationReceipts.set(key, clone(receipt));
    for (const [agentId, seed] of state.historySeeds ?? []) repo.historySeeds.set(agentId, clone(seed));
    for (const [consumerId, cursor] of state.consumerCheckpoints ?? []) repo.consumerCheckpoints.set(consumerId, cursor);
    for (const [agentId, record] of state.contextCompactions ?? []) repo.contextCompactions.set(agentId, clone(record));
    for (const [token, entry] of state.configSnapshots ?? []) {
      repo.configSnapshots.set(token, { token, ...clone(entry) });
      repo.configSnapshotIndex.set(`${entry.agentId}\u0000${entry.digest}`, token);
    }
    for (const run of state.runs) {
      const clonedRun = clone(run) as any;
      if (clonedRun.openInputRequest) {
        delete clonedRun.openInputRequest;
        delete clonedRun.checkpoint;
        delete clonedRun.execution;
        delete clonedRun.openInteractions;
        delete clonedRun.interactionAnswers;
        clonedRun.state = "cancelled";
        clonedRun.cancellationReason = "Input Request retired in v0.13";
        clonedRun.revision += 1;
        clonedRun.updatedAt = createTimestamp();
        repo.upsertRun(clonedRun);
        repo.appendEvent(clonedRun, clonedRun.revision, {
          kind: "run_state_changed",
          runId: clonedRun.id,
          runRevision: clonedRun.revision,
          from: "input_required",
          to: "cancelled",
          reason: clonedRun.cancellationReason,
        });
        for (const [key, receipt] of repo.listOperationReceipts()) {
          if (isOperationReceiptForRun(key, clonedRun.id, receipt.result)) {
            repo.deleteOperationReceipt(key);
          }
        }
      } else {
        repo.runs.set(clonedRun.id, clonedRun);
      }
    }
    repo.ownerState = {
      epoch: Math.max(0, ...state.runs.map((run) => run.execution?.ownerEpoch ?? 0)),
    };
    return store;
  }

  exportState(): InMemoryStoreState {
    const repo = this.memRepo;
    return clone({
      incarnation: repo.storeIncarnation,
      agents: [...repo.agents.values()],
      runs: [...repo.runs.values()],
      messages: [...repo.messages.values()],
      toolCalls: [...repo.toolCalls.values()] as unknown as ToolCallSnapshot[],
      events: repo.events,
      idempotency: [...repo.idempotency.entries()],
      operationReceipts: [...repo.operationReceipts.entries()],
      historySeeds: [...repo.historySeeds.entries()],
      consumerCheckpoints: [...repo.consumerCheckpoints.entries()],
      retentionFloor: repo.floor,
      nextAgentSequence: [...repo.nextAgentSequence.entries()],
      eventSequence: repo.eventSeq,
      contextCompactions: [...repo.contextCompactions.entries()],
      configSnapshots: [...repo.configSnapshots.entries()].map(([token, entry]) => [
        token,
        { agentId: entry.agentId, digest: entry.digest, snapshot: entry.snapshot, createdAt: entry.createdAt },
      ]),
    });
  }
}
