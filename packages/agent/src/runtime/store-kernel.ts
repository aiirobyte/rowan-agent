import { createHash } from "node:crypto";
import type {
  ContentBlock,
  LlmTokenUsage,
  ModelRef,
  ScopeRef,
  StreamBlock,
  ToolCall as AcpToolCall,
  ToolCallContent,
  ToolCallLocation,
  ToolCallStatus,
  ToolCallUpdate,
  ToolKind,
  ToolResult,
} from "@rowan-agent/models";
import { createId, createTimestamp } from "../utils";
import type { RunInteraction } from "../harness/phases/interactions";
import { isTerminalRunState } from "./state-machine";
import type {
  AssistantMessage,
  ContextConfiguration,
  DurableEventBase,
  DurableRunEvent,
  EventCursor,
  EventId,
  InteractionRecord,
  JsonObject,
  JsonValue,
  Message,
  MessageContent,
  QueuedRunFailure,
  RunFailure,
  ToolResultRecord,
  UserContent,
  UserMessage,
  WithdrawnUserInput,
} from "../runtime-events";
import {
  assertEntryPhases,
  assertToolExecutionResult,
  isAssistantMessage,
  normalizeUserInput,
} from "./contracts";
import type {
  AgentDeletionRequest,
  AgentId,
  AgentRecord,
  ConfigPutResult,
  ConfigResolution,
  ConfigToken,
  ConsumerRegistration,
  ContextCandidate,
  ContextCompactionRecord,
  ContextStatus,
  DurableStore,
  EntryPhaseSpec,
  ExecutionCheckpoint,
  ExecutionId,
  ExecutionToken,
  HistorySeed,
  InteractionRaise,
  MessageId,
  MessageRevisionResult,
  Outcome,
  OwnedStore,
  OwnerLease,
  OwnerToken,
  RetentionResult,
  RunClaim,
  RunId,
  RunRecord,
  RunSnapshot,
  RunState,
  ToolBatchCommit,
  ToolCallId,
  ToolCallReservation,
  ToolCallSnapshot,
  ToolCommit,
  UserInput,
} from "./contracts";
import type { AgentConfiguration, ConfigurationSnapshot } from "./configuration-snapshot";
import { configurationSnapshotDigest } from "./configuration-snapshot";
import { RuntimeError } from "./errors";
import { assertJsonValue, assertUtf8ByteLimit, canonicalJson } from "./json";
import {
  canonicalStartRunRequest,
  createIdempotencyScope,
  encodeIdempotencyScope,
  TOOL_VALUE_JSON_BYTES,
} from "./idempotency";
import { mergeToolCall } from "./tool-call-merge";

export type Mutable<T> = { -readonly [Key in keyof T]: T[Key] };
export type StoredAgent = Mutable<AgentRecord>;
export type StoredRun = Mutable<RunRecord>;
export type StoredOwner = Mutable<OwnerLease>;
export type StoredToolCall = Mutable<ToolCallSnapshot>;

export type IdempotencyReceipt = {
  payload: string;
  result: unknown;
};

export type OwnerState = {
  lease?: StoredOwner;
  epoch: number;
  releasedEpoch?: number;
};

export type EventDraft =
  | {
      kind: "run_state_changed";
      runId: RunId;
      runRevision: number;
      from: RunState | null;
      to: RunState;
      prompt?: AssistantMessage;
      outcome?: Outcome;
      output?: AssistantMessage;
      failure?: RunFailure;
      reason?: string;
      interactions?: readonly RunInteraction[];
      answers?: Readonly<Record<string, JsonValue>>;
    }
  | {
      kind: "message_committed";
      runId: RunId;
      runRevision: number;
      message: Message;
    }
  | {
      kind: "message_revised";
      runId: RunId;
      runRevision: number;
      message: UserMessage;
      previousRevision: number;
      invalidatedRunIds: readonly RunId[];
      targetRunId: RunId;
      cutoffSequenceWithinRun: number;
    }
  | {
      kind: "tool_state_changed";
      runId: RunId;
      runRevision: number;
      transition: { from: ToolCallStatus | null; to: ToolCallStatus };
      toolCall: StoredToolCall;
    }
  | {
      kind: "phase_entered";
      runId: RunId;
      runRevision: number;
      executionId: ExecutionId;
      phaseId: string;
      visit: number;
    };

export interface StoreRepository {
  withWrite<T>(fn: () => T): T;
  withRead<T>(fn: () => T): T;

  incarnation(): string;
  retentionFloor(): number;
  setRetentionFloor(floor: number): void;
  getOwnerState(): OwnerState;
  setOwnerState(state: OwnerState): void;

  getAgent(agentId: AgentId): StoredAgent | undefined;
  getAgentSequence(agentId: AgentId): number;
  listAgents(): StoredAgent[];
  upsertAgent(agent: StoredAgent, nextSequence: number): void;
  deleteAgent(agentId: AgentId): void;

  getRun(runId: RunId): StoredRun | undefined;
  listRuns(filter?: { agentId?: AgentId; states?: readonly RunState[] }): StoredRun[];
  findWaitingRun(agentId: AgentId): StoredRun | undefined;
  upsertRun(run: StoredRun): void;
  deleteRuns(runIds: readonly RunId[]): void;
  deleteRunsForAgent(agentId: AgentId): void;

  listMessagesForRun(runId: RunId): Message[];
  listMessagesForAgent(agentId: AgentId): Message[];
  listAllMessages(): Message[];
  hasMessage(messageId: MessageId): boolean;
  getMessage(messageId: MessageId): Message | undefined;
  nextMessageSequence(runId: RunId): number;
  upsertMessage(message: Message): void;
  deleteMessages(messageIds: readonly MessageId[]): void;
  deleteMessagesForAgent(agentId: AgentId): void;

  getToolCall(toolCallId: ToolCallId): StoredToolCall | undefined;
  listToolCallsForRun(runId: RunId): StoredToolCall[];
  listToolCallsForAgent(agentId: AgentId): StoredToolCall[];
  listAllToolCalls(): StoredToolCall[];
  upsertToolCall(toolCall: StoredToolCall): void;
  deleteToolCallsForRuns(runIds: readonly RunId[]): void;
  deleteToolCallsForAgent(agentId: AgentId): void;

  eventSequence(): number;
  appendEvent(run: Pick<RunRecord, "agentId" | "id" | "metadata">, runRevision: number, draft: EventDraft): DurableRunEvent;
  listEvents(afterSequence?: number): DurableRunEvent[];
  lastEventCursorForRun(runId: RunId): EventCursor | undefined;
  deleteEventsThrough(sequence: number): number;
  deleteEventsForAgent(agentId: AgentId): void;

  listConsumerCheckpoints(): [string, EventCursor][];
  getConsumerCheckpoint(consumerId: string): EventCursor | undefined;
  upsertConsumerCheckpoint(consumerId: string, cursor: EventCursor): void;
  deleteConsumerCheckpoints(consumerIds: readonly string[]): void;

  getIdempotency(key: string): IdempotencyReceipt | undefined;
  putIdempotency(key: string, receipt: IdempotencyReceipt): void;
  deleteIdempotencyForAgent(agentId: AgentId, runIds: ReadonlySet<RunId>): void;

  getOperationReceipt(key: string): IdempotencyReceipt | undefined;
  putOperationReceipt(key: string, receipt: IdempotencyReceipt): void;
  deleteOperationReceipt(key: string): void;
  listOperationReceipts(): [string, IdempotencyReceipt][];

  getHistorySeed(agentId: AgentId): readonly Message[];
  putHistorySeed(agentId: AgentId, messages: readonly Message[]): void;
  deleteHistorySeed(agentId: AgentId): void;

  getContextCompaction(agentId: AgentId): ContextCompactionRecord | undefined;
  upsertContextCompaction(record: ContextCompactionRecord): void;
  deleteContextCompaction(agentId: AgentId): void;

  putConfigSnapshot(input: {
    agentId: AgentId;
    config: AgentConfiguration | ConfigurationSnapshot;
    operationId: string;
  }): ConfigPutResult;
  resolveConfigSnapshot(agentId: AgentId, token: ConfigToken): ConfigResolution;
  deleteConfigForAgent(agentId: AgentId): void;

  contextArchiveDir?(agentId: AgentId): string;
  ensureAgentArchive?(agentId: AgentId): void;
  deleteContextArchive?(agentId: AgentId): void;
  afterCompact?(): void;
}

const RETENTION_BLOCKING_TOOL_STATES: readonly string[] = ["pending", "in_progress"];
const TERMINAL_RECEIPT_PREFIXES = new Set([
  "queued_failure",
  "phase_entered",
  "input_required",
  "interaction_raise",
  "interaction_answer",
  "outcome",
  "cancel",
]);

export function clone<T>(value: T): T {
  return structuredClone(value);
}

export function assertLeaseDuration(leaseMs: number): void {
  if (!Number.isFinite(leaseMs) || leaseMs <= 0) throw new TypeError("leaseMs must be a positive finite number");
}

export function assertOwnerId(ownerId: string): void {
  if (typeof ownerId !== "string" || ownerId.length === 0) throw new TypeError("ownerId must be non-empty");
}

export function isLeaseActive(lease: Pick<OwnerLease, "expiresAt"> | undefined | null, now = Date.now()): boolean {
  return Boolean(lease && Date.parse(lease.expiresAt) > now);
}

export function assertOwner(
  lease: OwnerLease,
  actual: OwnerLease | undefined,
  options: { requireLive?: boolean; now?: number } = {},
): void {
  const { requireLive = true, now = Date.now() } = options;
  if (!actual || actual.token !== lease.token || actual.epoch !== lease.epoch || actual.ownerId !== lease.ownerId) {
    throw new RuntimeError("runtime_ownership_lost", {
      reason: actual ? "epoch_advanced" : "released",
      expectedEpoch: lease.epoch,
      actualEpoch: actual?.epoch ?? lease.epoch,
      ...(actual ? { expiresAt: actual.expiresAt } : {}),
    });
  }
  if (requireLive && !isLeaseActive(actual, now)) {
    throw new RuntimeError("runtime_ownership_lost", {
      reason: "expired",
      expectedEpoch: lease.epoch,
      actualEpoch: actual.epoch,
      expiresAt: actual.expiresAt,
    });
  }
}

export function computeNextOwnerLease(input: {
  incarnation: string;
  ownerId: string;
  epoch: number;
  leaseMs: number;
  now?: number;
}): StoredOwner {
  const now = input.now ?? Date.now();
  return {
    ownerId: input.ownerId,
    token: `${input.incarnation}:${input.epoch}:${input.ownerId}` as OwnerToken,
    epoch: input.epoch,
    expiresAt: new Date(now + input.leaseMs).toISOString(),
  };
}

export function userInputContent(input: UserInput): UserContent {
  return typeof input === "string" ? input : input.content;
}

export function hasUserInput(input: UserInput): boolean {
  return userInputContent(input).length > 0;
}

export function userInputMetadata(input: UserInput): JsonObject | undefined {
  return typeof input === "string" ? undefined : input.metadata;
}

export function targetInput(input: UserInput, metadata: JsonObject | undefined): UserInput {
  const content = typeof input === "string" ? input : input.content;
  return metadata === undefined ? { content } : { content, metadata: clone(metadata) };
}

export function userInputReplyText(input: UserInput): string {
  return typeof input === "string"
    ? input
    : typeof input.content === "string"
      ? input.content
      : input.content.map((part) => (part.type === "text" ? part.text : "")).join(" ");
}

export function isControlMetadata(metadata?: JsonObject): boolean {
  const rowan = metadata?.rowan;
  return typeof rowan === "object"
    && rowan !== null
    && typeof (rowan as { kind?: unknown }).kind === "string"
    && (rowan as { kind: string }).kind.length > 0;
}

export function isControlRun(run: Pick<RunRecord, "metadata">): boolean {
  return isControlMetadata(run.metadata);
}

export function assertRunRevision(run: Pick<RunRecord, "id" | "revision" | "state">, expected: number): void {
  if (run.revision !== expected) {
    throw new RuntimeError("run_state_conflict", { runId: run.id, expected: [run.state], actual: run.state });
  }
}

export function assertRunExecution(
  run: Pick<StoredRun, "id" | "state" | "execution">,
  execution: ExecutionToken,
  actualEpoch: number,
): void {
  if (
    (run.state !== "running" && run.state !== "input_required")
    || !run.execution
    || run.execution.executionId !== execution.executionId
    || run.execution.ownerEpoch !== execution.ownerEpoch
  ) {
    throw new RuntimeError("runtime_ownership_lost", {
      reason: "epoch_advanced",
      expectedEpoch: execution.ownerEpoch,
      actualEpoch,
    });
  }
}

function assertRunState(run: Pick<RunRecord, "id" | "state">, expected: readonly RunState[]): void {
  if (!expected.includes(run.state)) {
    throw new RuntimeError("run_state_conflict", { runId: run.id, expected, actual: run.state });
  }
}

function assertNoOpenTools(
  run: Pick<RunRecord, "id" | "state">,
  toolCalls: readonly StoredToolCall[],
  allowedPendingToolCallIds: readonly ToolCallId[] = [],
): void {
  const allowed = new Set(allowedPendingToolCallIds);
  const hasOpen = toolCalls.some((tc) => tc.runId === run.id
    && (tc.status === "in_progress" || tc.state === "in_progress"
      || ((tc.status === "pending" || tc.state === "pending") && !allowed.has(tc.id))));
  if (hasOpen) {
    throw new RuntimeError("run_state_conflict", { runId: run.id, expected: ["running"], actual: run.state });
  }
}

export function isOperationReceiptForRun(key: string, runId: RunId, result?: unknown): boolean {
  if (
    key.includes(`:${runId}:`)
    || key.endsWith(`:${runId}`)
    || key.startsWith(`phase_output:${runId}`)
    || key.startsWith(`tool_reserve_batch:${runId}`)
  ) {
    return true;
  }
  return typeof result === "object"
    && result !== null
    && "replacementRun" in result
    && typeof result.replacementRun === "object"
    && result.replacementRun !== null
    && "id" in result.replacementRun
    && result.replacementRun.id === runId;
}

