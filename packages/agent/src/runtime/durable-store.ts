import type {
  LlmTokenUsage,
  ModelRef,
  ScopeRef,
  ToolCall,
  ToolCallContent,
  ToolCallLocation,
  ToolCallUpdate,
  ToolKind,
} from "@rowan-agent/models";
import { createId, createTimestamp } from "../utils";
import type {
  AgentId,
  AgentRecord,
  AgentDeletionRequest,
  AssistantMessage,
  ConsumerRegistration,
  ContextCandidate,
  ContextCompactionRecord,
  ContextStatus,
  ConfigToken,
  DurableEventBase,
  DurableRunEvent,
  EntryPhaseSpec,
  ExecutionCheckpoint,
  ExecutionId,
  ExecutionToken,
  EventCursor,
  Message,
  MessageRevisionResult,
  RetentionResult,
  MessageId,
  Outcome,
  OwnerLease,
  RunClaim,
  RunFailure,
  RunId,
  RunRecord,
  RunSnapshot,
  RunState,
  ToolCommit,
  ToolBatchCommit,
  ToolCallReservation,
  UserInput,
} from "./contracts";
import type { DurableStore, OwnedStore } from "./contracts";
import type { JsonValue } from "../runtime-events";
import {
  isAssistantMessage,
} from "./contracts";
import {
  activateAgentRecord,
  answerInteractionTransition,
  applyClaimRun,
  assertIdempotencyMatch,
  assertOperationReceiptMatch,
  assertAgentDeletionConfirmation,
  assertAgentDeletionRuns,
  assertContextCompactionRecord,
  assertContextWindow,
  assertExecutionToken,
  assertLeaseDuration,
  assertOwner as kernelAssertOwner,
  assertOwnerId,
  assertRecentTokenBudget,
  assertRunCanClaim,
  assertRunRevision,
  assertToolCallReservations,
  assertToolResultForCommit,
  assertToolValue,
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
  defaultToolCallContent,
  digestToolEffects,
  estimateMessageTokens,
  failQueuedRunTransition,
  createIdempotencyReceipt,
  compactTerminalOperationReceipts,
  inferRunIdForReceipt as kernelInferRunIdForReceipt,
  dropClaimReceipt as kernelDropClaimReceipt,
  dropRunOperationReceipts as kernelDropRunOperationReceipts,
  dropSettledClaimReceipts as kernelDropSettledClaimReceipts,
  hasUserInput,
  interruptOwnerRunTransition,
  isControlMetadata,
  isControlRun,
  isLeaseActive,
  materializeHistorySeed,
  messageContentText,
  nextReadySequenceForRuns,
  normalizeCreateRunInput,
  parseEventCursor,
  raiseInteractionTransition,
  remapSeedContent,
  replyToWaitingRun,
  recordToolCallTransition,
  reserveToolCallsTransition,
  requestMessageContent,
  reviseMessageTransition,
  selectContextMessages,
  startToolCallTransition,
  suspendToolCallTransition,
  targetInput,
  updateAgentConfigTokenRecord,
  userInputContent,
  userInputMetadata,
  userInputReplyText,
} from "./store-kernel";
import type {
  IdempotencyReceipt,
  Mutable,
  StoredAgent,
  StoredOwner,
  StoredRun,
  StoredToolCall,
  TransitionResult,
} from "./store-kernel";
import { RuntimeError } from "./errors";
import { createIdempotencyScope, encodeIdempotencyScope, canonicalStartRunRequest } from "./idempotency";
import { canonicalJson } from "./json";
import { normalizeUserInput } from "./contracts";
import type {
  EventId,
  JsonObject,
  StreamBlock,
  ToolCallId,
  ToolCallSnapshot,
  ToolResult,
  UserContent,
} from "../runtime-events";
import type { HistorySeed } from "./contracts";
import type { RunInteraction } from "../harness/phases/interactions";

export type {
  IdempotencyReceipt,
  Mutable,
  StoredAgent,
  StoredOwner,
  StoredRun,
  StoredToolCall,
} from "./store-kernel";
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

export type StoreMutationRecorder = {
  onAgentUpsert(agent: StoredAgent): void;
  onAgentDelete(agentId: AgentId): void;
  onRunUpsert(run: StoredRun): void;
  onRunDelete(runId: RunId): void;
  onMessageInsert(message: Message): void;
  onMessageDelete(messageId: MessageId): void;
  onToolCallUpsert(toolCall: StoredToolCall): void;
  onToolCallDelete(toolCallId: ToolCallId): void;
  onEventAppend(event: DurableRunEvent): void;
  onEventsTruncate(deletedEventIds: string[]): void;
  onIdempotencyUpsert(scope: string, receipt: IdempotencyReceipt): void;
  onIdempotencyDelete(scope: string): void;
  onOperationReceiptUpsert(key: string, receipt: IdempotencyReceipt): void;
  onOperationReceiptDelete(key: string): void;
  onConsumerCheckpointUpsert(consumerId: string, cursor: EventCursor): void;
  onConsumerCheckpointDelete(consumerId: string): void;
  onContextCompactionUpsert(agentId: AgentId, record: ContextCompactionRecord): void;
  onRetentionFloorChange(floor: number): void;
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
}>;

export class InMemoryStore implements DurableStore {
  private readonly incarnation: string;
  private readonly agents = new Map<AgentId, StoredAgent>();
  private readonly runs = new Map<RunId, StoredRun>();
  private readonly messages = new Map<MessageId, Message>();
  private readonly toolCalls = new Map<ToolCallId, StoredToolCall>();
  private readonly events: DurableRunEvent[] = [];
  private readonly idempotency = new Map<string, IdempotencyReceipt>();
  private readonly operationReceipts = new Map<string, IdempotencyReceipt>();
  private readonly historySeeds = new Map<AgentId, readonly Message[]>();
  private readonly consumerCheckpoints = new Map<string, EventCursor>();
  private readonly nextAgentSequence = new Map<AgentId, number>();
  private owner?: StoredOwner;
  private ownerEpoch = 0;
  private eventSequence = 0;
  private retentionFloor = 1;
  private readonly contextCompactions = new Map<AgentId, ContextCompactionRecord>();
  private recorder?: StoreMutationRecorder;
  private readonly runReceiptKeys = new Map<RunId, Set<string>>();

  constructor(options: { incarnation?: string } = {}) {
    this.incarnation = options.incarnation ?? createId("store");
  }

  setChangeRecorder(recorder?: StoreMutationRecorder): void {
    this.recorder = recorder;
  }

  private touchAgent(agent: StoredAgent): void {
    this.recorder?.onAgentUpsert(agent);
  }

  private touchRun(run: StoredRun): void {
    this.recorder?.onRunUpsert(run);
  }

  private storeMessage(message: Message): void {
    this.messages.set(message.id, message);
    this.recorder?.onMessageInsert(message);
  }

  private storeToolCall(toolCall: StoredToolCall): void {
    this.toolCalls.set(toolCall.id, toolCall);
    this.recorder?.onToolCallUpsert(toolCall);
  }