export function inferRunIdForReceipt(
  key: string,
  payload: string,
  isKnownRun: (runId: RunId) => boolean,
): RunId | undefined {
  const parts = key.split(":");
  if (TERMINAL_RECEIPT_PREFIXES.has(parts[0]!) && parts[1]) {
    return parts[1] as RunId;
  }
  const match = payload.match(/^\[\s*"([^"]+)"/);
  if (match && match[1]) {
    const candidate = match[1] as RunId;
    if (isKnownRun(candidate) || candidate.startsWith("run_") || candidate.startsWith("run-")) {
      return candidate;
    }
  }
  return undefined;
}

export function messageContentText(content: unknown): string {
  if (!content) return "";
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part: any) => {
    if (part && typeof part === "object") {
      if (part.type === "text") return part.text ?? "";
      if (part.type === "thinking") return part.thinking ?? "";
      if (part.type === "tool_use") return JSON.stringify(part.input);
      if (part.type === "tool_result") return JSON.stringify(part.result);
      if (part.type === "image") return `[image:${part.mimeType}]`;
    }
    return "";
  }).join("\n");
}

export function estimateMessageTokens(messages: readonly Message[]): number {
  let characters = 0;
  for (const message of messages) {
    if (message.role === "interaction") {
      characters += (message.prompt?.length ?? 0)
        + (message.answer !== undefined ? JSON.stringify(message.answer).length : 0)
        + (message.reply?.length ?? 0);
    } else {
      characters += messageContentText(message.content).length;
    }
    characters += 20;
  }
  return Math.ceil(characters / 4);
}

export function defaultToolCallContent(result: ToolResult): ToolCallContent[] {
  if ("content" in result && Array.isArray(result.content)) {
    return (result.content as readonly (ContentBlock | ToolCallContent)[]).map((block) => {
      if (typeof block === "object" && block !== null && "type" in block && (block.type === "content" || block.type === "diff" || block.type === "terminal")) {
        return block as ToolCallContent;
      }
      return { type: "content", content: block as ContentBlock };
    });
  }
  const content = (result as { content?: JsonValue }).content;
  if (typeof content === "string") return [{ type: "content", content: { type: "text", text: content } }];
  return [{ type: "content", content: { type: "text", text: JSON.stringify(content ?? null) } }];
}

export function digestToolEffects(toolCalls: readonly StoredToolCall[]): string {
  return createHash("sha256").update(canonicalJson(toolCalls as never)).digest("hex");
}

export function assertToolValue(value: JsonValue, argument: string): void {
  assertUtf8ByteLimit(canonicalJson(value), TOOL_VALUE_JSON_BYTES, argument);
}

export function remapSeedContent(
  content: MessageContent,
  toolIds: Map<ToolCallId, ToolCallId>,
): MessageContent {
  if (typeof content === "string") return content;
  return content.map((part) => {
    if (part.type !== "tool_result" && part.type !== "tool_use") return clone(part);
    const toolCallId = toolIds.get(part.toolCallId) ?? (createId("tool") as ToolCallId);
    toolIds.set(part.toolCallId, toolCallId);
    return part.type === "tool_result"
      ? { ...part, toolCallId, result: clone(part.result) }
      : { ...part, toolCallId };
  }) as MessageContent;
}

export function materializeHistorySeed(agentId: AgentId, source: readonly Message[]): readonly Message[] {
  const seedRunId = createId("seed") as RunId;
  const toolIds = new Map<ToolCallId, ToolCallId>();
  return source.map((message, sequenceWithinRun) => {
    if (message.role === "interaction") {
      return {
        ...clone(message),
        id: createId("msg") as MessageId,
        agentId,
        runId: seedRunId,
        sequenceWithinRun,
        createdAt: createTimestamp(),
      } as Message;
    }
    return {
      ...clone(message),
      id: createId("msg") as MessageId,
      agentId,
      runId: seedRunId,
      content: remapSeedContent(message.content, toolIds),
      messageRevision: message.messageRevision ?? 0,
      sequenceWithinRun,
      createdAt: createTimestamp(),
    } as Message;
  });
}

export function requestMessageContent(
  toolCalls: readonly StoredToolCall[],
  contentBlocks: readonly StreamBlock[] | undefined,
): Exclude<import("../runtime-events").AssistantContent, string>[number][] {
  const toolUse = (toolCall: StoredToolCall, signature?: string) => ({
    type: "tool_use" as const,
    toolCallId: toolCall.id,
    ...(toolCall.providerToolCallId !== undefined ? { providerToolCallId: toolCall.providerToolCallId } : {}),
    name: toolCall.name ?? toolCall.title ?? "tool",
    input: clone(toolCall.args !== undefined ? toolCall.args : (toolCall.rawInput !== undefined ? toolCall.rawInput : {})),
    ...(signature ? { signature } : {}),
  });
  if (!contentBlocks) return toolCalls.map((toolCall) => toolUse(toolCall));
  const reserved = new Map(toolCalls.map((toolCall) => [toolCall.providerToolCallId ?? toolCall.id, toolCall]));
  const parts: Exclude<import("../runtime-events").AssistantContent, string>[number][] = [];
  for (const block of contentBlocks) {
    if (block.type === "text") {
      parts.push({ type: "text", text: block.text });
    } else if (block.type === "thinking") {
      parts.push({ type: "thinking", thinking: block.thinking, ...(block.signature ? { signature: block.signature } : {}) });
    } else if (block.type === "tool_call") {
      const toolCall = reserved.get(block.id);
      if (toolCall) {
        reserved.delete(block.id);
        parts.push(toolUse(toolCall, block.signature));
      }
    }
  }
  for (const toolCall of reserved.values()) parts.push(toolUse(toolCall));
  return parts;
}

export function buildDurableEvent(
  base: DurableEventBase,
  draft: EventDraft,
): DurableRunEvent {
  switch (draft.kind) {
    case "run_state_changed":
      return {
        ...base,
        kind: "run_state_changed",
        from: draft.from,
        to: draft.to,
        ...(draft.to === "input_required"
          ? { interactions: clone(draft.interactions ?? []), answers: clone(draft.answers ?? {}) }
          : {}),
        ...(draft.to === "completed" && draft.outcome
          ? { outcome: draft.outcome, ...(draft.output ? { output: draft.output } : {}) }
          : {}),
        ...(draft.to === "failed" && draft.failure
          ? {
              failure: draft.failure as never,
              ...(draft.failure.withdrawnInput ? { withdrawnInput: draft.failure.withdrawnInput } : {}),
            }
          : {}),
        ...(draft.to === "cancelled" && draft.reason ? { reason: draft.reason } : {}),
      } as DurableRunEvent;
    case "message_committed":
      return { ...base, kind: "message_committed", message: draft.message };
    case "message_revised":
      return {
        ...base,
        kind: "message_revised",
        message: draft.message,
        previousRevision: draft.previousRevision,
        invalidatedRunIds: draft.invalidatedRunIds,
        targetRunId: draft.targetRunId,
        cutoffSequenceWithinRun: draft.cutoffSequenceWithinRun,
      };
    case "tool_state_changed": {
      const tc = draft.toolCall;
      const acpToolCall: AcpToolCall = {
        toolCallId: tc.toolCallId ?? tc.id,
        title: tc.title ?? tc.name ?? tc.toolCallId,
        kind: tc.kind ?? "other",
        status: tc.status ?? (tc.state as ToolCallStatus),
        ...(tc.content ? { content: clone(tc.content) } : {}),
        ...(tc.locations ? { locations: clone(tc.locations) } : {}),
        ...(tc.rawInput !== undefined ? { rawInput: clone(tc.rawInput) } : {}),
        ...(tc.rawOutput !== undefined ? { rawOutput: clone(tc.rawOutput) } : {}),
        ...(tc._meta ? { _meta: clone(tc._meta) } : {}),
      };
      return {
        ...base,
        kind: "tool_state_changed",
        transition: draft.transition,
        toolCall: acpToolCall,
        ...(tc.external ? { external: true } : {}),
        ...(tc.contentIndex === undefined ? {} : { contentIndex: tc.contentIndex }),
      } as DurableRunEvent;
    }
    case "phase_entered":
      return {
        ...base,
        kind: "phase_entered",
        executionId: draft.executionId,
        phaseId: draft.phaseId,
        visit: draft.visit,
      };
  }
}

export function buildEventBase(input: {
  id: EventId;
  cursor: EventCursor;
  createdAt: string;
  run: Pick<RunRecord, "agentId" | "id" | "metadata">;
  runRevision: number;
}): DurableEventBase {
  return {
    id: input.id,
    schemaVersion: 1,
    cursor: input.cursor,
    durability: "durable",
    agentId: input.run.agentId,
    runId: input.run.id,
    runRevision: input.runRevision,
    ...(input.run.metadata ? { metadata: clone(input.run.metadata) } : {}),
    createdAt: input.createdAt,
  };
}

export function parseEventCursor(cursor: EventCursor, incarnation: string): number {
  const [cursorIncarnation, sequence] = String(cursor).split(":");
  if (cursorIncarnation !== incarnation || !sequence || !/^\d+$/.test(sequence)) {
    throw new RuntimeError("invalid_cursor", { cursorType: "event", reason: "wrong_store" });
  }
  return Number(sequence);
}

function buildActiveHistory(input: {
  agentId: AgentId;
  seed?: readonly Message[];
  runs: readonly RunRecord[];
  messages: readonly Message[];
  beforeSequence: number;
}): readonly Message[] {
  return [
    ...(input.seed ?? []),
    ...input.runs
      .filter((run) => run.agentId === input.agentId && run.agentSequence <= input.beforeSequence)
      .sort((a, b) => a.agentSequence - b.agentSequence)
      .flatMap((run) => input.messages
        .filter((message) => message.runId === run.id)
        .sort((a, b) => a.sequenceWithinRun - b.sequenceWithinRun)),
  ].map((message) => ({ ...message, messageRevision: message.messageRevision ?? 0 }));
}

function buildInteractionRecord(
  run: Pick<RunRecord, "id" | "agentId">,
  interaction: RunInteraction,
  status: "answered" | "replied" | "cancelled",
  input: {
    answer?: JsonValue;
    reply?: string;
    answerMetadata?: JsonObject;
    configuration?: ContextConfiguration;
    sequenceWithinRun: number;
    now?: string;
  },
): InteractionRecord {
  return {
    id: interaction.id as unknown as MessageId,
    agentId: run.agentId,
    runId: run.id,
    role: "interaction",
    interactionId: interaction.id,
    kind: interaction.kind,
    prompt: interaction.prompt,
    phase: interaction.phase,
    status,
    ...(input.answer !== undefined ? { answer: clone(input.answer) } : {}),
    ...(input.reply !== undefined ? { reply: input.reply } : {}),
    ...(input.answerMetadata !== undefined ? { answerMetadata: clone(input.answerMetadata) } : {}),
    ...(input.configuration !== undefined ? { configuration: clone(input.configuration) } : {}),
    ...(interaction.toolCallId !== undefined ? { toolCallId: interaction.toolCallId as ToolCallId } : {}),
    ...(interaction.result !== undefined ? { result: clone(interaction.result) } : {}),
    sequenceWithinRun: input.sequenceWithinRun,
    createdAt: input.now ?? createTimestamp(),
  };
}

function mapCheckpointInteractions(run: StoredRun, updater: (request: RunInteraction) => RunInteraction): void {
  const stored = run.checkpoint?.state.interactions;
  if (!stored?.requests || !Array.isArray(stored.requests)) return;
  run.checkpoint = {
    ...run.checkpoint!,
    state: {
      ...run.checkpoint!.state,
      interactions: {
        ...stored,
        requests: stored.requests.map(updater),
      },
    },
  };
}

function assertToolCallReservations(calls: readonly ToolCallReservation[]): void {
  if (calls.length === 0) throw new TypeError("calls must be non-empty");
  const providerIds = new Set<string>();
  const durableIds = new Set<ToolCallId>();
  for (const call of calls) {
    if (call.providerToolCallId.trim().length === 0) throw new TypeError("providerToolCallId must be non-empty");
    if (providerIds.has(call.providerToolCallId)) throw new TypeError("Tool provider IDs must be unique within one response");
    providerIds.add(call.providerToolCallId);
    assertToolValue(call.args, "tool.args");
    if (call.toolCallId !== undefined) {
      if (durableIds.has(call.toolCallId)) throw new TypeError("Tool Call IDs must be unique within one response");
      durableIds.add(call.toolCallId);
    }
  }
}

function assertToolResultForCommit(input: {
  result: ToolResult;
  state: "completed" | "failed" | "indeterminate";
  reason?: string;
}): void {
  assertToolExecutionResult(input.result);
  assertToolValue(input.result, "tool.result");
  const succeeded = "ok" in input.result ? input.result.ok : !input.result.isError;
  if (input.state === "completed" && !succeeded) throw new TypeError("completed ToolCall requires a successful result");
  if (input.state !== "completed" && succeeded) throw new TypeError(`${input.state} ToolCall requires a failed result`);
  if (input.state === "indeterminate" && (!input.reason || input.reason.trim().length === 0)) {
    throw new TypeError("indeterminate ToolCall requires a reason");
  }
}

function isOpenTool(tc: StoredToolCall): boolean {
  return tc.status === "pending" || tc.status === "in_progress"
    || tc.state === "pending" || tc.state === "in_progress";
}

function nextReadySequenceForRuns(runs: readonly RunRecord[], agentId: AgentId): number {
  let next = 0;
  for (const run of runs) {
    if (run.agentId !== agentId) continue;
    if (Number.isSafeInteger(run.readySequence) && run.readySequence >= 0) {
      next = Math.max(next, run.readySequence + 1);
    }
  }
  return next;
}

/**
 * Single domain core for all DurableStore implementations.
 * Repositories supply only synchronous entity CRUD and transaction boundaries.
 */
export class DurableStoreCore implements DurableStore {
  constructor(
    readonly repo: StoreRepository,
    private readonly beforeOpenOwner?: () => void,
    private readonly checkOpen?: () => void,
  ) {}

  async openOwner(input: { ownerId: string; leaseMs: number }): Promise<OwnedStore> {
    this.checkOpen?.();
    assertOwnerId(input.ownerId);
    assertLeaseDuration(input.leaseMs);
    this.beforeOpenOwner?.();
    const lease = this.repo.withWrite(() => {
      const incarnation = this.repo.incarnation();
      const state = this.repo.getOwnerState();
      const now = Date.now();
      if (state.lease && isLeaseActive(state.lease, now)) {
        if (state.lease.ownerId !== input.ownerId) {
          throw new RuntimeError("runtime_already_owned", {
            expiresAt: state.lease.expiresAt,
            retryAfterMs: Math.max(1, Date.parse(state.lease.expiresAt) - now),
          });
        }
        const renewed = computeNextOwnerLease({
          incarnation,
          ownerId: input.ownerId,
          epoch: state.epoch,
          leaseMs: input.leaseMs,
          now,
        });
        this.repo.setOwnerState({ ...state, lease: renewed });
        return renewed;
      }
      const previousEpoch = state.epoch;
      const epoch = previousEpoch + 1;
      const nextLease = computeNextOwnerLease({
        incarnation,
        ownerId: input.ownerId,
        epoch,
        leaseMs: input.leaseMs,
        now,
      });
      this.repo.setOwnerState({ lease: nextLease, epoch, releasedEpoch: state.releasedEpoch });
      if (previousEpoch > 0) {
        this.interruptRunsForOwner(previousEpoch, "The previous Runtime owner expired or closed.");
      }
      this.dropSettledClaimReceipts();
      this.compactTerminalReceipts();
      return nextLease;
    });
    return new OwnedStoreHandle(this, clone(lease));
  }

  interruptOwner(ownerEpoch: number, message = "The previous Runtime owner expired or closed."): void {
    this.checkOpen?.();
    this.repo.withWrite(() => {
      const state = this.repo.getOwnerState();
      if (ownerEpoch > state.epoch) this.repo.setOwnerState({ ...state, epoch: ownerEpoch });
      this.interruptRunsForOwner(ownerEpoch, message);
    });
  }

  renewOwner(lease: OwnerLease, leaseMs: number): OwnerLease {
    this.checkOpen?.();
    assertOwnerId(lease.ownerId);
    assertLeaseDuration(leaseMs);
    return this.repo.withWrite(() => {
      const state = this.repo.getOwnerState();
      assertOwner(lease, state.lease, { requireLive: false });
      const renewed = computeNextOwnerLease({
        incarnation: this.repo.incarnation(),
        ownerId: state.lease!.ownerId,
        epoch: state.epoch,
        leaseMs,
      });
      this.repo.setOwnerState({ ...state, lease: renewed });
      return clone(renewed);
    });
  }

  sealAndReleaseOwner(lease: OwnerLease): void {
    this.checkOpen?.();
    this.repo.withWrite(() => {
      const state = this.repo.getOwnerState();
      if (!state.lease && state.releasedEpoch === lease.epoch) return;
      assertOwner(lease, state.lease, { requireLive: false });
      this.interruptRunsForOwner(lease.epoch, "The Runtime owner was sealed.");
      this.repo.setOwnerState({ epoch: state.epoch, releasedEpoch: lease.epoch });
    });
  }

  // --- Shared helpers ---

  private withWrite<T>(lease: OwnerLease, fn: () => T): T {
    this.checkOpen?.();
    return this.repo.withWrite(() => {
      assertOwner(lease, this.repo.getOwnerState().lease);
      return fn();
    });
  }

  private withRead<T>(lease: OwnerLease, fn: () => T): T {
    this.checkOpen?.();
    return this.repo.withRead(() => {
      assertOwner(lease, this.repo.getOwnerState().lease);
      return fn();
    });
  }

  private requireAgent(agentId: AgentId): StoredAgent {
    const agent = this.repo.getAgent(agentId);
    if (!agent) throw new RuntimeError("agent_not_found", { agentId });
    return agent;
  }

  private requireRun(runId: RunId): StoredRun {
    const run = this.repo.getRun(runId);
    if (!run) throw new RuntimeError("run_not_found", { runId });
    return run;
  }

  private nextReady(agentId: AgentId): number {
    return nextReadySequenceForRuns(this.repo.listRuns({ agentId }), agentId);
  }

  private replayIdempotency(scope: readonly string[], payload: string): unknown | undefined {
    const key = encodeIdempotencyScope(this.repo.incarnation(), scope as never);
    const receipt = this.repo.getIdempotency(key);
    if (!receipt) return undefined;
    if (receipt.payload !== payload) {
      throw new RuntimeError("idempotency_conflict", {
        scope: scope[0] as "create_agent" | "update_agent_config" | "start_run",
        idempotencyKey: scope.at(-1)!,
      });
    }
    return clone(receipt.result);
  }

  private writeIdempotency(scope: readonly string[], payload: string, result: unknown): void {
    const key = encodeIdempotencyScope(this.repo.incarnation(), scope as never);
    this.repo.putIdempotency(key, { payload, result: clone(result) });
  }

  private replayOperation(key: string, payload: string): unknown | undefined {
    const receipt = this.repo.getOperationReceipt(key);
    if (!receipt) return undefined;
    if (receipt.payload !== payload) {
      throw new Error(`Idempotency payload conflict for ${key}.`);
    }
    return clone(receipt.result);
  }

  private writeOperationReceipt(key: string, payload: string, result: unknown): void {
    this.repo.putOperationReceipt(key, { payload, result: clone(result) });
  }

  private dropClaimReceipt(execution: ExecutionToken | undefined): void {
    if (execution) this.repo.deleteOperationReceipt(`claim:${execution.executionId}`);
  }

  private dropRunOperationReceipts(runId: RunId): void {
    for (const [key, receipt] of this.repo.listOperationReceipts()) {
      if (isOperationReceiptForRun(key, runId, receipt.result)) {
        this.repo.deleteOperationReceipt(key);
      }
    }
  }

  private dropSettledClaimReceipts(): void {
    const liveExecutions = new Set<string>();
    for (const run of this.repo.listRuns()) {
      if ((run.state === "running" || run.state === "input_required") && run.execution) {
        liveExecutions.add(String(run.execution.executionId));
      }
    }
    for (const [key] of this.repo.listOperationReceipts()) {
      if (key.startsWith("claim:") && !liveExecutions.has(key.slice("claim:".length))) {
        this.repo.deleteOperationReceipt(key);
      }
    }
  }

  private compactTerminalReceipts(): void {
    const isKnownRun = (runId: RunId) => this.repo.getRun(runId) !== undefined;
    for (const [key, receipt] of this.repo.listOperationReceipts()) {
      const runId = inferRunIdForReceipt(key, receipt.payload, isKnownRun);
      if (!runId) continue;
      const run = this.repo.getRun(runId);
      if (run && !isTerminalRunState(run.state)) continue;
      this.repo.deleteOperationReceipt(key);
    }
  }

  private interruptToolCall(run: StoredRun, toolCall: StoredToolCall, reason: string, sequence: number): StoredToolCall {
    const result: ToolResult = { ok: false, content: null, error: reason };
    const durableResult: ToolResultRecord = { toolCallId: toolCall.id, toolName: toolCall.name ?? toolCall.title, ...result };
    const message: Message = {
      id: createId("msg") as MessageId,
      agentId: run.agentId,
      runId: run.id,
      role: "tool",
      content: [{ type: "tool_result", toolCallId: toolCall.id, providerToolCallId: toolCall.providerToolCallId, result: clone(result) }],
      sequenceWithinRun: sequence,
      createdAt: createTimestamp(),
    };
    const from = (toolCall.status ?? toolCall.state ?? "in_progress") as ToolCallStatus;
    const nextTc: StoredToolCall = {
      ...clone(toolCall),
      status: "failed",
      state: "failed",
      result: durableResult,
      resultMessageId: message.id,
      reason,
      updatedAt: message.createdAt,
    };
    run.revision += 1;
    run.updatedAt = message.createdAt;
    this.repo.upsertMessage(message);
    this.repo.upsertToolCall(nextTc);
    this.repo.appendEvent(run, run.revision, {
      kind: "tool_state_changed",
      runId: run.id,
      runRevision: run.revision,
      transition: { from, to: "failed" },
      toolCall: nextTc,
    });
    this.repo.appendEvent(run, run.revision, {
      kind: "message_committed",
      runId: run.id,
      runRevision: run.revision,
      message,
    });
    return nextTc;
  }

  private cancelOpenInteractions(run: StoredRun, baseSequence: number): number {
    const open = run.openInteractions ?? [];
    if (open.length === 0) return baseSequence;
    let sequence = baseSequence;
    for (const interaction of open) {
      const record = buildInteractionRecord(run, interaction, "cancelled", { sequenceWithinRun: sequence++ });
      this.repo.upsertMessage(record);
      this.repo.appendEvent(run, run.revision, { kind: "message_committed", runId: run.id, runRevision: run.revision, message: record });
    }
    const cancelled = new Set(open.map(({ id }) => id));
    mapCheckpointInteractions(run, (request) =>
      cancelled.has(request.id) ? { ...request, status: "cancelled" as const } : request,
    );
    delete run.openInteractions;
    delete run.interactionAnswers;
    return sequence;
  }

  private interruptRunsForOwner(ownerEpoch: number, message: string): void {
    for (const existing of this.repo.listRuns()) {
      if (!existing.execution || existing.execution.ownerEpoch > ownerEpoch) continue;
      if (existing.state !== "running" && existing.state !== "input_required") continue;
      const run = clone(existing);
      const from = run.state;
      const execution = run.execution!;
      const activeToolCalls = this.repo.listToolCallsForRun(run.id)
        .filter((tc) => tc.executionId === execution.executionId && isOpenTool(tc));
      const indeterminateIds: ToolCallId[] = [];
      let sequence = this.repo.nextMessageSequence(run.id);
      for (const tc of activeToolCalls) {
        if (tc.status === "in_progress" || tc.state === "in_progress") indeterminateIds.push(tc.id);
        this.interruptToolCall(run, tc, message, sequence++);
      }
      this.cancelOpenInteractions(run, sequence);
      const failure: RunFailure = indeterminateIds.length > 0
        ? { code: "tool_indeterminate", message, toolCallIds: indeterminateIds as [ToolCallId, ...ToolCallId[]] }
        : { code: "runtime_interrupted", message, ownerEpoch };
      run.state = "failed";
      run.failure = failure;
      delete run.execution;
      run.revision += 1;
      run.updatedAt = createTimestamp();
      this.repo.upsertRun(run);
      this.repo.appendEvent(run, run.revision, {
        kind: "run_state_changed",
        runId: run.id,
        runRevision: run.revision,
        from,
        to: "failed",
        failure,
      });
      this.dropClaimReceipt(execution);
      this.dropRunOperationReceipts(run.id);
    }
  }

  // --- Agent & Config Operations ---

  createAgentWithConfiguration(
    lease: OwnerLease,
    input: {
      idempotencyKey: string;
      agentId?: AgentId;
      metadata?: JsonObject;
      parentAgentId?: AgentId;
      configuration?: AgentConfiguration | ConfigurationSnapshot;
      configToken?: ConfigToken;
      configIdentity?: string;
      configOperationId?: string;
      historySeed?: HistorySeed;
    },
  ): AgentRecord {
    return this.withWrite(lease, () => {
      const scope = createIdempotencyScope("create_agent", input.idempotencyKey);
      const configIdentity = input.configIdentity ?? input.configuration?.identity;
      const configDigest = input.configuration === undefined ? undefined : configurationSnapshotDigest(input.configuration);
      const payload = canonicalJson({
        ...(input.agentId === undefined ? {} : { agentId: input.agentId }),
        ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
        ...(input.parentAgentId === undefined ? {} : { parentAgentId: input.parentAgentId }),
        ...(configIdentity === undefined ? {} : { configIdentity }),
        ...(configDigest === undefined ? {} : { configDigest }),
        ...(input.configToken === undefined ? {} : { configToken: input.configToken }),
        ...(input.historySeed === undefined ? {} : { historySeed: input.historySeed }),
      } as never);
      const replay = this.replayIdempotency(scope, payload);
      if (replay !== undefined) return replay as AgentRecord;
      if (input.parentAgentId !== undefined) this.requireAgent(input.parentAgentId);
      const now = createTimestamp();
      const agentId = input.agentId ?? (createId("agt") as AgentId);
      if (this.repo.getAgent(agentId)) {
        throw new RuntimeError("idempotency_conflict", { scope: "create_agent", idempotencyKey: input.idempotencyKey });
      }
      let configToken = input.configToken;
      if (input.configuration !== undefined && configToken === undefined) {
        if (!input.configOperationId) {
          throw new TypeError("configOperationId is required for an internal configuration snapshot.");
        }
        const stored = this.repo.putConfigSnapshot({
          agentId,
          config: input.configuration,
          operationId: input.configOperationId,
        });
        if (stored.kind !== "stored") {
          throw new RuntimeError("idempotency_conflict", { scope: "create_agent", idempotencyKey: input.idempotencyKey });
        }
        configToken = stored.token as ConfigToken;
      }
      const agent: StoredAgent = {
        id: agentId,
        ...(input.metadata ? { metadata: clone(input.metadata) } : {}),
        ...(input.parentAgentId === undefined ? {} : { parentAgentId: input.parentAgentId }),
        ...(configToken === undefined ? {} : { currentConfigToken: configToken }),
        ...(configIdentity === undefined ? {} : { currentConfigIdentity: configIdentity }),
        createdAt: now,
        activatedAt: now,
        updatedAt: now,
      };
      this.repo.upsertAgent(agent, 0);
      if (input.historySeed && input.historySeed.length > 0) {
        this.repo.putHistorySeed(agent.id, materializeHistorySeed(agent.id, input.historySeed));
      }
      this.writeIdempotency(scope, payload, agent);
      this.repo.ensureAgentArchive?.(agent.id);
      return clone(agent);
    });
  }