  private applyTransition(result: TransitionResult): void {
    const runs = [...(result.runs ?? []), ...(result.run ? [result.run] : [])];
    for (const run of runs) {
      this.runs.set(run.id, run);
      this.touchRun(run);
    }

    for (const messageId of result.deletedMessageIds ?? []) {
      this.messages.delete(messageId);
      this.recorder?.onMessageDelete(messageId);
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
    for (const message of messages.values()) this.storeMessage(message);
    for (const toolCall of toolCalls.values()) this.storeToolCall(toolCall);
    for (const event of result.events) {
      const run = this.runs.get(event.runId) ?? runs.find((candidate) => candidate.id === event.runId);
      if (!run) throw new RuntimeError("run_not_found", { runId: event.runId });
      this.appendEvent(buildDurableEvent(this.baseEvent(run, event.runRevision), event));
    }
  }

  private appendEvent(event: DurableRunEvent): void {
    this.events.push(event);
    this.recorder?.onEventAppend(event);
  }

  inferRunIdForReceipt(key: string, payload: string): RunId | undefined {
    return kernelInferRunIdForReceipt(key, payload, (runId) => this.runs.has(runId));
  }

  dropRunOperationReceipts(runId: RunId): void {
    kernelDropRunOperationReceipts(
      runId,
      this.operationReceipts,
      this.runReceiptKeys,
      (key) => this.recorder?.onOperationReceiptDelete(key),
    );
  }

  compactTerminalReceipts(): number {
    return compactTerminalOperationReceipts(
      this.operationReceipts,
      this.runs,
      this.runReceiptKeys,
      (runId) => this.runs.has(runId),
      (key) => this.recorder?.onOperationReceiptDelete(key),
    );
  }

  static fromState(state: InMemoryStoreState): InMemoryStore {
    const store = new InMemoryStore({ incarnation: state.incarnation });
    for (const agent of state.agents) store.agents.set(agent.id, clone(agent));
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
        store.applyTransition({
          run: clonedRun,
          events: [{
            kind: "run_state_changed",
            runId: clonedRun.id,
            runRevision: clonedRun.revision,
            from: "input_required",
            to: "cancelled",
            reason: clonedRun.cancellationReason,
          }],
        });
        store.dropRunOperationReceipts(clonedRun.id);
      } else {
        store.runs.set(clonedRun.id, clonedRun);
      }
    }
    for (const message of state.messages) store.messages.set(message.id, clone(message));
    for (const toolCall of state.toolCalls ?? []) store.toolCalls.set((toolCall.id ?? (toolCall as any).toolCallId) as ToolCallId, clone(toolCall) as StoredToolCall);
    store.events.push(...clone(state.events));
    for (const [key, receipt] of state.idempotency) store.idempotency.set(key, clone(receipt));
    for (const [key, receipt] of state.operationReceipts) {
      store.operationReceipts.set(key, clone(receipt));
      const runId = store.inferRunIdForReceipt(key, receipt.payload);
      if (runId) {
        let keys = store.runReceiptKeys.get(runId);
        if (!keys) {
          keys = new Set();
          store.runReceiptKeys.set(runId, keys);
        }
        keys.add(key);
      }
    }
    for (const [agentId, messages] of state.historySeeds ?? []) store.historySeeds.set(agentId, clone(messages));
    for (const [consumerId, cursor] of state.consumerCheckpoints ?? []) store.consumerCheckpoints.set(consumerId, cursor);
    for (const [agentId, sequence] of state.nextAgentSequence) store.nextAgentSequence.set(agentId, sequence);
    store.eventSequence = state.eventSequence;
    store.retentionFloor = Math.max(1, state.retentionFloor ?? 1);
    for (const [agentId, record] of state.contextCompactions ?? []) store.contextCompactions.set(agentId, clone(record));
    store.ownerEpoch = Math.max(
      0,
      ...state.runs.map((run) => run.execution?.ownerEpoch ?? 0),
    );
    return store;
  }

  exportState(): InMemoryStoreState {
    return clone({
      incarnation: this.incarnation,
      agents: [...this.agents.values()],
      runs: [...this.runs.values()],
      messages: [...this.messages.values()],
      toolCalls: [...this.toolCalls.values()] as unknown as ToolCallSnapshot[],
      events: this.events,
      idempotency: [...this.idempotency.entries()],
      operationReceipts: [...this.operationReceipts.entries()],
      historySeeds: [...this.historySeeds.entries()],
      consumerCheckpoints: [...this.consumerCheckpoints.entries()],
      retentionFloor: this.retentionFloor,
      nextAgentSequence: [...this.nextAgentSequence.entries()],
      eventSequence: this.eventSequence,
      contextCompactions: [...this.contextCompactions.entries()],
    });
  }

  exportMetadata(): Record<string, unknown> {
    return {
      incarnation: this.incarnation,
      eventSequence: this.eventSequence,
      nextAgentSequence: [...this.nextAgentSequence.entries()],
      historySeeds: [...this.historySeeds.entries()],
      contextCompactions: [...this.contextCompactions.entries()],
    };
  }

  attachOwner(lease: OwnerLease): void {
    this.owner = clone(lease);
    this.ownerEpoch = Math.max(this.ownerEpoch, lease.epoch);
  }

  interruptOwner(ownerEpoch: number, message = "The previous Runtime owner expired or closed."): void {
    this.ownerEpoch = Math.max(this.ownerEpoch, ownerEpoch);
    for (const run of [...this.runs.values()]) {
      if (!run.execution || run.execution.ownerEpoch > ownerEpoch) continue;
      const result = interruptOwnerRunTransition({
        run,
        messages: this.messagesForRun(run.id),
        toolCalls: [...this.toolCalls.values()],
        ownerEpoch,
        message,
      });
      this.applyTransition(result);
      this.dropClaimReceipt(run.execution);
      this.dropRunOperationReceipts(run.id);
    }
  }

  async openOwner(input: { ownerId: string; leaseMs: number }): Promise<OwnedStore> {
    assertOwnerId(input.ownerId);
    assertLeaseDuration(input.leaseMs);
    const activeOwner = this.owner;
    if (activeOwner && isLeaseActive(activeOwner)) {
      if (activeOwner.ownerId !== input.ownerId) {
        throw new RuntimeError("runtime_already_owned", {
          expiresAt: activeOwner.expiresAt,
          retryAfterMs: Math.max(1, Date.parse(activeOwner.expiresAt) - Date.now()),
        });
      }
      this.owner = computeNextOwnerLease({
        incarnation: this.incarnation,
        ownerId: input.ownerId,
        epoch: this.ownerEpoch,
        leaseMs: input.leaseMs,
      });
      return new MemoryOwnedStore(this, clone(this.owner));
    }

    if (this.owner) this.interruptOwner(this.owner.epoch);
    this.dropSettledClaimReceipts();
    this.compactTerminalReceipts();
    this.ownerEpoch += 1;
    this.owner = computeNextOwnerLease({
      incarnation: this.incarnation,
      ownerId: input.ownerId,
      epoch: this.ownerEpoch,
      leaseMs: input.leaseMs,
    });
    return new MemoryOwnedStore(this, clone(this.owner));
  }

  assertOwner(lease: OwnerLease, requireLive = true): void {
    kernelAssertOwner(lease, this.owner, { requireLive });
  }

  renewOwner(lease: OwnerLease, leaseMs: number): OwnerLease {
    // Renewal and owner acquisition are serialized by the Store. A late
    // heartbeat may revive the same identity while its epoch is unchanged;
    // once another owner advances the epoch, the identity check still fences
    // this caller.
    this.assertOwner(lease, false);
    assertLeaseDuration(leaseMs);
    this.owner = computeNextOwnerLease({
      incarnation: this.incarnation,
      ownerId: this.owner!.ownerId,
      epoch: this.ownerEpoch,
      leaseMs,
    });
    return clone(this.owner);
  }

  releaseOwner(lease: OwnerLease): void {
    this.assertOwner(lease);
    this.owner = undefined;
  }

  reserveAgent(lease: OwnerLease, input: { idempotencyKey: string; metadata?: JsonObject; parentAgentId?: AgentId; configIdentity?: string; historySeed?: HistorySeed }): AgentRecord {
    this.assertOwner(lease);
    const scope = createIdempotencyScope("create_agent", input.idempotencyKey);
    const payload = canonicalJson({
      ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
      ...(input.parentAgentId === undefined ? {} : { parentAgentId: input.parentAgentId }),
      ...(input.configIdentity === undefined ? {} : { configIdentity: input.configIdentity }),
      ...(input.historySeed === undefined ? {} : { historySeed: input.historySeed }),
    } as never);
    const replay = this.replay(scope, payload);
    if (replay) return clone(replay as AgentRecord);

    if (input.parentAgentId !== undefined) this.requireAgent(input.parentAgentId);
    const agent = createAgentRecord({
      metadata: input.metadata,
      parentAgentId: input.parentAgentId,
    });
    this.agents.set(agent.id, agent);
    this.touchAgent(agent);
    if (input.historySeed && input.historySeed.length > 0) this.historySeeds.set(agent.id, materializeHistorySeed(agent.id, input.historySeed));
    this.nextAgentSequence.set(agent.id, 0);
    this.writeReceipt(scope, payload, agent);
    return clone(agent);
  }

  activateAgent(lease: OwnerLease, agentId: AgentId, configToken?: ConfigToken, configIdentity?: string): AgentRecord {
    this.assertOwner(lease);
    const agent = this.requireAgent(agentId);
    const activated = activateAgentRecord(agent, { configToken, configIdentity });
    this.agents.set(agentId, activated);
    this.touchAgent(activated);
    return clone(activated);
  }

  updateAgentConfigToken(lease: OwnerLease, input: { agentId: AgentId; token: ConfigToken; configIdentity?: string; idempotencyKey: string }): AgentRecord {
    this.assertOwner(lease);
    const agent = this.requireAgent(input.agentId);
    const scope = createIdempotencyScope("update_agent_config", input.agentId, input.idempotencyKey);
    const payload = String(input.token);
    const replay = this.replay(scope, payload);
    if (replay) return clone(replay as AgentRecord);
    const updated = updateAgentConfigTokenRecord(agent, input);
    this.agents.set(agent.id, updated);
    this.touchAgent(updated);
    this.writeReceipt(scope, payload, updated);
    return clone(updated);
  }

  deleteAgent(lease: OwnerLease, input: AgentDeletionRequest): void {
    this.assertOwner(lease);
    assertAgentDeletionConfirmation(input);
    const agent = this.requireAgent(input.agentId);
    const runs = [...this.runs.values()].filter((run) => run.agentId === agent.id);
    assertAgentDeletionRuns(input, runs);
    const runIds = new Set(runs.map((run) => run.id));
    this.agents.delete(agent.id);
    this.recorder?.onAgentDelete(agent.id);
    this.nextAgentSequence.delete(agent.id);
    this.historySeeds.delete(agent.id);
    for (const run of runs) {
      this.runs.delete(run.id);
      this.runReceiptKeys.delete(run.id);
      this.recorder?.onRunDelete(run.id);
    }
    for (const [messageId, message] of this.messages) {
      if (runIds.has(message.runId)) {
        this.messages.delete(messageId);
        this.recorder?.onMessageDelete(messageId);
      }
    }
    for (const [toolCallId, toolCall] of this.toolCalls) {
      if (runIds.has(toolCall.runId)) {
        this.toolCalls.delete(toolCallId);
        this.recorder?.onToolCallDelete(toolCallId);
      }
    }
    const deletedEventIds: string[] = [];
    for (let index = this.events.length - 1; index >= 0; index -= 1) {
      if (this.events[index]!.agentId === agent.id) {
        deletedEventIds.push(this.events[index]!.id);
        this.events.splice(index, 1);
      }
    }
    if (deletedEventIds.length > 0) {
      this.recorder?.onEventsTruncate(deletedEventIds);
    }
    for (const [key] of this.idempotency) {
      if (key.includes(String(agent.id)) || [...runIds].some((runId) => key.includes(String(runId)))) {
        this.idempotency.delete(key);
        this.recorder?.onIdempotencyDelete(key);
      }
    }
    for (const [key] of this.operationReceipts) {
      if (key.includes(String(agent.id)) || [...runIds].some((runId) => key.includes(String(runId)))) {
        this.operationReceipts.delete(key);
        this.recorder?.onOperationReceiptDelete(key);
      }
    }
  }

  reviseMessage(lease: OwnerLease, input: {
    agentId: AgentId;
    messageId: MessageId;
    expectedMessageRevision: number;
    content: UserContent;
    operationId: string;
    effectDigestConfirmation?: string;
  }): MessageRevisionResult {
    this.assertOwner(lease);
    if (!Number.isInteger(input.expectedMessageRevision) || input.expectedMessageRevision < 0) {
      throw new TypeError("expectedMessageRevision must be a non-negative integer");
    }
    if (typeof input.operationId !== "string" || input.operationId.length === 0) throw new TypeError("operationId must be non-empty");
    const normalized = normalizeUserInput({ content: input.content });
    const operationKey = `revise_message:${input.agentId}:${input.operationId}`;
    const operationPayload = canonicalJson([
      input.messageId,
      input.expectedMessageRevision,
      normalized,
      input.effectDigestConfirmation ?? null,
    ] as never);
    const replay = this.replayOperation(operationKey, operationPayload);
    if (replay) return clone(replay as MessageRevisionResult);

    const agent = this.requireAgent(input.agentId);
    const priorExecutions = new Map<RunId, ExecutionToken | undefined>();
    const priorStates = new Map<RunId, RunState>();
    for (const run of this.runs.values()) {
      if (run.agentId !== agent.id) continue;
      priorExecutions.set(run.id, run.execution);
      priorStates.set(run.id, run.state);
    }
    const agentSequence = this.nextAgentSequence.get(agent.id) ?? 0;
    const transition = reviseMessageTransition({
      agent,
      seed: this.historySeeds.get(agent.id) ?? [],
      runs: [...this.runs.values()],
      messages: [...this.messages.values()],
      toolCalls: [...this.toolCalls.values()],
      compaction: this.contextCompactions.get(agent.id),
      currentConfigToken: this.agents.get(agent.id)?.currentConfigToken,
      messageId: input.messageId,
      expectedMessageRevision: input.expectedMessageRevision,
      normalized,
      effectDigestConfirmation: input.effectDigestConfirmation,
      agentSequence,
      readySequence: this.nextReady(agent.id),
    });
    this.nextAgentSequence.set(agent.id, agentSequence + 1);
    for (const run of transition.runs) {
      const prior = priorExecutions.get(run.id);
      if (prior && !run.execution) this.dropClaimReceipt(prior);
      const priorState = priorStates.get(run.id);
      if (priorState !== undefined && priorState !== "cancelled" && run.state === "cancelled") {
        this.dropRunOperationReceipts(run.id);
      }
    }
    this.applyTransition(transition);
    if (transition.historySeed !== undefined) this.historySeeds.set(agent.id, clone(transition.historySeed));
    this.writeOperationReceipt(operationKey, operationPayload, transition.result, transition.replacementRun.id);
    return clone(transition.result);
  }

  createRun(lease: OwnerLease, input: { agentId: AgentId; input: UserInput; metadata?: JsonObject; scope?: ScopeRef; cwd?: string; phasePayload?: JsonValue; entryPhases?: readonly EntryPhaseSpec[]; pinnedConfigToken?: ConfigToken; configuration?: import("../runtime-events").ContextConfiguration; idempotencyKey: string }): RunRecord {
    this.assertOwner(lease);
    this.requireAgent(input.agentId);
    const normalizedInput = normalizeCreateRunInput(input);
    const scope = createIdempotencyScope("start_run", input.agentId, input.idempotencyKey);
    const payload = canonicalStartRunRequest(normalizedInput, input.metadata, input.phasePayload, input.entryPhases, input.scope, input.cwd);
    const replay = this.replay(scope, payload);
    if (replay) return clone(replay as RunRecord);

    const waitingRun = isControlMetadata(input.metadata)
      ? undefined
      : [...this.runs.values()].find((candidate) => candidate.agentId === input.agentId && candidate.state === "input_required");
    if (waitingRun) {
      const result = replyToWaitingRun({
        run: waitingRun,
        normalizedInput,
        configuration: input.configuration,
        pinnedConfigToken: input.pinnedConfigToken,
        baseSequence: this.nextMessageSequence(waitingRun.id),
        nextReadySequence: waitingRun.execution ? undefined : this.nextReady(waitingRun.agentId),
      });
      this.applyTransition(result);
      this.writeReceipt(scope, payload, result.run);
      return clone(result.run);
    }

    const run = createQueuedRunRecord({
      agentId: input.agentId,
      agentSequence: this.nextSequence(input.agentId),
      readySequence: this.nextReady(input.agentId),
      input: normalizedInput,
      metadata: input.metadata,
      scope: input.scope,
      cwd: input.cwd,
      phasePayload: input.phasePayload,
      entryPhases: input.entryPhases,
      pinnedConfigToken: input.pinnedConfigToken,
    });
    this.applyTransition({
      run,
      events: [{ kind: "run_state_changed", runId: run.id, runRevision: run.revision, from: null, to: "queued" }],
    });
    this.writeReceipt(scope, payload, run);
    return clone(run);
  }

  claimRun(lease: OwnerLease, input: { runId: RunId; expectedRevision: number; executionId?: ExecutionId; messageId?: MessageId; configToken?: ConfigToken; configuration?: import("../runtime-events").ContextConfiguration; additionalContexts?: readonly ContextCandidate[] }): RunClaim {
    this.assertOwner(lease);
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
    if (replay) return clone(replay as RunClaim);
    const run = this.requireRun(input.runId);
    this.assertRevision(run, input.expectedRevision);
    const execution: ExecutionToken = {
      runId: run.id,
      ownerEpoch: lease.epoch,
      executionId,
    };
    assertRunCanClaim(run, [...this.runs.values()]);
    const transition = applyClaimRun({
      run,
      execution,
      configToken: input.configToken,
      configuration: input.configuration,
      additionalContexts: input.additionalContexts,
      messageId: input.messageId,
      baseSequence: this.nextMessageSequence(run.id),
    });
    this.applyTransition(transition);
    const result = buildRunClaim({
      run: transition.run,
      execution,
      history: this.activeHistory(run.agentId, run.agentSequence),
    });
    this.writeOperationReceipt(operationKey, operationPayload, result, run.id);
    return result;
  }

  failQueuedRun(lease: OwnerLease, input: { runId: RunId; expectedRevision: number; failure: Extract<RunFailure, { code: "configuration_unavailable" | "checkpoint_incompatible" }> }): RunRecord {
    this.assertOwner(lease);
    const operationKey = `queued_failure:${input.runId}:${input.expectedRevision}:${input.failure.code}`;
    const operationPayload = canonicalJson(input.failure as never);
    const replay = this.replayOperation(operationKey, operationPayload);
    if (replay) return clone(replay as RunRecord);
    const run = this.requireRun(input.runId);
    this.assertRevision(run, input.expectedRevision);
    const transition = failQueuedRunTransition({ run, failure: input.failure });
    this.applyTransition(transition);
    this.dropRunOperationReceipts(run.id);
    const result = clone(transition.run);
    this.writeOperationReceipt(operationKey, operationPayload, result, run.id);
    return result;
  }

  commitPhaseEntered(lease: OwnerLease, input: { runId: RunId; execution: ExecutionToken; expectedRevision: number; phaseId: string; visit: number }): RunRecord {
    this.assertOwner(lease);
    if (input.phaseId.length === 0) throw new TypeError("phaseId must be non-empty");
    const operationKey = `phase_entered:${input.runId}:${input.execution.executionId}:${input.visit}`;
    const operationPayload = canonicalJson([input.phaseId, input.expectedRevision] as never);
    const replay = this.replayOperation(operationKey, operationPayload);
    if (replay) return clone(replay as RunRecord);
    const run = this.requireRun(input.runId);
    this.assertExecution(run, input.execution, input.expectedRevision);
    const visit = this.events.filter((event) => event.runId === run.id && event.kind === "phase_entered").length + 1;
    const transition = commitPhaseEnteredTransition({
      run,
      executionId: input.execution.executionId,
      phaseId: input.phaseId,
      visit,
    });
    this.applyTransition(transition);
    const result = clone(transition.run);
    this.writeOperationReceipt(operationKey, operationPayload, result, run.id);
    return result;
  }

  /** Commit a parallel Phase's reply while its Run is still running. */
  commitPhaseOutput(lease: OwnerLease, input: { runId: RunId; execution: ExecutionToken; expectedRevision: number; message: AssistantMessage }): RunRecord {
    this.assertOwner(lease);
    const operationKey = `phase_output:${input.message.id}`;
    const operationPayload = canonicalJson([input.runId, input.execution.executionId, input.expectedRevision, input.message] as never);
    const replay = this.replayOperation(operationKey, operationPayload);
    if (replay) return clone(replay as RunRecord);
    const run = this.requireRun(input.runId);
    this.assertExecution(run, input.execution, input.expectedRevision);
    const transition = commitPhaseOutputTransition({
      run,
      message: input.message,
      messageExists: this.messages.has(input.message.id),
      baseSequence: this.nextMessageSequence(run.id),
    });
    this.applyTransition(transition);
    const result = clone(transition.run);
    this.writeOperationReceipt(operationKey, operationPayload, result, run.id);
    return result;
  }

  commitInputRequired(lease: OwnerLease, input: {
    runId: RunId;
    execution: ExecutionToken;
    expectedRevision: number;
    phase: string;
    prompt?: AssistantMessage;
    checkpoint: ExecutionCheckpoint;
    interactions?: readonly RunInteraction[];
    interactionAnswers?: Readonly<Record<string, import("../runtime-events").JsonValue>>;
    pendingToolCallIds?: readonly ToolCallId[];
  }): RunRecord {
    this.assertOwner(lease);
    if (typeof input.phase !== "string" || input.phase.length === 0) throw new TypeError("phase must be non-empty");
    const operationKey = `input_required:${input.runId}:${input.execution.executionId}`;
    const interactions = input.interactions ?? [];
    const operationPayload = canonicalJson([input.runId, input.expectedRevision, input.phase, input.prompt ? input.prompt.id : null, input.checkpoint, interactions, input.interactionAnswers ?? null] as never);
    const replay = this.replayOperation(operationKey, operationPayload);
    if (replay) return clone(replay as RunRecord);
    const run = this.requireRun(input.runId);
    this.assertExecution(run, input.execution, input.expectedRevision);
    const transition = commitInputRequiredTransition({
      run,
      toolCalls: [...this.toolCalls.values()],
      phase: input.phase,
      prompt: input.prompt,
      checkpoint: input.checkpoint,
      interactions,
      interactionAnswers: input.interactionAnswers,
      pendingToolCallIds: input.pendingToolCallIds,
      baseSequence: this.nextMessageSequence(run.id),
    });
    this.dropClaimReceipt(run.execution);
    this.applyTransition(transition);
    const result = clone(transition.run);
    this.writeOperationReceipt(operationKey, operationPayload, result, run.id);
    return result;
  }

  raiseInteraction(lease: OwnerLease, input: {
    runId: RunId;
    execution: ExecutionToken;
    expectedRevision: number;
    interaction: RunInteraction;
  }): import("./contracts").InteractionRaise {
    this.assertOwner(lease);
    if (input.interaction.id.trim().length === 0) throw new TypeError("interaction id must be non-empty");
    if (input.interaction.prompt.trim().length === 0) throw new TypeError("interaction prompt must be non-empty");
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
    if (replay) return clone(replay as import("./contracts").InteractionRaise);
    const run = this.requireRun(input.runId);
    this.assertExecution(run, input.execution, input.expectedRevision);
    const transition = raiseInteractionTransition({ run, interaction: input.interaction });
    if (transition.existing) return buildInteractionRaise({ run, interaction: transition.existing });
    this.applyTransition(transition);
    const result = buildInteractionRaise({ run: transition.run, interaction: transition.interaction });
    this.writeOperationReceipt(operationKey, operationPayload, result, run.id);
    return result;
  }

  answerInteraction(lease: OwnerLease, input: {
    runId: RunId;
    interactionId: string;
    expectedRevision: number;
    input?: import("../runtime-events").JsonValue;
    cancel?: boolean;
    metadata?: JsonObject;
    pinnedConfigToken?: ConfigToken;
    configuration?: import("../runtime-events").ContextConfiguration;
  }): RunRecord {
    this.assertOwner(lease);
    if (input.interactionId.trim().length === 0) throw new TypeError("interactionId must be non-empty");
    if (!input.cancel && input.input === undefined) throw new TypeError("respondInteraction requires input or cancel: true");
    const operationKey = `interaction_answer:${input.runId}:${input.interactionId}`;
    const operationPayload = canonicalJson([input.input ?? null, input.cancel ?? false, input.metadata ?? null] as never);
    const replay = this.replayOperation(operationKey, operationPayload);
    if (replay) return clone(replay as RunRecord);
    const run = this.requireRun(input.runId);
    this.assertRevision(run, input.expectedRevision);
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
        ? this.nextReady(run.agentId)
        : undefined,
    });
    this.applyTransition(transition);
    const result = clone(transition.run);
    this.writeOperationReceipt(operationKey, operationPayload, result, run.id);
    return result;
  }

  reserveToolCall(lease: OwnerLease, input: {
    runId: RunId;
    execution: ExecutionToken;
    expectedRevision: number;
    requestMessageId: MessageId;
    name: string;
    args: import("../runtime-events").JsonValue;
    toolCallId?: ToolCallId;
    providerToolCallId?: string;
    model?: ModelRef;
    usage?: LlmTokenUsage;
  }): ToolCommit {
    const providerToolCallId = input.providerToolCallId ?? (input.toolCallId ? String(input.toolCallId) : createId("provider"));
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

  reserveToolCalls(lease: OwnerLease, input: {
    runId: RunId;
    execution: ExecutionToken;
    expectedRevision: number;
    requestMessageId: MessageId;
    calls: readonly ToolCallReservation[];
    /** The model response's blocks, so the request message keeps what preceded the Tool Calls. */
    contentBlocks?: readonly StreamBlock[];
    model?: ModelRef;
    usage?: LlmTokenUsage;
  }): ToolBatchCommit {
    this.assertOwner(lease);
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
    if (replay) return clone(replay as ToolBatchCommit);
    const run = this.requireRun(input.runId);
    this.assertExecution(run, input.execution, input.expectedRevision);
    const transition = reserveToolCallsTransition({
      run,
      executionId: input.execution.executionId,
      requestMessageId: input.requestMessageId,
      calls: input.calls,
      contentBlocks: input.contentBlocks,
      model: input.model,
      usage: input.usage,
      baseSequence: this.nextMessageSequence(run.id),
      messageExists: this.messages.has(input.requestMessageId),
      toolCallExists: (toolCallId) => this.toolCalls.has(toolCallId),
    });
    this.applyTransition(transition);
    const result = buildToolBatchCommit(transition);
    this.writeOperationReceipt(operationKey, operationPayload, result, run.id);
    return result;
  }

  startToolCall(lease: OwnerLease, input: {
    runId: RunId;
    execution: ExecutionToken;
    expectedRevision: number;
    toolCallId: ToolCallId;
    title?: string;
    kind?: ToolKind;
    locations?: ToolCallLocation[];
    content?: ToolCallContent[];
    _meta?: JsonObject;
  }): ToolCommit {
    this.assertOwner(lease);
    const operationKey = `tool_start:${input.toolCallId}:${input.execution.executionId}`;
    const operationPayload = canonicalJson([input.runId, input.expectedRevision, input.execution.executionId] as never);
    const replay = this.replayOperation(operationKey, operationPayload);
    if (replay) return clone(replay as ToolCommit);
    const run = this.requireRun(input.runId);
    this.assertExecution(run, input.execution, input.expectedRevision);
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
    this.applyTransition(transition);
    const result = buildToolCommit(transition);
    this.writeOperationReceipt(operationKey, operationPayload, result, run.id);
    return result;
  }

  suspendToolCall(lease: OwnerLease, input: {
    runId: RunId;
    execution: ExecutionToken;
    expectedRevision: number;
    toolCallId: ToolCallId;
  }): ToolCommit {
    this.assertOwner(lease);
    const operationKey = `tool_suspend:${input.toolCallId}:${input.execution.executionId}`;
    const operationPayload = canonicalJson([input.runId, input.expectedRevision, input.execution.executionId] as never);
    const replay = this.replayOperation(operationKey, operationPayload);
    if (replay) return clone(replay as ToolCommit);
    const run = this.requireRun(input.runId);
    this.assertExecution(run, input.execution, input.expectedRevision);
    const toolCall = this.requireToolCall(input.toolCallId, run);
    const transition = suspendToolCallTransition({
      run,
      toolCall,
      executionId: input.execution.executionId,
    });
    this.applyTransition(transition);
    const result = buildToolCommit(transition);
    this.writeOperationReceipt(operationKey, operationPayload, result, run.id);
    return result;
  }

  commitToolResult(lease: OwnerLease, input: {
    runId: RunId;
    execution: ExecutionToken;
    expectedRevision: number;
    toolCallId: ToolCallId;
    result: import("../runtime-events").ToolResult;
    state: "completed" | "failed" | "indeterminate";
    reason?: string;
    title?: string;
    kind?: ToolKind;
    content?: ToolCallContent[];
    locations?: ToolCallLocation[];
    rawOutput?: JsonValue;
    _meta?: JsonObject;
  }): ToolCommit {
    this.assertOwner(lease);
    assertToolResultForCommit(input);
    const operationKey = `tool_commit:${input.toolCallId}`;
    const operationPayload = canonicalJson([input.runId, input.expectedRevision, input.execution.executionId, input.state, input.result, input.reason ?? null] as never);
    const replay = this.replayOperation(operationKey, operationPayload);
    if (replay) return clone(replay as ToolCommit);
    const run = this.requireRun(input.runId);
    this.assertExecution(run, input.execution, input.expectedRevision);
    const toolCall = this.requireToolCall(input.toolCallId, run);
    if (toolCall.executionId !== input.execution.executionId) throw new RuntimeError("runtime_ownership_lost", { reason: "epoch_advanced", expectedEpoch: input.execution.ownerEpoch, actualEpoch: this.ownerEpoch });
    const priorExecution = run.execution;
    const transition = commitToolResultTransition({
      run,
      toolCall,
      otherToolCalls: [...this.toolCalls.values()],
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
    this.applyTransition(transition);
    if (input.state === "indeterminate") {
      this.dropClaimReceipt(priorExecution);
      this.dropRunOperationReceipts(run.id);
    }
    const result = buildToolCommit(transition);
    this.writeOperationReceipt(operationKey, operationPayload, result, run.id);
    return result;
  }

  commitOutcome(lease: OwnerLease, input: {
    runId: RunId;
    execution: ExecutionToken;
    expectedRevision: number;
    outcome?: Outcome;
    failure?: RunFailure;
    output?: AssistantMessage;
  }): RunRecord {
    this.assertOwner(lease);
    const operationKey = `outcome:${input.runId}:${input.execution.executionId}`;
    const operationPayload = canonicalJson([input.expectedRevision, input.outcome ?? null, input.failure ?? null, input.output ?? null] as never);
    const replay = this.replayOperation(operationKey, operationPayload);
    if (replay) return clone(replay as RunRecord);
    const run = this.requireRun(input.runId);
    this.assertExecution(run, input.execution, input.expectedRevision);
    const priorExecution = run.execution;
    const transition = commitOutcomeTransition({
      run,
      toolCalls: [...this.toolCalls.values()],
      runMessages: this.messagesForRun(run.id),
      outcome: input.outcome,
      failure: input.failure,
      output: input.output,
      baseSequence: this.nextMessageSequence(run.id),
    });
    this.dropClaimReceipt(priorExecution);
    if (transition.deletedMessageId) {
      this.messages.delete(transition.deletedMessageId);
      this.recorder?.onMessageDelete(transition.deletedMessageId);
    }
    this.applyTransition(transition);
    this.dropRunOperationReceipts(run.id);
    return clone(transition.run);
  }

  cancelRun(lease: OwnerLease, input: { runId: RunId; expectedRevision?: number; reason?: string; output?: AssistantMessage }): RunRecord {
    this.assertOwner(lease);
    const operationKey = `cancel:${input.runId}:${input.expectedRevision ?? "current"}`;
    const operationPayload = canonicalJson([input.reason ?? null, input.output ?? null] as never);
    const replay = this.replayOperation(operationKey, operationPayload);
    if (replay) return clone(replay as RunRecord);
    const run = this.requireRun(input.runId);
    if (input.expectedRevision !== undefined) this.assertRevision(run, input.expectedRevision);
    if (input.output !== undefined) {
      const existing = this.messages.get(input.output.id);
      if (existing && existing.runId !== run.id) throw new TypeError("cancelled output message id belongs to another Run");
      if (!isAssistantMessage(input.output) || input.output.agentId !== run.agentId || input.output.runId !== run.id || input.output.interrupted !== true) {
        throw new TypeError("cancelled output must be an interrupted AssistantMessage from this Run");
      }
    }
    const priorExecution = run.execution;
    const transition = cancelRunTransition({
      run,
      messages: [...this.messages.values()],
      toolCalls: [...this.toolCalls.values()],
      reason: input.reason,
      output: input.output,
    });
    this.dropClaimReceipt(priorExecution);
    this.applyTransition(transition);
    this.dropRunOperationReceipts(run.id);
    return clone(transition.run);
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
    this.assertOwner(lease);
    const run = this.requireRun(input.runId);
    if (input.execution) {
      if (
        (run.state !== "running" && run.state !== "input_required")
        || !run.execution
        || run.execution.executionId !== input.execution.executionId
        || run.execution.ownerEpoch !== input.execution.ownerEpoch
      ) {
        throw new RuntimeError("runtime_ownership_lost", {
          reason: "epoch_advanced",
          expectedEpoch: input.execution.ownerEpoch,
          actualEpoch: this.ownerEpoch,
        });
      }
    }
    const transition = recordToolCallTransition({
      run,
      existing: this.toolCalls.get(input.update.toolCallId as ToolCallId),
      update: input.update,
      executionId: input.execution?.executionId,
      external: input.external,
      contentIndex: input.contentIndex,
    });
    this.applyTransition(transition);
    return this.events[this.events.length - 1]!;
  }

  snapshotRun(lease: OwnerLease, runId: RunId): RunSnapshot {
    this.assertOwner(lease);
    const run = this.requireRun(runId);
    return buildRunSnapshot(run, {
      messageCount: this.messagesForRun(run.id).length,
      toolCallCount: [...this.toolCalls.values()].filter((toolCall) => toolCall.runId === run.id).length,
      cursor: this.cursorForRun(run.id),
      lastAssistantMessage: this.messagesForRun(run.id).filter((message): message is AssistantMessage => message.role === "assistant").at(-1),
    });
  }

  listAgents(lease: OwnerLease): readonly AgentRecord[] {
    this.assertOwner(lease);
    return clone([...this.agents.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt)));
  }

  listRuns(lease: OwnerLease, input: { agentId?: AgentId; states?: readonly RunState[] } = {}): readonly RunRecord[] {
    this.assertOwner(lease);
    return clone([...this.runs.values()]
      .filter((run) => input.agentId === undefined || run.agentId === input.agentId)
      .filter((run) => !input.states || input.states.includes(run.state))
      .sort((a, b) => a.agentSequence - b.agentSequence || a.id.localeCompare(b.id)));
  }

  listEvents(lease: OwnerLease, input: { after?: EventCursor } = {}): readonly DurableRunEvent[] {
    this.assertOwner(lease);
    const after = input.after ? this.parseCursor(input.after) : this.retentionFloor - 1;
    if (input.after && after < this.retentionFloor - 1) {
      throw new RuntimeError("invalid_cursor", { cursorType: "event", reason: "expired" });
    }
    if (after > this.eventSequence) {
      throw new RuntimeError("invalid_cursor", { cursorType: "event", reason: "beyond_waterline" });
    }
    return clone(this.events.filter((event) => this.parseCursor(event.cursor) > after));
  }

  openConsumer(lease: OwnerLease, consumerId: string): ConsumerRegistration {
    this.assertOwner(lease);
    if (consumerId.trim().length === 0) throw new TypeError("consumerId must be non-empty");
    return {
      ...(this.consumerCheckpoints.has(consumerId) ? { cursor: this.consumerCheckpoints.get(consumerId)! } : {}),
      waterline: `${this.incarnation}:${this.eventSequence}` as EventCursor,
    };
  }

  advanceConsumerCheckpoint(lease: OwnerLease, input: { consumerId: string; cursor: EventCursor }): void {
    this.assertOwner(lease);
    const next = this.parseCursor(input.cursor);
    if (next < this.retentionFloor - 1) {
      throw new RuntimeError("invalid_cursor", { cursorType: "event", reason: "expired" });
    }
    if (next > this.eventSequence) throw new RuntimeError("invalid_cursor", { cursorType: "event", reason: "beyond_waterline" });
    const previous = this.consumerCheckpoints.get(input.consumerId);
    if (previous !== undefined && next <= this.parseCursor(previous)) return;
    this.consumerCheckpoints.set(input.consumerId, input.cursor);
    this.recorder?.onConsumerCheckpointUpsert(input.consumerId, input.cursor);
  }

  compact(lease: OwnerLease, input: { now?: string; retentionMs?: number } = {}): RetentionResult {
    this.assertOwner(lease);
    const retentionMs = input.retentionMs ?? 7 * 24 * 60 * 60 * 1000;
    if (!Number.isFinite(retentionMs) || retentionMs < 0) {
      throw new TypeError("retentionMs must be a non-negative finite number");
    }
    const now = input.now === undefined ? Date.now() : Date.parse(input.now);
    if (!Number.isFinite(now)) throw new TypeError("now must be an ISO timestamp");
    const plan = computeRetentionPlan({
      incarnation: this.incarnation,
      retentionFloor: this.retentionFloor,
      eventSequence: this.eventSequence,
      now,
      retentionMs,
      events: this.events,
      runs: [...this.runs.values()],
      messages: [...this.messages.values()],
      toolCalls: [...this.toolCalls.values()],
      consumerCheckpoints: [...this.consumerCheckpoints.entries()],
    });
    if (plan.retentionFloor !== this.retentionFloor) {
      this.events.splice(0, this.events.length, ...plan.retainedEvents);
      this.retentionFloor = plan.retentionFloor;
      this.recorder?.onRetentionFloorChange(this.retentionFloor);
      this.recorder?.onEventsTruncate([...plan.deletedEventIds]);
      for (const consumerId of plan.expiredConsumerIds) {
        this.consumerCheckpoints.delete(consumerId);
        this.recorder?.onConsumerCheckpointDelete(consumerId);
      }
    }
    for (const runId of plan.deletedRunIds) {
      this.runs.delete(runId);
      this.runReceiptKeys.delete(runId);
      this.recorder?.onRunDelete(runId);
    }
    for (const messageId of plan.deletedMessageIds) {
      this.messages.delete(messageId);
      this.recorder?.onMessageDelete(messageId);
    }
    for (const toolCallId of plan.deletedToolCallIds) {
      this.toolCalls.delete(toolCallId);
      this.recorder?.onToolCallDelete(toolCallId);
    }
    return {
      deletedRunIds: [...plan.deletedRunIds],
      deletedToolCallIds: [...plan.deletedToolCallIds],
      deletedEventCount: plan.deletedEventIds.length,
      retentionFloor: `${this.incarnation}:${this.retentionFloor}` as EventCursor,
      ...(plan.deletedRunIds.length === 0 && plan.deletedEventIds.length === 0
        ? { skipped: "no_eligible_events" as const }
        : {}),
    };
  }

  private replay(scope: readonly string[], payload: string): unknown | undefined {
    const key = encodeIdempotencyScope(this.incarnation, scope as never);
    return assertIdempotencyMatch(this.idempotency.get(key), payload, scope);
  }

  private writeReceipt(scope: readonly string[], payload: string, result: unknown): void {
    const key = encodeIdempotencyScope(this.incarnation, scope as never);
    const receipt = createIdempotencyReceipt(payload, result);
    this.idempotency.set(key, receipt);
    this.recorder?.onIdempotencyUpsert(key, receipt);
  }

  private replayOperation(key: string, payload: string): unknown | undefined {
    return assertOperationReceiptMatch(this.operationReceipts.get(key), payload, key);
  }

  private writeOperationReceipt(key: string, payload: string, result: unknown, runId?: RunId): void {
    const receipt = createIdempotencyReceipt(payload, result);
    this.operationReceipts.set(key, receipt);
    const resolvedRunId = runId ?? this.inferRunIdForReceipt(key, payload);
    if (resolvedRunId) {
      let keys = this.runReceiptKeys.get(resolvedRunId);
      if (!keys) {
        keys = new Set();
        this.runReceiptKeys.set(resolvedRunId, keys);
      }
      keys.add(key);
    }
    this.recorder?.onOperationReceiptUpsert(key, receipt);
  }

  /**
   * A Claim receipt exists for idempotent replay of one live Execution Attempt
   * and carries that Attempt's history. Dropping it when the Attempt ends keeps
   * one history snapshot per Agent instead of one per Attempt.
   */
  private dropClaimReceipt(execution: ExecutionToken | undefined): void {
    kernelDropClaimReceipt(execution, this.operationReceipts, (key) => this.recorder?.onOperationReceiptDelete(key));
  }

  /**
   * A new owner fences the Execution Attempts of the previous one, so no Claim
   * receipt from before the takeover can be replayed. Sweeping them reclaims
   * the history snapshots a store accumulated while no Attempt ended under
   * this Runtime.
   */
  dropSettledClaimReceipts(): void {
    kernelDropSettledClaimReceipts(
      this.runs.values(),
      this.operationReceipts,
      (key) => this.recorder?.onOperationReceiptDelete(key),
    );
  }

  private requireAgent(agentId: AgentId): StoredAgent {
    const agent = this.agents.get(agentId);
    if (!agent) throw new RuntimeError("agent_not_found", { agentId });
    return agent;
  }

  private requireRun(runId: RunId): StoredRun {
    const run = this.runs.get(runId);
    if (!run) throw new RuntimeError("run_not_found", { runId });
    return run;
  }

  private requireToolCall(toolCallId: ToolCallId, run: StoredRun): StoredToolCall {
    const toolCall = this.toolCalls.get(toolCallId);
    if (!toolCall || toolCall.runId !== run.id) throw new RuntimeError("run_state_conflict", { runId: run.id, expected: ["running"], actual: run.state });
    return toolCall;
  }

  private assertRevision(run: StoredRun, expected: number): void {
    assertRunRevision(run, expected);
  }

  private assertExecution(run: StoredRun, execution: ExecutionToken, expectedRevision: number): void {
    assertExecutionToken(run, execution, expectedRevision, this.ownerEpoch);
  }

  private nextSequence(agentId: AgentId): number {
    const next = this.nextAgentSequence.get(agentId) ?? 0;
    this.nextAgentSequence.set(agentId, next + 1);
    return next;
  }

  private nextReady(agentId: AgentId): number {
    return nextReadySequenceForRuns([...this.runs.values()], agentId);
  }

  private nextMessageSequence(runId: RunId): number {
    return this.messagesForRun(runId).length;
  }

  private messagesForRun(runId: RunId): Message[] {
    return [...this.messages.values()].filter((message) => message.runId === runId).sort((a, b) => a.sequenceWithinRun - b.sequenceWithinRun);
  }

  history(lease: OwnerLease, agentId: AgentId): readonly Message[] {
    this.assertOwner(lease);
    this.requireAgent(agentId);
    return this.activeHistory(agentId, Number.MAX_SAFE_INTEGER);
  }

  contextStatus(lease: OwnerLease, agentId: AgentId, contextWindow: number): ContextStatus {
    this.assertOwner(lease);
    this.requireAgent(agentId);
    assertContextWindow(contextWindow);
    const messages = this.contextMessages(lease, agentId);
    return computeContextStatus({
      messages,
      record: this.contextCompactions.get(agentId),
      contextWindow,
    });
  }

  contextMessages(
    lease: OwnerLease,
    agentId: AgentId,
    recentTokenBudget = 20_000,
  ): readonly Message[] {
    this.assertOwner(lease);
    this.requireAgent(agentId);
    assertRecentTokenBudget(recentTokenBudget);
    const history = this.activeHistory(agentId, Number.MAX_SAFE_INTEGER);
    return selectContextMessages({
      agentId,
      history,
      record: this.contextCompactions.get(agentId),
      recentTokenBudget,
    });
  }

  commitContextCompaction(lease: OwnerLease, record: ContextCompactionRecord): ContextCompactionRecord {
    this.assertOwner(lease);
    this.requireAgent(record.agentId);
    assertContextCompactionRecord(record);
    const existing = this.contextCompactions.get(record.agentId);
    if (existing?.id === record.id) return clone(existing);
    const next = clone(record);
    this.contextCompactions.set(record.agentId, next);
    this.recorder?.onContextCompactionUpsert(record.agentId, next);
    return clone(next);
  }

  private activeHistory(agentId: AgentId, beforeSequence: number): readonly Message[] {
    return clone(buildActiveHistory({
      agentId,
      seed: this.historySeeds.get(agentId),
      runs: [...this.runs.values()],
      messages: [...this.messages.values()],
      beforeSequence,
    }));
  }

  private baseEvent(run: StoredRun, runRevision = run.revision): DurableEventBase {
    this.eventSequence += 1;
    return buildEventBase({
      id: createId("evt") as EventId,
      cursor: `${this.incarnation}:${this.eventSequence}` as EventCursor,
      createdAt: createTimestamp(),
      run,
      runRevision,
    });
  }

  private cursorForRun(runId: RunId): EventCursor {
    return ([...this.events].reverse().find((event) => event.runId === runId)?.cursor ?? `${this.incarnation}:0`) as EventCursor;
  }

  private parseCursor(cursor: EventCursor): number {
    return parseEventCursor(cursor, this.incarnation);
  }
}

class MemoryOwnedStore implements OwnedStore {
  constructor(private readonly store: InMemoryStore, public lease: OwnerLease) {}

  async reserveAgent(input: { idempotencyKey: string; metadata?: JsonObject; parentAgentId?: AgentId; configIdentity?: string; historySeed?: HistorySeed }): Promise<AgentRecord> { return this.store.reserveAgent(this.lease, input); }
  async activateAgent(agentId: AgentId, configToken?: ConfigToken, configIdentity?: string): Promise<AgentRecord> { return this.store.activateAgent(this.lease, agentId, configToken, configIdentity); }
  async updateAgentConfigToken(input: { agentId: AgentId; token: ConfigToken; configIdentity?: string; idempotencyKey: string }): Promise<AgentRecord> { return this.store.updateAgentConfigToken(this.lease, input); }
  async deleteAgent(input: AgentDeletionRequest): Promise<void> { this.store.deleteAgent(this.lease, input); }
  async reviseMessage(input: {
    agentId: AgentId;
    messageId: MessageId;
    expectedMessageRevision: number;
    content: UserContent;
    operationId: string;
    effectDigestConfirmation?: string;
  }): Promise<MessageRevisionResult> { return this.store.reviseMessage(this.lease, input); }
  async compact(input?: { now?: string; retentionMs?: number }): Promise<RetentionResult> {
    return this.store.compact(this.lease, input);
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
  async createRun(input: { agentId: AgentId; input: UserInput; metadata?: JsonObject; scope?: ScopeRef; cwd?: string; phasePayload?: JsonValue; entryPhases?: readonly EntryPhaseSpec[]; pinnedConfigToken?: ConfigToken; configuration?: import("../runtime-events").ContextConfiguration; idempotencyKey: string }): Promise<RunRecord> { return this.store.createRun(this.lease, input); }
  async claimRun(input: { runId: RunId; expectedRevision: number; executionId?: ExecutionId; messageId?: MessageId; configToken?: ConfigToken; configuration?: import("../runtime-events").ContextConfiguration; additionalContexts?: readonly ContextCandidate[]; inputContext?: UserInput }): Promise<RunClaim> { return this.store.claimRun(this.lease, input); }
  async failQueuedRun(input: { runId: RunId; expectedRevision: number; failure: Extract<RunFailure, { code: "configuration_unavailable" | "checkpoint_incompatible" }> }): Promise<RunRecord> { return this.store.failQueuedRun(this.lease, input); }
  async commitPhaseEntered(input: { runId: RunId; execution: ExecutionToken; expectedRevision: number; phaseId: string; visit: number }): Promise<RunRecord> { return this.store.commitPhaseEntered(this.lease, input); }
  async commitPhaseOutput(input: { runId: RunId; execution: ExecutionToken; expectedRevision: number; message: AssistantMessage }): Promise<RunRecord> { return this.store.commitPhaseOutput(this.lease, input); }
  async commitInputRequired(input: { runId: RunId; execution: ExecutionToken; expectedRevision: number; phase: string; prompt?: AssistantMessage; checkpoint: ExecutionCheckpoint; interactions?: readonly RunInteraction[]; interactionAnswers?: Readonly<Record<string, import("../runtime-events").JsonValue>>; pendingToolCallIds?: readonly ToolCallId[] }): Promise<RunRecord> { return this.store.commitInputRequired(this.lease, input); }
  async raiseInteraction(input: { runId: RunId; execution: ExecutionToken; expectedRevision: number; interaction: RunInteraction }): Promise<import("./contracts").InteractionRaise> { return this.store.raiseInteraction(this.lease, input); }
  async answerInteraction(input: { runId: RunId; interactionId: string; expectedRevision: number; input?: import("../runtime-events").JsonValue; cancel?: boolean; metadata?: JsonObject; pinnedConfigToken?: ConfigToken; configuration?: import("../runtime-events").ContextConfiguration }): Promise<RunRecord> { return this.store.answerInteraction(this.lease, input); }
  async commitOutcome(input: { runId: RunId; execution: ExecutionToken; expectedRevision: number; outcome?: Outcome; failure?: RunFailure; output?: AssistantMessage }): Promise<RunRecord> { return this.store.commitOutcome(this.lease, input); }
  async reserveToolCall(input: { runId: RunId; execution: ExecutionToken; expectedRevision: number; requestMessageId: MessageId; name: string; args: import("../runtime-events").JsonValue; toolCallId?: ToolCallId; providerToolCallId?: string; title?: string; kind?: ToolKind; locations?: ToolCallLocation[]; content?: ToolCallContent[]; _meta?: JsonObject; model?: ModelRef; usage?: LlmTokenUsage }): Promise<ToolCommit> { return this.store.reserveToolCall(this.lease, input); }
  async reserveToolCalls(input: { runId: RunId; execution: ExecutionToken; expectedRevision: number; requestMessageId: MessageId; calls: readonly import("./contracts").ToolCallReservation[]; contentBlocks?: readonly StreamBlock[]; model?: ModelRef; usage?: LlmTokenUsage }): Promise<import("./contracts").ToolBatchCommit> { return this.store.reserveToolCalls(this.lease, input); }
  async startToolCall(input: { runId: RunId; execution: ExecutionToken; expectedRevision: number; toolCallId: ToolCallId; title?: string; kind?: ToolKind; locations?: ToolCallLocation[]; content?: ToolCallContent[]; _meta?: JsonObject }): Promise<ToolCommit> { return this.store.startToolCall(this.lease, input); }
  async suspendToolCall(input: { runId: RunId; execution: ExecutionToken; expectedRevision: number; toolCallId: ToolCallId }): Promise<ToolCommit> { return this.store.suspendToolCall(this.lease, input); }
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
  }): Promise<ToolCommit> { return this.store.commitToolResult(this.lease, input); }
  async cancelRun(input: { runId: RunId; expectedRevision?: number; reason?: string; output?: AssistantMessage }): Promise<RunRecord> { return this.store.cancelRun(this.lease, input); }
  async recordToolCall(input: { runId: RunId; execution?: ExecutionToken; update: ToolCall | ToolCallUpdate; external?: boolean; contentIndex?: number }): Promise<DurableRunEvent> { return this.store.recordToolCall(this.lease, input); }
  async snapshotRun(runId: RunId): Promise<RunSnapshot> { return this.store.snapshotRun(this.lease, runId); }
  async history(agentId: AgentId): Promise<readonly Message[]> { return this.store.history(this.lease, agentId); }
  async listAgents(): Promise<readonly AgentRecord[]> { return this.store.listAgents(this.lease); }
  async listRuns(input?: { agentId?: AgentId; states?: readonly RunState[] }): Promise<readonly RunRecord[]> { return this.store.listRuns(this.lease, input); }
  async listEvents(input?: { after?: EventCursor }): Promise<readonly DurableRunEvent[]> { return this.store.listEvents(this.lease, input); }
  async renewOwner(leaseMs: number): Promise<OwnerLease> { this.lease = this.store.renewOwner(this.lease, leaseMs); return clone(this.lease); }
  async openConsumer(consumerId: string): Promise<ConsumerRegistration> { return this.store.openConsumer(this.lease, consumerId); }
  async advanceConsumerCheckpoint(input: { consumerId: string; cursor: EventCursor }): Promise<void> { this.store.advanceConsumerCheckpoint(this.lease, input); }
  async sealAndReleaseOwner(): Promise<void> {
    this.store.interruptOwner(this.lease.epoch, "The Runtime owner was sealed.");
    this.store.releaseOwner(this.lease);
  }
}

function clone<T>(value: T): T {
  return structuredClone(value);
}