  updateAgentConfigToken(
    lease: OwnerLease,
    input: { agentId: AgentId; token: ConfigToken; configIdentity?: string; idempotencyKey: string },
  ): AgentRecord {
    return this.withWrite(lease, () => {
      const agent = this.requireAgent(input.agentId);
      const scope = createIdempotencyScope("update_agent_config", input.agentId, input.idempotencyKey);
      const payload = String(input.token);
      const replay = this.replayIdempotency(scope, payload);
      if (replay !== undefined) return replay as AgentRecord;
      const updated: StoredAgent = {
        ...clone(agent),
        currentConfigToken: input.token,
        ...(input.configIdentity === undefined ? {} : { currentConfigIdentity: input.configIdentity }),
        updatedAt: createTimestamp(),
      };
      this.repo.upsertAgent(updated, this.repo.getAgentSequence(input.agentId));
      this.writeIdempotency(scope, payload, updated);
      this.repo.ensureAgentArchive?.(input.agentId);
      return clone(updated);
    });
  }

  deleteAgent(lease: OwnerLease, input: AgentDeletionRequest): void {
    this.withWrite(lease, () => {
      if (input.confirmation !== "agent-delete-v1") {
        throw new TypeError("Agent deletion requires the agent-delete-v1 confirmation token");
      }
      this.requireAgent(input.agentId);
      const runs = this.repo.listRuns({ agentId: input.agentId });
      const expected = new Set(input.expectedRunIds.map(String));
      const actual = new Set(runs.map((run) => String(run.id)));
      if (expected.size !== actual.size || [...actual].some((id) => !expected.has(id))) {
        throw new RuntimeError("run_state_conflict", {
          runId: runs[0]?.id ?? input.expectedRunIds[0] ?? "unknown",
          expected: [],
          actual: "cancelled",
        });
      }
      const runIds = new Set(runs.map((run) => run.id));
      this.repo.deleteConfigForAgent(input.agentId);
      this.repo.deleteAgent(input.agentId);
      this.repo.deleteHistorySeed(input.agentId);
      this.repo.deleteContextCompaction(input.agentId);
      this.repo.deleteMessagesForAgent(input.agentId);
      this.repo.deleteToolCallsForAgent(input.agentId);
      this.repo.deleteEventsForAgent(input.agentId);
      this.repo.deleteRunsForAgent(input.agentId);
      this.repo.deleteIdempotencyForAgent(input.agentId, runIds);
      for (const [key, receipt] of this.repo.listOperationReceipts()) {
        if (
          key.includes(input.agentId)
          || [...runIds].some((runId) => isOperationReceiptForRun(key, runId, receipt.result))
        ) {
          this.repo.deleteOperationReceipt(key);
        }
      }
      this.repo.deleteContextArchive?.(input.agentId);
    });
  }

  // --- Context & History ---

  contextStatus(lease: OwnerLease, agentId: AgentId, contextWindow: number): ContextStatus {
    return this.withRead(lease, () => {
      if (!Number.isFinite(contextWindow) || contextWindow <= 0) {
        throw new TypeError("contextWindow must be a positive finite number");
      }
      this.requireAgent(agentId);
      const history = this.activeHistory(agentId, Number.MAX_SAFE_INTEGER);
      const record = this.repo.getContextCompaction(agentId);
      const tokens = estimateMessageTokens(history);
      const floored = Math.floor(contextWindow);
      return {
        tokens,
        contextWindow: floored,
        percent: Math.round((tokens / contextWindow) * 100),
        thresholdTokens: Math.max(0, floored - 16_384),
        estimated: true,
        ...(record?.coveredThrough ? { coveredThrough: clone(record.coveredThrough) } : {}),
      };
    });
  }

  contextMessages(lease: OwnerLease, agentId: AgentId, recentTokenBudget = 20_000): readonly Message[] {
    return this.withRead(lease, () => {
      if (!Number.isFinite(recentTokenBudget) || recentTokenBudget <= 0) {
        throw new TypeError("recentTokenBudget must be a positive finite number");
      }
      this.requireAgent(agentId);
      const history = this.activeHistory(agentId, Number.MAX_SAFE_INTEGER);
      const record = this.repo.getContextCompaction(agentId);
      if (!record) return clone(history);
      const coveredIndex = record.coveredThrough
        ? history.findIndex((m) => m.id === record.coveredThrough!.messageId)
        : -1;
      const suffix = coveredIndex >= 0 ? history.slice(coveredIndex + 1) : history;
      const recent: Message[] = [];
      let tokens = 0;
      for (let i = suffix.length - 1; i >= 0; i -= 1) {
        const message = suffix[i]!;
        const msgTokens = estimateMessageTokens([message]);
        if (recent.length > 0 && tokens + msgTokens > recentTokenBudget) break;
        recent.unshift(message);
        tokens += msgTokens;
      }
      const covered = record.coveredThrough
        ? history.find((m) => m.id === record.coveredThrough!.messageId)
        : undefined;
      const summary: Message = {
        id: `context-summary:${record.id}` as MessageId,
        agentId,
        runId: (covered?.runId ?? history.at(-1)?.runId ?? `context:${agentId}`) as RunId,
        role: "assistant",
        content: `[Context summary]\n\n${record.summary}`,
        sequenceWithinRun: covered?.sequenceWithinRun ?? 0,
        createdAt: record.createdAt,
        metadata: { kind: "context_summary", compactionId: record.id },
        ...(record.configuration === undefined ? {} : { configuration: { ...record.configuration, prefix: true as const } }),
      };
      return clone([summary, ...recent]);
    });
  }

  commitContextCompaction(lease: OwnerLease, record: ContextCompactionRecord): ContextCompactionRecord {
    return this.withWrite(lease, () => {
      if (record.id.trim().length === 0 || record.summary.trim().length === 0) {
        throw new TypeError("context compaction id and summary must be non-empty");
      }
      this.requireAgent(record.agentId);
      const next = clone(record);
      this.repo.upsertContextCompaction(next);
      return clone(next);
    });
  }

  private activeHistory(agentId: AgentId, beforeSequence: number): readonly Message[] {
    return buildActiveHistory({
      agentId,
      seed: this.repo.getHistorySeed(agentId),
      runs: this.repo.listRuns({ agentId }),
      messages: this.repo.listMessagesForAgent(agentId),
      beforeSequence,
    });
  }

  // --- Message Revision ---

  reviseMessage(
    lease: OwnerLease,
    input: {
      agentId: AgentId;
      messageId: MessageId;
      expectedMessageRevision: number;
      content: UserContent;
      operationId: string;
      effectDigestConfirmation?: string;
    },
  ): MessageRevisionResult {
    return this.withWrite(lease, () => {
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
      if (replay) return replay as MessageRevisionResult;

      const agent = this.requireAgent(input.agentId);
      const seed = this.repo.getHistorySeed(agent.id);
      const runs = this.repo.listRuns({ agentId: agent.id });
      const messages = this.repo.listMessagesForAgent(agent.id);
      const toolCalls = this.repo.listToolCallsForAgent(agent.id);
      const compaction = this.repo.getContextCompaction(agent.id);

      const original = messages.find(({ id }) => id === input.messageId)
        ?? seed.find(({ id }) => id === input.messageId);
      if (!original || original.agentId !== agent.id || original.role !== "user") {
        throw new RuntimeError("message_revision_conflict", {
          agentId: agent.id,
          messageId: input.messageId,
          expected: input.expectedMessageRevision,
          actual: -1,
        });
      }
      const history = buildActiveHistory({ agentId: agent.id, seed, runs, messages, beforeSequence: Number.MAX_SAFE_INTEGER });
      if (compaction?.coveredThrough) {
        const coveredIdx = history.findIndex((m) => m.id === compaction.coveredThrough!.messageId);
        const origIdx = history.findIndex((m) => m.id === original.id);
        if (coveredIdx >= 0 && origIdx >= 0 && origIdx <= coveredIdx) {
          throw new RuntimeError("message_history_compacted", { agentId: agent.id, messageId: original.id });
        }
      }
      const actualRevision = original.messageRevision ?? 0;
      if (actualRevision !== input.expectedMessageRevision) {
        throw new RuntimeError("message_revision_conflict", {
          agentId: agent.id,
          messageId: input.messageId,
          expected: input.expectedMessageRevision,
          actual: actualRevision,
        });
      }
      const targetRun = runs.find((r) => r.id === original.runId);
      const isSeedMessage = !targetRun && seed.some(({ id }) => id === original.id);
      if (!targetRun && !isSeedMessage) {
        throw new RuntimeError("message_revision_conflict", {
          agentId: agent.id,
          messageId: input.messageId,
          expected: input.expectedMessageRevision,
          actual: actualRevision,
        });
      }
      const targetSeq = targetRun?.agentSequence ?? -1;
      const affectedRuns = runs
        .filter((r) => r.agentSequence >= targetSeq)
        .sort((a, b) => a.agentSequence - b.agentSequence);
      const affectedRunIds = affectedRuns.map((r) => r.id);
      const affectedRunSet = new Set(affectedRunIds);
      const affectedTools = toolCalls
        .filter((tc) => affectedRunSet.has(tc.runId))
        .sort((a, b) => a.id.localeCompare(b.id));
      const effectDigest = affectedTools.length > 0 ? digestToolEffects(affectedTools) : undefined;
      if (effectDigest !== undefined && input.effectDigestConfirmation !== effectDigest) {
        throw new RuntimeError("tool_effect_confirmation_required", {
          agentId: agent.id,
          messageId: input.messageId,
          effectDigest,
          toolCallIds: affectedTools.map((tc) => tc.id),
        });
      }

      const timestamp = createTimestamp();
      const agentSequence = this.repo.getAgentSequence(agent.id);
      const replacementRun: StoredRun = {
        id: createId("run") as RunId,
        agentId: agent.id,
        agentSequence,
        readySequence: nextReadySequenceForRuns(runs, agent.id),
        revision: 0,
        state: "queued",
        input: targetInput(normalized, original.metadata),
        initialMessageId: original.id,
        ...((targetRun?.pinnedConfigToken ?? agent.currentConfigToken) === undefined
          ? {}
          : { pinnedConfigToken: targetRun?.pinnedConfigToken ?? agent.currentConfigToken }),
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      this.repo.upsertAgent(agent, agentSequence + 1);

      for (const existing of affectedRuns) {
        const run = clone(existing);
        const previousState = run.state;
        const priorExecution = run.execution;
        run.invalidatedBy = { messageId: original.id, messageRevision: actualRevision + 1 };
        let sequence = messages.filter((m) => m.runId === run.id).length;
        if (run.state === "running" || run.state === "queued" || run.state === "input_required") {
          if (run.state === "running") {
            const openTools = toolCalls.filter(
              (tc) => tc.runId === run.id && tc.executionId === priorExecution?.executionId && isOpenTool(tc),
            );
            for (const tc of openTools) {
              this.interruptToolCall(run, tc, "Run superseded by Message revision.", sequence++);
            }
          } else {
            delete run.openInteractions;
            delete run.interactionAnswers;
            delete run.checkpoint;
          }
          delete run.execution;
          run.state = "cancelled";
          run.cancellationReason = "Run superseded by Message revision.";
          run.revision += 1;
          run.updatedAt = timestamp;
          this.repo.upsertRun(run);
          this.repo.appendEvent(run, run.revision, {
            kind: "run_state_changed",
            runId: run.id,
            runRevision: run.revision,
            from: previousState,
            to: "cancelled",
            reason: run.cancellationReason,
          });
          if (priorExecution) this.dropClaimReceipt(priorExecution);
          if (previousState !== "cancelled") this.dropRunOperationReceipts(run.id);
        } else {
          run.revision += 1;
          run.updatedAt = timestamp;
          this.repo.upsertRun(run);
        }
      }

      const deletedMessageIds: MessageId[] = [];
      for (const message of messages) {
        if (!affectedRunSet.has(message.runId)) continue;
        if (message.runId !== original.runId || message.sequenceWithinRun > original.sequenceWithinRun) {
          deletedMessageIds.push(message.id);
        }
      }
      if (deletedMessageIds.length > 0) this.repo.deleteMessages([...new Set(deletedMessageIds)]);

      const revisedMessage: UserMessage & Readonly<{ messageRevision: number }> = {
        ...clone(original),
        runId: replacementRun.id,
        content: userInputContent(normalized),
        messageRevision: actualRevision + 1,
        sequenceWithinRun: 0,
        createdAt: timestamp,
      };
      const seedIndex = seed.findIndex(({ id }) => id === original.id);
      if (seedIndex >= 0) this.repo.putHistorySeed(agent.id, seed.slice(0, seedIndex));

      this.repo.upsertRun(replacementRun);
      this.repo.upsertMessage(revisedMessage);
      this.repo.appendEvent(replacementRun, replacementRun.revision, {
        kind: "run_state_changed",
        runId: replacementRun.id,
        runRevision: replacementRun.revision,
        from: null,
        to: "queued",
      });
      this.repo.appendEvent(replacementRun, replacementRun.revision, {
        kind: "message_revised",
        runId: replacementRun.id,
        runRevision: replacementRun.revision,
        message: revisedMessage,
        previousRevision: actualRevision,
        invalidatedRunIds: affectedRunIds,
        targetRunId: original.runId,
        cutoffSequenceWithinRun: original.sequenceWithinRun,
      });

      const result: MessageRevisionResult = {
        message: clone(revisedMessage),
        replacementRun: clone(replacementRun),
        invalidatedRunIds: affectedRunIds,
        affectedToolCallIds: affectedTools.map((tc) => tc.id),
        ...(effectDigest === undefined ? {} : { effectDigest }),
      };
      this.writeOperationReceipt(operationKey, operationPayload, result);
      return clone(result);
    });
  }

  // --- Run Lifecycle ---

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
      configuration?: ContextConfiguration;
      idempotencyKey: string;
    },
  ): RunRecord {
    return this.withWrite(lease, () => {
      const agent = this.requireAgent(input.agentId);
      if (input.phasePayload !== undefined && input.entryPhases !== undefined) {
        throw new TypeError("phasePayload and entryPhases are mutually exclusive");
      }
      const normalizedInput = normalizeUserInput(input.input);
      if (input.phasePayload !== undefined) assertJsonValue(input.phasePayload, "run.phasePayload");
      if (input.entryPhases !== undefined) assertEntryPhases(input.entryPhases, "run.entryPhases");
      const scope = createIdempotencyScope("start_run", input.agentId, input.idempotencyKey);
      const payload = canonicalStartRunRequest(normalizedInput, input.metadata, input.phasePayload, input.entryPhases, input.scope, input.cwd);
      const replay = this.replayIdempotency(scope, payload);
      if (replay) return replay as RunRecord;

      const waitingRun = isControlMetadata(input.metadata) ? undefined : this.repo.findWaitingRun(input.agentId);
      if (waitingRun) {
        const run = clone(waitingRun);
        let sequence = this.repo.nextMessageSequence(run.id);
        const atTurnBoundary = run.execution === undefined
          && (run.openInteractions ?? []).some((i) => i.kind === "user_input" && i.turnBoundary === true);
        const replyText = userInputReplyText(normalizedInput);
        const replyMetadata = userInputMetadata(normalizedInput);
        const openInteractions = run.openInteractions ?? [];
        for (const interaction of openInteractions) {
          const record = buildInteractionRecord(run, interaction, "replied", {
            reply: replyText,
            answerMetadata: replyMetadata,
            sequenceWithinRun: sequence++,
          });
          this.repo.upsertMessage(record);
          this.repo.appendEvent(run, run.revision, { kind: "message_committed", runId: run.id, runRevision: run.revision, message: record });
        }
        delete run.openInteractions;
        run.interactionAnswers = {
          ...(run.interactionAnswers ?? {}),
          ...Object.fromEntries(openInteractions.map(({ id }) => [id, { status: "replied", reply: replyText }])),
        };
        mapCheckpointInteractions(run, (request) => ({
          ...request,
          status: "replied" as const,
          reply: replyText,
          ...(replyMetadata ? { answerMetadata: clone(replyMetadata) } : {}),
        }));
        const now = createTimestamp();
        if (atTurnBoundary && input.pinnedConfigToken !== undefined) run.pinnedConfigToken = input.pinnedConfigToken;
        const message: Message = {
          id: createId("msg") as MessageId,
          agentId: run.agentId,
          runId: run.id,
          role: "user",
          content: userInputContent(normalizedInput),
          ...(replyMetadata ? { metadata: clone(replyMetadata) } : {}),
          ...(input.configuration === undefined || !atTurnBoundary ? {} : { configuration: clone(input.configuration) }),
          sequenceWithinRun: sequence++,
          createdAt: now,
        };
        this.repo.upsertMessage(message);
        this.repo.appendEvent(run, run.revision, { kind: "message_committed", runId: run.id, runRevision: run.revision, message });
        const held = run.execution !== undefined;
        if (!held) run.readySequence = this.nextReady(run.agentId);
        run.state = held ? "running" : "queued";
        run.revision += 1;
        run.updatedAt = now;
        this.repo.upsertRun(run);
        this.repo.appendEvent(run, run.revision, { kind: "run_state_changed", runId: run.id, runRevision: run.revision, from: "input_required", to: run.state });
        this.writeIdempotency(scope, payload, run);
        return clone(run);
      }

      const now = createTimestamp();
      const agentSequence = this.repo.getAgentSequence(input.agentId);
      const run: StoredRun = {
        id: createId("run") as RunId,
        agentId: input.agentId,
        agentSequence,
        readySequence: this.nextReady(input.agentId),
        revision: 0,
        state: "queued",
        input: clone(normalizedInput),
        ...(input.metadata !== undefined ? { metadata: clone(input.metadata) } : {}),
        ...(input.scope !== undefined ? { scope: clone(input.scope) } : {}),
        ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
        ...(input.phasePayload === undefined ? {} : { phasePayload: clone(input.phasePayload) }),
        ...(input.entryPhases === undefined ? {} : { entryPhases: clone(input.entryPhases) }),
        ...(input.pinnedConfigToken === undefined ? {} : { pinnedConfigToken: input.pinnedConfigToken }),
        createdAt: now,
        updatedAt: now,
      };
      this.repo.upsertAgent(agent, agentSequence + 1);
      this.repo.upsertRun(run);
      this.repo.appendEvent(run, run.revision, { kind: "run_state_changed", runId: run.id, runRevision: run.revision, from: null, to: "queued" });
      this.writeIdempotency(scope, payload, run);
      return clone(run);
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
      configuration?: ContextConfiguration;
      additionalContexts?: readonly ContextCandidate[];
    },
  ): RunClaim {
    return this.withWrite(lease, () => {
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
      if (replay) return replay as RunClaim;

      const existing = this.requireRun(input.runId);
      assertRunRevision(existing, input.expectedRevision);
      assertRunState(existing, ["queued"]);
      const agentRuns = this.repo.listRuns({ agentId: existing.agentId });
      if (!isControlRun(existing) && agentRuns.some((c) => c.id !== existing.id && c.agentSequence < existing.agentSequence && !isTerminalRunState(c.state))) {
        throw new RuntimeError("run_state_conflict", { runId: existing.id, expected: ["queued"], actual: existing.state });
      }
      if (agentRuns.some((c) => c.id !== existing.id && (c.state === "running" || (c.state === "input_required" && (c.execution !== undefined || !isControlRun(existing)))))) {
        throw new RuntimeError("run_state_conflict", { runId: existing.id, expected: ["queued"], actual: existing.state });
      }
      if (existing.pinnedConfigToken && input.configToken && existing.pinnedConfigToken !== input.configToken) {
        throw new RuntimeError("run_state_conflict", { runId: existing.id, expected: ["queued"], actual: existing.state });
      }

      const run = clone(existing);
      const execution: ExecutionToken = { runId: existing.id, executionId, ownerEpoch: this.repo.getOwnerState().epoch };
      if (!run.pinnedConfigToken && input.configToken) run.pinnedConfigToken = input.configToken;
      const now = createTimestamp();
      let initialMessage: Message | undefined;
      if (!run.checkpoint && !run.initialMessageId && (!isControlRun(run) || hasUserInput(run.input))) {
        const userInput = normalizeUserInput(run.input);
        const metadata = userInputMetadata(userInput);
        const turnContexts = input.additionalContexts ?? [];
        initialMessage = {
          id: input.messageId ?? (createId("msg") as MessageId),
          agentId: run.agentId,
          runId: run.id,
          role: "user",
          content: userInputContent(userInput),
          ...(metadata ? { metadata: clone(metadata) } : {}),
          ...(turnContexts.length > 0 ? { contexts: clone(turnContexts) } : {}),
          ...(input.configuration === undefined ? {} : { configuration: clone(input.configuration) }),
          sequenceWithinRun: this.repo.nextMessageSequence(run.id),
          createdAt: now,
        };
        this.repo.upsertMessage(initialMessage);
      }
      run.state = "running";
      run.execution = clone(execution);
      run.revision += 1;
      run.updatedAt = now;
      this.repo.upsertRun(run);
      if (initialMessage) {
        this.repo.appendEvent(run, run.revision, { kind: "message_committed", runId: run.id, runRevision: run.revision, message: initialMessage });
      }
      this.repo.appendEvent(run, run.revision, { kind: "run_state_changed", runId: run.id, runRevision: run.revision, from: "queued", to: "running" });

      const claim: RunClaim = {
        run: clone(run),
        execution: clone(execution),
        history: clone(this.activeHistory(run.agentId, run.agentSequence)),
      };
      this.writeOperationReceipt(operationKey, operationPayload, claim);
      return clone(claim);
    });
  }

  failQueuedRun(
    lease: OwnerLease,
    input: { runId: RunId; expectedRevision: number; failure: QueuedRunFailure },
  ): RunRecord {
    return this.withWrite(lease, () => {
      const operationKey = `queued_failure:${input.runId}:${input.expectedRevision}:${input.failure.code}`;
      const operationPayload = canonicalJson(input.failure as never);
      const replay = this.replayOperation(operationKey, operationPayload);
      if (replay) return replay as RunRecord;

      const existing = this.requireRun(input.runId);
      assertRunRevision(existing, input.expectedRevision);
      assertRunState(existing, ["queued"]);
      const run = clone(existing);
      run.state = "failed";
      run.failure = clone(input.failure);
      run.revision += 1;
      run.updatedAt = createTimestamp();
      this.repo.upsertRun(run);
      this.repo.appendEvent(run, run.revision, {
        kind: "run_state_changed",
        runId: run.id,
        runRevision: run.revision,
        from: "queued",
        to: "failed",
        failure: clone(input.failure),
      });
      this.writeOperationReceipt(operationKey, operationPayload, run);
      this.dropRunOperationReceipts(run.id);
      return clone(run);
    });
  }

  commitPhaseEntered(
    lease: OwnerLease,
    input: { runId: RunId; execution: ExecutionToken; expectedRevision: number; phaseId: string; visit: number },
  ): RunRecord {
    return this.withWrite(lease, () => {
      if (input.phaseId.length === 0) throw new TypeError("phaseId must be non-empty");
      const operationKey = `phase_entered:${input.runId}:${input.execution.executionId}:${input.visit}`;
      const operationPayload = canonicalJson([input.phaseId, input.expectedRevision] as never);
      const replay = this.replayOperation(operationKey, operationPayload);
      if (replay) return replay as RunRecord;

      const existing = this.requireRun(input.runId);
      assertRunRevision(existing, input.expectedRevision);
      assertRunExecution(existing, input.execution, this.repo.getOwnerState().epoch);
      assertRunState(existing, ["running", "input_required"]);
      const run = clone(existing);
      run.currentPhaseId = input.phaseId;
      run.revision += 1;
      run.updatedAt = createTimestamp();
      this.repo.upsertRun(run);
      this.repo.appendEvent(run, run.revision, {
        kind: "phase_entered",
        runId: run.id,
        runRevision: run.revision,
        executionId: input.execution.executionId,
        phaseId: input.phaseId,
        visit: input.visit,
      });
      this.writeOperationReceipt(operationKey, operationPayload, run);
      return clone(run);
    });
  }

  commitPhaseOutput(
    lease: OwnerLease,
    input: { runId: RunId; execution: ExecutionToken; expectedRevision: number; message: AssistantMessage },
  ): RunRecord {
    return this.withWrite(lease, () => {
      const operationKey = `phase_output:${input.message.id}`;
      const operationPayload = canonicalJson([input.runId, input.execution.executionId, input.expectedRevision, input.message] as never);
      const replay = this.replayOperation(operationKey, operationPayload);
      if (replay) return replay as RunRecord;

      const existing = this.requireRun(input.runId);
      assertRunRevision(existing, input.expectedRevision);
      assertRunExecution(existing, input.execution, this.repo.getOwnerState().epoch);
      assertRunState(existing, ["running", "input_required"]);
      if (this.repo.hasMessage(input.message.id)) {
        throw new RuntimeError("run_state_conflict", { runId: existing.id, expected: ["running"], actual: existing.state });
      }
      const run = clone(existing);
      const message: AssistantMessage = {
        ...clone(input.message),
        agentId: run.agentId,
        runId: run.id,
        role: "assistant",
        sequenceWithinRun: this.repo.nextMessageSequence(run.id),
      };
      run.revision += 1;
      run.updatedAt = createTimestamp();
      this.repo.upsertRun(run);
      this.repo.upsertMessage(message);
      this.repo.appendEvent(run, run.revision, { kind: "message_committed", runId: run.id, runRevision: run.revision, message });
      this.writeOperationReceipt(operationKey, operationPayload, run);
      return clone(run);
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
      interactionAnswers?: Readonly<Record<string, JsonValue>>;
      pendingToolCallIds?: readonly ToolCallId[];
    },
  ): RunRecord {
    return this.withWrite(lease, () => {
      if (typeof input.phase !== "string" || input.phase.length === 0) throw new TypeError("phase must be non-empty");
      const interactions = input.interactions ?? [];
      const operationKey = `input_required:${input.runId}:${input.execution.executionId}`;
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
      if (replay) return replay as RunRecord;

      const existing = this.requireRun(input.runId);
      assertRunRevision(existing, input.expectedRevision);
      assertRunExecution(existing, input.execution, this.repo.getOwnerState().epoch);
      if (existing.state !== "running") {
        throw new RuntimeError("run_state_conflict", { runId: existing.id, expected: ["running"], actual: existing.state });
      }
      assertNoOpenTools(existing, this.repo.listToolCallsForRun(existing.id), input.pendingToolCallIds ?? []);

      const run = clone(existing);
      const clonedInteractions = clone(interactions);
      const isToolInteraction = clonedInteractions.some((i) => i.toolCallId !== undefined);
      const prompt = input.prompt && !isToolInteraction
        ? { ...clone(input.prompt), sequenceWithinRun: this.repo.nextMessageSequence(run.id) }
        : undefined;
      run.state = "input_required";
      run.checkpoint = clone(input.checkpoint);
      if (clonedInteractions.length > 0) {
        run.openInteractions = clonedInteractions;
        run.interactionAnswers = clone(input.interactionAnswers ?? run.interactionAnswers ?? {});
      } else {
        delete run.openInteractions;
        delete run.interactionAnswers;
      }
      delete run.execution;
      run.revision += 1;
      run.updatedAt = createTimestamp();
      this.repo.upsertRun(run);
      if (prompt) {
        this.repo.upsertMessage(prompt);
        this.repo.appendEvent(run, run.revision, { kind: "message_committed", runId: run.id, runRevision: run.revision, message: prompt });
      }
      this.repo.appendEvent(run, run.revision, {
        kind: "run_state_changed",
        runId: run.id,
        runRevision: run.revision,
        from: "running",
        to: "input_required",
        prompt,
        interactions: clonedInteractions,
        answers: run.interactionAnswers ?? {},
      });
      this.dropClaimReceipt(input.execution);
      this.writeOperationReceipt(operationKey, operationPayload, run);
      return clone(run);
    });
  }

  raiseInteraction(
    lease: OwnerLease,
    input: { runId: RunId; execution: ExecutionToken; expectedRevision: number; interaction: RunInteraction },
  ): InteractionRaise {
    return this.withWrite(lease, () => {
      if (input.interaction.id.trim().length === 0) throw new TypeError("interaction id must be non-empty");
      if (input.interaction.prompt.trim().length === 0) throw new TypeError("interaction prompt must be non-empty");
      const operationKey = `interaction_raise:${input.runId}:${input.execution.executionId}:${input.interaction.id}`;
      const operationPayload = canonicalJson([
        input.expectedRevision,
        input.interaction.id,
        input.interaction.kind,
        input.interaction.prompt,
        input.interaction.phase,
        input.interaction.toolCallId ?? null,
        input.interaction.turnBoundary ?? false,
      ] as never);
      const replay = this.replayOperation(operationKey, operationPayload);
      if (replay) return replay as InteractionRaise;

      const existing = this.requireRun(input.runId);
      assertRunRevision(existing, input.expectedRevision);
      assertRunExecution(existing, input.execution, this.repo.getOwnerState().epoch);
      assertRunState(existing, ["running", "input_required"]);

      const already = existing.openInteractions?.find(({ id }) => id === input.interaction.id);
      if (already) {
        const result: InteractionRaise = { run: clone(existing), interaction: clone(already) };
        this.writeOperationReceipt(operationKey, operationPayload, result);
        return clone(result);
      }

      const run = clone(existing);
      const from = run.state;
      const interaction: RunInteraction = {
        ...clone(input.interaction),
        phase: run.currentPhaseId ?? "default",
        status: "pending",
      };
      const openInteractions = [...(run.openInteractions ?? []), interaction];
      run.openInteractions = openInteractions;
      run.state = "input_required";
      run.revision += 1;
      run.updatedAt = createTimestamp();
      this.repo.upsertRun(run);
      this.repo.appendEvent(run, run.revision, {
        kind: "run_state_changed",
        runId: run.id,
        runRevision: run.revision,
        from,
        to: "input_required",
        interactions: openInteractions,
        answers: run.interactionAnswers ?? {},
      });
      const result: InteractionRaise = { run: clone(run), interaction: clone(interaction) };
      this.writeOperationReceipt(operationKey, operationPayload, result);
      return clone(result);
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
      configuration?: ContextConfiguration;
    },
  ): RunRecord {
    return this.withWrite(lease, () => {
      if (input.interactionId.trim().length === 0) throw new TypeError("interactionId must be non-empty");
      if (!input.cancel && input.input === undefined) throw new TypeError("respondInteraction requires input or cancel: true");
      const operationKey = `interaction_answer:${input.runId}:${input.interactionId}`;
      const operationPayload = canonicalJson([input.input ?? null, input.cancel ?? false, input.metadata ?? null] as never);
      const replay = this.replayOperation(operationKey, operationPayload);
      if (replay) return replay as RunRecord;

      const existing = this.requireRun(input.runId);
      assertRunRevision(existing, input.expectedRevision);
      assertRunState(existing, ["input_required"]);
      const openInteractions = existing.openInteractions ?? [];
      const target = openInteractions.find((i) => i.id === input.interactionId);
      if (!target) {
        throw new RuntimeError("input_request_conflict", { runId: existing.id, interactionId: input.interactionId, reason: "not_found" });
      }

      const run = clone(existing);
      const isCancel = input.cancel === true;
      const status = isCancel ? "cancelled" : "answered";
      const now = createTimestamp();
      if (!isCancel && input.pinnedConfigToken !== undefined) run.pinnedConfigToken = input.pinnedConfigToken;
      const record = buildInteractionRecord(run, target, status, {
        answer: isCancel ? undefined : input.input,
        answerMetadata: input.metadata,
        configuration: isCancel ? undefined : input.configuration,
        sequenceWithinRun: this.repo.nextMessageSequence(run.id),
        now,
      });
      this.repo.upsertMessage(record);
      this.repo.appendEvent(run, run.revision, { kind: "message_committed", runId: run.id, runRevision: run.revision, message: record });
      mapCheckpointInteractions(run, (candidate) =>
        candidate.id === input.interactionId
          ? {
              ...candidate,
              status,
              ...(input.metadata ? { answerMetadata: clone(input.metadata) } : {}),
              ...(!isCancel && input.input !== undefined ? { answer: clone(input.input) } : {}),
            }
          : candidate,
      );
      run.openInteractions = openInteractions.filter((i) => i.id !== input.interactionId);
      if (!isCancel && input.input !== undefined) {
        run.interactionAnswers = { ...(run.interactionAnswers ?? {}), [input.interactionId]: clone(input.input) };
      }
      run.revision += 1;
      run.updatedAt = now;
      const closing = run.openInteractions.length === 0;
      if (closing) {
        delete run.openInteractions;
        if (run.execution) {
          run.state = "running";
        } else {
          run.readySequence = this.nextReady(run.agentId);
          run.state = "queued";
        }
      }
      this.repo.upsertRun(run);
      if (closing) {
        this.repo.appendEvent(run, run.revision, { kind: "run_state_changed", runId: run.id, runRevision: run.revision, from: "input_required", to: run.state });
      }
      this.writeOperationReceipt(operationKey, operationPayload, run);
      return clone(run);
    });
  }

  // --- Tool Calls ---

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
      title?: string;
      kind?: ToolKind;
      locations?: ToolCallLocation[];
      content?: ToolCallContent[];
      _meta?: JsonObject;
      model?: ModelRef;
      usage?: LlmTokenUsage;
    },
  ): ToolCommit {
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
        ...(input.title === undefined ? {} : { title: input.title }),
        ...(input.kind === undefined ? {} : { kind: input.kind }),
        ...(input.locations === undefined ? {} : { locations: input.locations }),
        ...(input.content === undefined ? {} : { content: input.content }),
        ...(input._meta === undefined ? {} : { _meta: input._meta }),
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
      calls: readonly ToolCallReservation[];
      contentBlocks?: readonly StreamBlock[];
      model?: ModelRef;
      usage?: LlmTokenUsage;
    },
  ): ToolBatchCommit {
    return this.withWrite(lease, () => {
      assertToolCallReservations(input.calls);
      const operationKey = `tool_reserve_batch:${input.requestMessageId}`;
      const operationPayload = canonicalJson([
        input.runId,
        input.expectedRevision,
        input.execution.executionId,
        input.calls,
        input.contentBlocks ?? null,
        input.model ?? null,
        input.usage ?? null,
      ] as never);
      const replay = this.replayOperation(operationKey, operationPayload);
      if (replay) return replay as ToolBatchCommit;

      const existing = this.requireRun(input.runId);
      assertRunRevision(existing, input.expectedRevision);
      assertRunExecution(existing, input.execution, this.repo.getOwnerState().epoch);
      assertRunState(existing, ["running", "input_required"]);
      if (this.repo.hasMessage(input.requestMessageId)) {
        throw new RuntimeError("run_state_conflict", { runId: existing.id, expected: ["running"], actual: existing.state });
      }
      const timestamp = createTimestamp();
      const toolCalls: StoredToolCall[] = input.calls.map((call) => {
        const id = call.toolCallId ?? (createId("tool") as ToolCallId);
        if (this.repo.getToolCall(id)) {
          throw new RuntimeError("run_state_conflict", { runId: existing.id, expected: ["running"], actual: existing.state });
        }
        return {
          id,
          toolCallId: call.providerToolCallId || id,
          ...(call.providerToolCallId ? { providerToolCallId: call.providerToolCallId } : {}),
          agentId: existing.agentId,
          runId: existing.id,
          executionId: input.execution.executionId,
          requestMessageId: input.requestMessageId,
          name: call.name,
          title: call.title ?? call.name,
          kind: call.kind ?? "other",
          status: "pending",
          state: "pending",
          ...(call.content ? { content: clone(call.content) } : {}),
          ...(call.locations ? { locations: clone(call.locations) } : {}),
          rawInput: clone(call.args),
          ...(call._meta ? { _meta: clone(call._meta) } : {}),
          args: clone(call.args),
          createdAt: timestamp,
          updatedAt: timestamp,
        };
      });
      const message: AssistantMessage = {
        id: input.requestMessageId,
        agentId: existing.agentId,
        runId: existing.id,
        role: "assistant",
        content: requestMessageContent(toolCalls, input.contentBlocks),
        sequenceWithinRun: this.repo.nextMessageSequence(existing.id),
        createdAt: timestamp,
        ...(input.model ? { model: input.model } : {}),
        ...(input.usage ? { usage: input.usage } : {}),
      };
      const run = clone(existing);
      run.revision += 1;
      run.updatedAt = timestamp;
      this.repo.upsertRun(run);
      this.repo.upsertMessage(message);
      for (const tc of toolCalls) this.repo.upsertToolCall(tc);
      this.repo.appendEvent(run, run.revision, { kind: "message_committed", runId: run.id, runRevision: run.revision, message });
      for (const tc of toolCalls) {
        this.repo.appendEvent(run, run.revision, {
          kind: "tool_state_changed",
          runId: run.id,
          runRevision: run.revision,
          transition: { from: null, to: "pending" },
          toolCall: tc,
        });
      }
      const batch: ToolBatchCommit = { run: clone(run), toolCalls: clone(toolCalls) as unknown as ToolCallSnapshot[] };
      this.writeOperationReceipt(operationKey, operationPayload, batch);
      return clone(batch);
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
    return this.withWrite(lease, () => {
      const operationKey = `tool_start:${input.toolCallId}:${input.execution.executionId}`;
      const operationPayload = canonicalJson([input.runId, input.expectedRevision, input.execution.executionId] as never);
      const replay = this.replayOperation(operationKey, operationPayload);
      if (replay) return replay as ToolCommit;

      const existing = this.requireRun(input.runId);
      assertRunRevision(existing, input.expectedRevision);
      assertRunExecution(existing, input.execution, this.repo.getOwnerState().epoch);
      const existingTc = this.repo.getToolCall(input.toolCallId);
      if (!existingTc || existingTc.runId !== existing.id || (existingTc.status !== "pending" && existingTc.state !== "pending")) {
        throw new RuntimeError("run_state_conflict", { runId: existing.id, expected: ["running"], actual: existing.state });
      }
      const run = clone(existing);
      const tc = clone(existingTc);
      const from: ToolCallStatus = tc.status ?? "pending";
      const now = createTimestamp();
      tc.status = "in_progress";
      tc.state = "in_progress";
      tc.executionId = input.execution.executionId;
      if (input.title !== undefined) tc.title = input.title;
      if (input.kind !== undefined) tc.kind = input.kind;
      if (input.locations !== undefined) tc.locations = clone(input.locations);
      if (input.content !== undefined) tc.content = clone(input.content);
      if (input._meta !== undefined) tc._meta = { ...(tc._meta ?? {}), ...clone(input._meta) };
      tc.updatedAt = now;
      run.revision += 1;
      run.updatedAt = now;
      this.repo.upsertRun(run);
      this.repo.upsertToolCall(tc);
      this.repo.appendEvent(run, run.revision, {
        kind: "tool_state_changed",
        runId: run.id,
        runRevision: run.revision,
        transition: { from, to: "in_progress" },
        toolCall: tc,
      });
      const commit: ToolCommit = { run: clone(run), toolCall: clone(tc) as unknown as ToolCallSnapshot };
      this.writeOperationReceipt(operationKey, operationPayload, commit);
      return clone(commit);
    });
  }

  suspendToolCall(
    lease: OwnerLease,
    input: { runId: RunId; execution: ExecutionToken; expectedRevision: number; toolCallId: ToolCallId },
  ): ToolCommit {
    return this.withWrite(lease, () => {
      const operationKey = `tool_suspend:${input.toolCallId}:${input.execution.executionId}`;
      const operationPayload = canonicalJson([input.runId, input.expectedRevision, input.execution.executionId] as never);
      const replay = this.replayOperation(operationKey, operationPayload);
      if (replay) return replay as ToolCommit;

      const existing = this.requireRun(input.runId);
      assertRunRevision(existing, input.expectedRevision);
      assertRunExecution(existing, input.execution, this.repo.getOwnerState().epoch);
      const existingTc = this.repo.getToolCall(input.toolCallId);
      if (
        !existingTc
        || existingTc.runId !== existing.id
        || (existingTc.status !== "in_progress" && existingTc.state !== "in_progress")
        || existingTc.executionId !== input.execution.executionId
      ) {
        throw new RuntimeError("run_state_conflict", { runId: existing.id, expected: ["running"], actual: existing.state });
      }
      const run = clone(existing);
      const tc = clone(existingTc);
      const from: ToolCallStatus = tc.status ?? "in_progress";
      const now = createTimestamp();
      tc.status = "pending";
      tc.state = "pending";
      tc.updatedAt = now;
      run.revision += 1;
      run.updatedAt = now;
      this.repo.upsertRun(run);
      this.repo.upsertToolCall(tc);
      this.repo.appendEvent(run, run.revision, {
        kind: "tool_state_changed",
        runId: run.id,
        runRevision: run.revision,
        transition: { from, to: "pending" },
        toolCall: tc,
      });
      const commit: ToolCommit = { run: clone(run), toolCall: clone(tc) as unknown as ToolCallSnapshot };
      this.writeOperationReceipt(operationKey, operationPayload, commit);
      return clone(commit);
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
    return this.withWrite(lease, () => {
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
      if (replay) return replay as ToolCommit;

      const existing = this.requireRun(input.runId);
      assertRunRevision(existing, input.expectedRevision);
      assertRunExecution(existing, input.execution, this.repo.getOwnerState().epoch);
      const existingTc = this.repo.getToolCall(input.toolCallId);
      if (!existingTc || existingTc.runId !== existing.id || existingTc.executionId !== input.execution.executionId || !isOpenTool(existingTc)) {
        throw new RuntimeError("run_state_conflict", { runId: existing.id, expected: ["running"], actual: existing.state });
      }
      const run = clone(existing);
      const tc = clone(existingTc);
      const fromStatus = (tc.status ?? tc.state) as ToolCallStatus;
      const toStatus: ToolCallStatus = input.state === "completed" ? "completed" : "failed";
      const durableResult: ToolResultRecord = { toolCallId: tc.id, toolName: tc.name ?? tc.title, ...clone(input.result) };
      const now = createTimestamp();
      let sequence = this.repo.nextMessageSequence(run.id);
      const message: Message = {
        id: createId("msg") as MessageId,
        agentId: run.agentId,
        runId: run.id,
        role: "tool",
        content: [{ type: "tool_result", toolCallId: tc.id, providerToolCallId: tc.providerToolCallId, result: clone(input.result) }],
        sequenceWithinRun: sequence++,
        createdAt: now,
      };
      tc.status = toStatus;
      tc.state = toStatus;
      if (input.title !== undefined) tc.title = input.title;
      if (input.kind !== undefined) tc.kind = input.kind;
      if (input.locations !== undefined) tc.locations = clone(input.locations);
      if (input.content !== undefined) tc.content = clone(input.content);
      else if (tc.content === undefined) tc.content = defaultToolCallContent(input.result);
      if (input.rawOutput !== undefined) tc.rawOutput = clone(input.rawOutput);
      else if (tc.rawOutput === undefined) {
        tc.rawOutput = "structuredContent" in input.result && input.result.structuredContent !== undefined
          ? clone(input.result.structuredContent)
          : clone((input.result as any).content);
      }
      if (input._meta !== undefined) tc._meta = { ...(tc._meta ?? {}), ...clone(input._meta) };
      tc.result = durableResult;
      tc.resultMessageId = message.id;
      if (input.state === "indeterminate") tc.reason = input.reason!;
      else delete tc.reason;
      tc.updatedAt = now;
      run.revision += 1;
      run.updatedAt = now;
      this.repo.upsertMessage(message);
      this.repo.upsertToolCall(tc);
      this.repo.appendEvent(run, run.revision, {
        kind: "tool_state_changed",
        runId: run.id,
        runRevision: run.revision,
        transition: { from: fromStatus, to: toStatus },
        toolCall: tc,
      });
      this.repo.appendEvent(run, run.revision, { kind: "message_committed", runId: run.id, runRevision: run.revision, message });

      if (input.state === "indeterminate") {
        const others = this.repo.listToolCallsForRun(run.id)
          .filter((c) => c.executionId === input.execution.executionId && c.id !== tc.id && isOpenTool(c));
        const indeterminateIds: ToolCallId[] = [tc.id];
        for (const candidate of others) {
          if (candidate.status === "in_progress" || candidate.state === "in_progress") indeterminateIds.push(candidate.id);
          this.interruptToolCall(run, candidate, input.reason!, sequence++);
        }
        const failure: RunFailure = {
          code: "tool_indeterminate",
          message: input.reason!,
          toolCallIds: indeterminateIds as [ToolCallId, ...ToolCallId[]],
        };
        const from = run.state;
        run.state = "failed";
        run.failure = failure;
        delete run.execution;
        run.revision += 1;
        run.updatedAt = createTimestamp();
        this.repo.upsertRun(run);
        this.repo.appendEvent(run, run.revision, { kind: "run_state_changed", runId: run.id, runRevision: run.revision, from, to: "failed", failure });
        this.dropClaimReceipt(input.execution);
        this.dropRunOperationReceipts(run.id);
      } else {
        this.repo.upsertRun(run);
      }
      const commit: ToolCommit = { run: clone(run), toolCall: clone(tc) as unknown as ToolCallSnapshot };
      this.writeOperationReceipt(operationKey, operationPayload, commit);
      return clone(commit);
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
    return this.withWrite(lease, () => {
      const operationKey = `outcome:${input.runId}:${input.execution.executionId}`;
      const operationPayload = canonicalJson([input.expectedRevision, input.outcome ?? null, input.failure ?? null, input.output ?? null] as never);
      const replay = this.replayOperation(operationKey, operationPayload);
      if (replay) return replay as RunRecord;

      const existing = this.requireRun(input.runId);
      assertRunRevision(existing, input.expectedRevision);
      assertRunExecution(existing, input.execution, this.repo.getOwnerState().epoch);
      assertRunState(existing, ["running", "input_required"]);
      const toolCalls = this.repo.listToolCallsForRun(existing.id);
      assertNoOpenTools(existing, toolCalls);

      const nextState: Extract<RunState, "completed" | "failed"> = input.failure ? "failed" : "completed";
      if (nextState === "completed" && !input.outcome) throw new TypeError("completed Run requires an outcome");
      if (nextState === "failed" && !input.failure) throw new TypeError("failed Run requires a failure");

      const run = clone(existing);
      const output = input.output ? { ...clone(input.output), sequenceWithinRun: this.repo.nextMessageSequence(run.id) } : undefined;
      if (output) {
        this.repo.upsertMessage(output);
        this.repo.appendEvent(run, run.revision, { kind: "message_committed", runId: run.id, runRevision: run.revision, message: output });
      }
      const from = run.state;
      run.state = nextState;
      if (input.outcome) run.outcome = clone(input.outcome);
      let failure = input.failure ? clone(input.failure) : undefined;
      if (nextState === "failed" && failure) {
        const runMessages = this.repo.listMessagesForRun(run.id);
        const hasAssistant = runMessages.some((m) => m.role === "assistant") || output !== undefined;
        const hasTool = runMessages.some((m) => m.role === "tool") || toolCalls.length > 0;
        if (!hasAssistant && !hasTool) {
          const userMsg = runMessages.find((m): m is UserMessage => m.role === "user");
          if (userMsg) {
            const withdrawnInput: WithdrawnUserInput = { messageId: userMsg.id, content: clone(userMsg.content) };
            failure = { ...failure, withdrawnInput } as RunFailure;
            this.repo.deleteMessages([userMsg.id]);
          }
        }
        run.failure = failure;
      }
      delete run.execution;
      delete run.openInteractions;
      delete run.interactionAnswers;
      run.revision += 1;
      run.updatedAt = createTimestamp();
      this.repo.upsertRun(run);
      this.repo.appendEvent(run, run.revision, {
        kind: "run_state_changed",
        runId: run.id,
        runRevision: run.revision,
        from,
        to: nextState,
        outcome: input.outcome,
        failure,
        output,
      });
      this.dropClaimReceipt(input.execution);
      this.writeOperationReceipt(operationKey, operationPayload, run);
      this.dropRunOperationReceipts(run.id);
      return clone(run);
    });
  }

  cancelRun(
    lease: OwnerLease,
    input: { runId: RunId; expectedRevision?: number; reason?: string; output?: AssistantMessage },
  ): RunRecord {
    return this.withWrite(lease, () => {
      const operationKey = `cancel:${input.runId}:${input.expectedRevision ?? "current"}`;
      const operationPayload = canonicalJson([input.reason ?? null, input.output ?? null] as never);
      const replay = this.replayOperation(operationKey, operationPayload);
      if (replay) return replay as RunRecord;

      const existing = this.requireRun(input.runId);
      if (input.expectedRevision !== undefined) assertRunRevision(existing, input.expectedRevision);
      if (input.output) {
        const existingOutput = this.repo.getMessage(input.output.id);
        if (existingOutput && existingOutput.runId !== existing.id) {
          throw new TypeError("cancelled output message id belongs to another Run");
        }
        if (
          !isAssistantMessage(input.output)
          || input.output.agentId !== existing.agentId
          || input.output.runId !== existing.id
          || input.output.interrupted !== true
        ) {
          throw new TypeError("cancelled output must be an interrupted AssistantMessage from this Run");
        }
      }
      if (isTerminalRunState(existing.state)) return clone(existing);

      const run = clone(existing);
      const from = run.state;
      const priorExecution = run.execution;
      const toolCalls = this.repo.listToolCallsForRun(run.id);
      const activeToolCalls = run.execution
        ? toolCalls.filter((tc) => tc.executionId === run.execution?.executionId && isOpenTool(tc))
        : run.state === "input_required" && run.checkpoint?.state.interactions
          ? (() => {
              const cp = run.checkpoint!.state.interactions!.checkpoint;
              const ids = cp && typeof cp === "object" && !Array.isArray(cp)
                ? (cp as Record<string, JsonValue>).toolCallIds
                : undefined;
              const allowed = new Set(Array.isArray(ids) ? ids : []);
              return toolCalls.filter((tc) => (tc.status === "pending" || tc.state === "pending") && allowed.has(tc.id));
            })()
          : [];
      const indeterminateIds = activeToolCalls
        .filter((tc) => tc.status === "in_progress" || tc.state === "in_progress")
        .map((tc) => tc.id);
      let sequence = this.repo.nextMessageSequence(run.id);
      for (const tc of activeToolCalls) {
        this.interruptToolCall(run, tc, input.reason ?? "The Run was cancelled.", sequence++);
      }
      if (input.output && input.output.content.length > 0) {
        const output = { ...clone(input.output), sequenceWithinRun: sequence++ };
        this.repo.upsertMessage(output);
        this.repo.appendEvent(run, run.revision, { kind: "message_committed", runId: run.id, runRevision: run.revision, message: output });
      }
      this.cancelOpenInteractions(run, sequence);
      if (indeterminateIds.length > 0) {
        const failure: RunFailure = {
          code: "tool_indeterminate",
          message: input.reason ?? "The Run was cancelled while a Tool effect was in flight.",
          toolCallIds: indeterminateIds as [ToolCallId, ...ToolCallId[]],
        };
        run.state = "failed";
        run.failure = failure;
        delete run.cancellationReason;
        delete run.execution;
        run.revision += 1;
        run.updatedAt = createTimestamp();
        this.repo.upsertRun(run);
        this.repo.appendEvent(run, run.revision, { kind: "run_state_changed", runId: run.id, runRevision: run.revision, from, to: "failed", failure });
      } else {
        run.state = "cancelled";
        run.cancellationReason = input.reason;
        delete run.execution;
        run.revision += 1;
        run.updatedAt = createTimestamp();
        this.repo.upsertRun(run);
        this.repo.appendEvent(run, run.revision, {
          kind: "run_state_changed",
          runId: run.id,
          runRevision: run.revision,
          from,
          to: "cancelled",
          ...(input.reason ? { reason: input.reason } : {}),
        });
      }
      this.dropClaimReceipt(priorExecution);
      this.writeOperationReceipt(operationKey, operationPayload, run);
      this.dropRunOperationReceipts(run.id);
      return clone(run);
    });
  }

  recordToolCall(
    lease: OwnerLease,
    input: {
      runId: RunId;
      execution?: ExecutionToken;
      update: AcpToolCall | ToolCallUpdate;
      external?: boolean;
      contentIndex?: number;
    },
  ): DurableRunEvent {
    return this.withWrite(lease, () => {
      const existing = this.requireRun(input.runId);
      if (input.execution) assertRunExecution(existing, input.execution, this.repo.getOwnerState().epoch);
      const run = clone(existing);
      const timestamp = createTimestamp();
      const toolCallId = input.update.toolCallId as ToolCallId;
      const existingTc = this.repo.getToolCall(toolCallId);
      const fromStatus: ToolCallStatus | null = existingTc ? existingTc.status : null;
      const toStatus: ToolCallStatus = input.update.status ?? (existingTc ? existingTc.status : "in_progress");
      let stored: StoredToolCall;
      if (existingTc) {
        stored = clone(existingTc);
        mergeToolCall(stored, input.update);
        stored.status = toStatus;
        stored.state = toStatus;
        if (input.external !== undefined) stored.external = input.external;
        stored.updatedAt = timestamp;
      } else {
        stored = {
          id: toolCallId,
          toolCallId,
          providerToolCallId: toolCallId,
          agentId: run.agentId,
          runId: run.id,
          executionId: input.execution?.executionId,
          title: ("title" in input.update && input.update.title) ? input.update.title : "external_tool",
          kind: ("kind" in input.update && input.update.kind) ? input.update.kind : "other",
          status: toStatus,
          state: toStatus,
          external: input.external ?? false,
          ...(input.contentIndex === undefined ? {} : { contentIndex: input.contentIndex }),
          createdAt: timestamp,
          updatedAt: timestamp,
        };
        mergeToolCall(stored, input.update);
      }
      run.revision += 1;
      run.updatedAt = timestamp;
      this.repo.upsertRun(run);
      this.repo.upsertToolCall(stored);
      return clone(this.repo.appendEvent(run, run.revision, {
        kind: "tool_state_changed",
        runId: run.id,
        runRevision: run.revision,
        transition: { from: fromStatus, to: toStatus },
        toolCall: stored,
      }));
    });
  }

  // --- Queries & Retention ---

  snapshotRun(lease: OwnerLease, runId: RunId): RunSnapshot {
    return this.withRead(lease, () => {
      const run = this.requireRun(runId);
      const messages = this.repo.listMessagesForRun(run.id);
      const toolCalls = this.repo.listToolCallsForRun(run.id);
      const cursor = this.repo.lastEventCursorForRun(run.id) ?? (`${this.repo.incarnation()}:0` as EventCursor);
      const lastAssistantMessage = messages.filter((m): m is AssistantMessage => m.role === "assistant").at(-1);
      const base = {
        runId: run.id,
        agentId: run.agentId,
        agentSequence: run.agentSequence,
        revision: run.revision,
        input: clone(run.input),
        ...(run.metadata ? { metadata: clone(run.metadata) } : {}),
        ...(run.scope !== undefined ? { scope: clone(run.scope) } : {}),
        ...(run.cwd !== undefined ? { cwd: run.cwd } : {}),
        ...(run.phasePayload === undefined ? {} : { phasePayload: clone(run.phasePayload) }),
        ...(run.entryPhases === undefined ? {} : { entryPhases: clone(run.entryPhases) }),
        messageCount: messages.length,
        toolCallCount: toolCalls.length,
        ...(run.currentPhaseId === undefined ? {} : { currentPhaseId: run.currentPhaseId }),
        createdAt: run.createdAt,
        updatedAt: run.updatedAt,
        cursor,
      };
      switch (run.state) {
        case "queued":
        case "running":
          return { ...base, state: run.state };
        case "input_required":
          return { ...base, state: run.state, interactions: clone(run.openInteractions ?? []), answers: clone(run.interactionAnswers ?? {}) } as RunSnapshot;
        case "completed":
          return { ...base, state: "completed", outcome: clone(run.outcome!), ...(lastAssistantMessage ? { output: clone(lastAssistantMessage) } : {}) } as RunSnapshot;
        case "failed":
          return { ...base, state: "failed", failure: clone(run.failure!) } as RunSnapshot;
        case "cancelled":
          return { ...base, state: "cancelled", ...(run.cancellationReason ? { reason: run.cancellationReason } : {}) } as RunSnapshot;
      }
    });
  }

  runMessages(lease: OwnerLease, runId: RunId): readonly Message[] {
    return this.withRead(lease, () => {
      this.requireRun(runId);
      return clone(this.repo.listMessagesForRun(runId));
    });
  }

  history(lease: OwnerLease, agentId: AgentId): readonly Message[] {
    return this.withRead(lease, () => {
      this.requireAgent(agentId);
      return clone(this.activeHistory(agentId, Number.MAX_SAFE_INTEGER));
    });
  }

  listAgents(lease: OwnerLease): readonly AgentRecord[] {
    return this.withRead(lease, () => clone(this.repo.listAgents()));
  }

  listRuns(lease: OwnerLease, input: { agentId?: AgentId; states?: readonly RunState[] } = {}): readonly RunRecord[] {
    return this.withRead(lease, () => clone(this.repo.listRuns(input)));
  }

  listEvents(lease: OwnerLease, input: { after?: EventCursor } = {}): readonly DurableRunEvent[] {
    return this.withRead(lease, () => {
      const incarnation = this.repo.incarnation();
      const floor = this.repo.retentionFloor();
      const waterline = this.repo.eventSequence();
      const after = input.after ? parseEventCursor(input.after, incarnation) : floor - 1;
      if (input.after && after < floor - 1) {
        throw new RuntimeError("invalid_cursor", { cursorType: "event", reason: "expired" });
      }
      if (after > waterline) {
        throw new RuntimeError("invalid_cursor", { cursorType: "event", reason: "beyond_waterline" });
      }
      return clone(this.repo.listEvents(after));
    });
  }

  openConsumer(lease: OwnerLease, consumerId: string): ConsumerRegistration {
    return this.withRead(lease, () => {
      if (consumerId.trim().length === 0) throw new TypeError("consumerId must be non-empty");
      const cursor = this.repo.getConsumerCheckpoint(consumerId);
      return {
        ...(cursor === undefined ? {} : { cursor }),
        waterline: `${this.repo.incarnation()}:${this.repo.eventSequence()}` as EventCursor,
      };
    });
  }

  advanceConsumerCheckpoint(lease: OwnerLease, input: { consumerId: string; cursor: EventCursor }): void {
    this.withWrite(lease, () => {
      const incarnation = this.repo.incarnation();
      const floor = this.repo.retentionFloor();
      const waterline = this.repo.eventSequence();
      const next = parseEventCursor(input.cursor, incarnation);
      if (next < floor - 1) {
        throw new RuntimeError("invalid_cursor", { cursorType: "event", reason: "expired" });
      }
      if (next > waterline) {
        throw new RuntimeError("invalid_cursor", { cursorType: "event", reason: "beyond_waterline" });
      }
      const previous = this.repo.getConsumerCheckpoint(input.consumerId);
      if (previous !== undefined && next <= parseEventCursor(previous, incarnation)) return;
      this.repo.upsertConsumerCheckpoint(input.consumerId, input.cursor);
    });
  }

  compact(lease: OwnerLease, input: { now?: string; retentionMs?: number } = {}): RetentionResult {
    const result = this.withWrite(lease, () => {
      const retentionMs = input.retentionMs ?? 7 * 24 * 60 * 60 * 1000;
      if (!Number.isFinite(retentionMs) || retentionMs < 0) {
        throw new TypeError("retentionMs must be a non-negative finite number");
      }
      const now = input.now === undefined ? Date.now() : Date.parse(input.now);
      if (!Number.isFinite(now)) throw new TypeError("now must be an ISO timestamp");

      const incarnation = this.repo.incarnation();
      const currentFloor = this.repo.retentionFloor();
      const eventSequence = this.repo.eventSequence();
      const events = this.repo.listEvents(currentFloor - 1);
      const runs = this.repo.listRuns();
      const messages = this.repo.listAllMessages();
      const toolCalls = this.repo.listAllToolCalls();
      const checkpoints = this.repo.listConsumerCheckpoints();

      const cutoff = now - retentionMs;
      const checkpointSeqs = checkpoints.map(([, c]) => parseEventCursor(c, incarnation));
      const consumerFloor = checkpointSeqs.length > 0 ? Math.min(...checkpointSeqs) : eventSequence;
      const blockedRunIds = new Set<RunId>();
      for (const run of runs) {
        if (run.state === "running" || (run.state === "input_required" && run.execution)) blockedRunIds.add(run.id);
      }
      for (const tc of toolCalls) {
        if (RETENTION_BLOCKING_TOOL_STATES.includes(tc.status) || RETENTION_BLOCKING_TOOL_STATES.includes(tc.state ?? "")) {
          blockedRunIds.add(tc.runId);
        }
      }
      const runById = new Map(runs.map((r) => [r.id, r]));
      let deleteThrough = currentFloor - 1;
      for (const event of events) {
        const seq = parseEventCursor(event.cursor, incarnation);
        if (seq < currentFloor) continue;
        if (seq > consumerFloor) break;
        if (Date.parse(event.createdAt) > cutoff || blockedRunIds.has(event.runId)) break;
        const eventRun = runById.get(event.runId);
        if (!eventRun || eventRun.invalidatedBy === undefined || !isTerminalRunState(eventRun.state) || Date.parse(eventRun.updatedAt) > cutoff) {
          break;
        }
        deleteThrough = seq;
      }

      let deletedEventCount = 0;
      let nextFloor = currentFloor;
      if (deleteThrough >= currentFloor) {
        nextFloor = deleteThrough + 1;
        deletedEventCount = this.repo.deleteEventsThrough(deleteThrough);
        this.repo.setRetentionFloor(nextFloor);
        const expired = checkpoints.filter(([, c]) => parseEventCursor(c, incarnation) < nextFloor - 1).map(([id]) => id);
        if (expired.length > 0) this.repo.deleteConsumerCheckpoints(expired);
      }

      const retainedEvents = deleteThrough >= currentFloor
        ? events.filter((e) => parseEventCursor(e.cursor, incarnation) > deleteThrough)
        : events;
      const activeMessageRunIds = new Set(messages.map((m) => m.runId));
      const deletedRunIds = runs
        .filter((run) =>
          run.invalidatedBy !== undefined
          && isTerminalRunState(run.state)
          && Date.parse(run.updatedAt) <= cutoff
          && !activeMessageRunIds.has(run.id)
          && !blockedRunIds.has(run.id)
          && retainedEvents
            .filter((e) => e.runId === run.id)
            .every((e) => parseEventCursor(e.cursor, incarnation) <= consumerFloor && Date.parse(e.createdAt) <= cutoff))
        .map((r) => r.id);
      const deletedRunSet = new Set(deletedRunIds);
      const deletedToolCallIds = toolCalls.filter((tc) => deletedRunSet.has(tc.runId)).map((tc) => tc.id);
      const deletedMessageIds = messages.filter((m) => deletedRunSet.has(m.runId)).map((m) => m.id);
      if (deletedMessageIds.length > 0) this.repo.deleteMessages(deletedMessageIds);
      if (deletedRunIds.length > 0) {
        this.repo.deleteToolCallsForRuns(deletedRunIds);
        this.repo.deleteRuns(deletedRunIds);
      }
      return {
        deletedRunIds,
        deletedToolCallIds,
        deletedEventCount,
        retentionFloor: `${incarnation}:${nextFloor}` as EventCursor,
        ...(deletedRunIds.length === 0 && deletedEventCount === 0 ? { skipped: "no_eligible_events" as const } : {}),
      };
    });
    if (result.deletedEventCount > 0 || result.deletedRunIds.length > 0) {
      this.repo.afterCompact?.();
    }
    return result;
  }
}

class OwnedStoreHandle implements OwnedStore {
  constructor(private readonly core: DurableStoreCore, public lease: OwnerLease) {}

  contextArchiveDir(agentId: AgentId): string | undefined {
    return this.core.repo.contextArchiveDir?.(agentId);
  }

  async createAgentWithConfiguration(input: Parameters<OwnedStore["createAgentWithConfiguration"]>[0]): Promise<AgentRecord> {
    return this.core.createAgentWithConfiguration(this.lease, input);
  }
  async updateAgentConfigToken(input: Parameters<OwnedStore["updateAgentConfigToken"]>[0]): Promise<AgentRecord> {
    return this.core.updateAgentConfigToken(this.lease, input);
  }
  async deleteAgent(input: AgentDeletionRequest): Promise<void> {
    this.core.deleteAgent(this.lease, input);
  }
  async reviseMessage(input: Parameters<OwnedStore["reviseMessage"]>[0]): Promise<MessageRevisionResult> {
    return this.core.reviseMessage(this.lease, input);
  }
  async compact(input?: Parameters<OwnedStore["compact"]>[0]): Promise<RetentionResult> {
    return this.core.compact(this.lease, input);
  }
  async contextStatus(agentId: AgentId, contextWindow: number): Promise<ContextStatus> {
    return this.core.contextStatus(this.lease, agentId, contextWindow);
  }
  async contextMessages(agentId: AgentId, recentTokenBudget?: number): Promise<readonly Message[]> {
    return this.core.contextMessages(this.lease, agentId, recentTokenBudget);
  }
  async commitContextCompaction(record: ContextCompactionRecord): Promise<ContextCompactionRecord> {
    return this.core.commitContextCompaction(this.lease, record);
  }
  async createRun(input: Parameters<OwnedStore["createRun"]>[0]): Promise<RunRecord> {
    return this.core.createRun(this.lease, input);
  }
  async claimRun(input: Parameters<OwnedStore["claimRun"]>[0]): Promise<RunClaim> {
    return this.core.claimRun(this.lease, input);
  }
  async failQueuedRun(input: Parameters<OwnedStore["failQueuedRun"]>[0]): Promise<RunRecord> {
    return this.core.failQueuedRun(this.lease, input);
  }
  async commitPhaseEntered(input: Parameters<OwnedStore["commitPhaseEntered"]>[0]): Promise<RunRecord> {
    return this.core.commitPhaseEntered(this.lease, input);
  }
  async commitPhaseOutput(input: Parameters<OwnedStore["commitPhaseOutput"]>[0]): Promise<RunRecord> {
    return this.core.commitPhaseOutput(this.lease, input);
  }
  async commitInputRequired(input: Parameters<OwnedStore["commitInputRequired"]>[0]): Promise<RunRecord> {
    return this.core.commitInputRequired(this.lease, input);
  }
  async raiseInteraction(input: Parameters<OwnedStore["raiseInteraction"]>[0]): Promise<InteractionRaise> {
    return this.core.raiseInteraction(this.lease, input);
  }
  async answerInteraction(input: Parameters<OwnedStore["answerInteraction"]>[0]): Promise<RunRecord> {
    return this.core.answerInteraction(this.lease, input);
  }
  async reserveToolCall(input: Parameters<OwnedStore["reserveToolCall"]>[0]): Promise<ToolCommit> {
    return this.core.reserveToolCall(this.lease, input);
  }
  async reserveToolCalls(input: Parameters<OwnedStore["reserveToolCalls"]>[0]): Promise<ToolBatchCommit> {
    return this.core.reserveToolCalls(this.lease, input);
  }
  async startToolCall(input: Parameters<OwnedStore["startToolCall"]>[0]): Promise<ToolCommit> {
    return this.core.startToolCall(this.lease, input);
  }
  async suspendToolCall(input: Parameters<OwnedStore["suspendToolCall"]>[0]): Promise<ToolCommit> {
    return this.core.suspendToolCall(this.lease, input);
  }
  async commitToolResult(input: Parameters<OwnedStore["commitToolResult"]>[0]): Promise<ToolCommit> {
    return this.core.commitToolResult(this.lease, input);
  }
  async commitOutcome(input: Parameters<OwnedStore["commitOutcome"]>[0]): Promise<RunRecord> {
    return this.core.commitOutcome(this.lease, input);
  }
  async cancelRun(input: Parameters<OwnedStore["cancelRun"]>[0]): Promise<RunRecord> {
    return this.core.cancelRun(this.lease, input);
  }
  async recordToolCall(input: Parameters<OwnedStore["recordToolCall"]>[0]): Promise<DurableRunEvent> {
    return this.core.recordToolCall(this.lease, input);
  }
  async snapshotRun(runId: RunId): Promise<RunSnapshot> {
    return this.core.snapshotRun(this.lease, runId);
  }
  async runMessages(runId: RunId): Promise<readonly Message[]> {
    return this.core.runMessages(this.lease, runId);
  }
  async history(agentId: AgentId): Promise<readonly Message[]> {
    return this.core.history(this.lease, agentId);
  }
  async listAgents(): Promise<readonly AgentRecord[]> {
    return this.core.listAgents(this.lease);
  }
  async listRuns(input?: Parameters<OwnedStore["listRuns"]>[0]): Promise<readonly RunRecord[]> {
    return this.core.listRuns(this.lease, input);
  }
  async listEvents(input?: Parameters<OwnedStore["listEvents"]>[0]): Promise<readonly DurableRunEvent[]> {
    return this.core.listEvents(this.lease, input);
  }
  async openConsumer(consumerId: string): Promise<ConsumerRegistration> {
    return this.core.openConsumer(this.lease, consumerId);
  }
  async advanceConsumerCheckpoint(input: Parameters<OwnedStore["advanceConsumerCheckpoint"]>[0]): Promise<void> {
    this.core.advanceConsumerCheckpoint(this.lease, input);
  }
  async renewOwner(leaseMs: number): Promise<OwnerLease> {
    this.lease = this.core.renewOwner(this.lease, leaseMs);
    return clone(this.lease);
  }
  async sealAndReleaseOwner(): Promise<void> {
    this.core.sealAndReleaseOwner(this.lease);
  }
}
