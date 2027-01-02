import { createHash } from "node:crypto";
import type {
  ContentBlock, LlmTokenUsage, ModelRef, ScopeRef, StreamBlock, ToolCall as AcpToolCall,
  ToolCallContent, ToolCallLocation, ToolCallStatus, ToolCallUpdate, ToolKind, ToolResult,
} from "@mori-ai/models";
import { createId, createTimestamp } from "../utils";
import type { RunInteraction } from "../harness/phases/interactions";
import { isTerminalRunState } from "./state-machine";
import type {
  AssistantContent, AssistantMessage, ContextConfiguration, DurableEventBase, DurableRunEvent,
  EventCursor, EventId, InteractionRecord, JsonObject, JsonValue, Message, MessageContent,
  QueuedRunFailure, RunFailure, ToolResultRecord, UserContent, UserMessage, WithdrawnUserInput,
} from "../runtime-events";
import { assertEntryPhases, assertToolExecutionResult, isAssistantMessage, normalizeContextCandidates, normalizeScopeRef, normalizeUserInput } from "./contracts";
import type {
  AgentDeletionRequest, AgentId, AgentListCursor, AgentRecord, AgentSummary, ConfigToken,
  ConsumerRegistration, ContextCandidate, ContextCompactionRecord, ContextStatus, DurableStore,
  EntryPhaseSpec, ExecutionCheckpoint, ExecutionId, ExecutionToken, HistorySeed, InteractionRaise,
  MessageId, MessageRevisionResult, Outcome, OwnedStore, OwnerLease, OwnerToken, Page, PreparedTurn,
  RetentionResult, RunClaim, RunId, RunListCursor, RunRecord, RunSnapshot, RunState, RunSummary,
  ToolBatchCommit, ToolCallId, ToolCallReservation, ToolCallSnapshot, ToolCommit, UserInput,
} from "./contracts";
import { pageAgents, pageRuns } from "./read-models";
import { scopeKey } from "../extensions/host";
import {
  canonicalAgentConfigDigest,
  configurationSnapshotDigest,
  parseAgentConfig,
  type ConfigurationSnapshot,
} from "./configuration-snapshot";
import { RuntimeError } from "./errors";
import { assertJsonValue, assertUtf8ByteLimit, canonicalJson } from "./json";
import { canonicalStartRunRequest, createIdempotencyScope, encodeIdempotencyScope, TOOL_VALUE_JSON_BYTES } from "./idempotency";
import { mergeToolCall } from "./tool-call-merge";

export type Mutable<T> = { -readonly [Key in keyof T]: T[Key] };
export type StoredAgent = Mutable<AgentRecord>;
export type StoredRun = Mutable<RunRecord>;
export type StoredOwner = Mutable<OwnerLease>;
export type StoredToolCall = Mutable<ToolCallSnapshot>;
export type IdempotencyReceipt = { payload: string; result: unknown };
export type OwnerState = { lease?: StoredOwner; epoch: number; releasedEpoch?: number };

export type EventDraft =
  | {
      kind: "run_state_changed"; runId: RunId; runRevision: number; from: RunState | null; to: RunState;
      prompt?: AssistantMessage; outcome?: Outcome; output?: AssistantMessage; failure?: RunFailure;
      reason?: string; interactions?: readonly RunInteraction[]; answers?: Readonly<Record<string, JsonValue>>;
    }
  | { kind: "message_committed"; runId: RunId; runRevision: number; message: Message }
  | {
      kind: "message_revised"; runId: RunId; runRevision: number; message: UserMessage;
      previousRevision: number; invalidatedRunIds: readonly RunId[]; targetRunId: RunId; cutoffSequenceWithinRun: number;
    }
  | { kind: "tool_state_changed"; runId: RunId; runRevision: number; transition: { from: ToolCallStatus | null; to: ToolCallStatus }; toolCall: StoredToolCall }
  | { kind: "phase_entered"; runId: RunId; runRevision: number; executionId: ExecutionId; phaseId: string; visit: number };

export interface StoreRepository {
  /** True when reads return freshly parsed objects that callers may safely return without `structuredClone()`. */
  readonly returnsFreshObjects?: boolean;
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
  listAgentsPage?(input: { after?: AgentListCursor; limit?: number }): Page<AgentSummary, AgentListCursor>;
  upsertAgent(agent: StoredAgent, nextSequence: number): void;
  deleteAgent(agentId: AgentId): void;
  getRun(runId: RunId): StoredRun | undefined;
  listRuns(filter?: { agentId?: AgentId; states?: readonly RunState[] }): StoredRun[];
  listRunsPage?(input: { agentId?: AgentId; states?: readonly RunState[]; after?: RunListCursor; limit?: number }): Page<RunSummary, RunListCursor>;
  findWaitingRun(agentId: AgentId): StoredRun | undefined;
  upsertRun(run: StoredRun): void;
  deleteRuns(runIds: readonly RunId[]): void;
  deleteRunsForAgent(agentId: AgentId): void;
  listMessagesForRun(runId: RunId): Message[];
  listMessagesForAgent(agentId: AgentId): Message[];
  listMessagesForAgentAfterCompaction?(agentId: AgentId, coveredThroughMessageId: MessageId): { coveredMessage?: Message; messages: Message[] } | undefined;
  hasMessage(messageId: MessageId): boolean;
  getMessage(messageId: MessageId): Message | undefined;
  nextMessageSequence(runId: RunId): number;
  upsertMessage(message: Message): void;
  deleteMessages(messageIds: readonly MessageId[]): void;
  deleteMessagesForAgent(agentId: AgentId): void;
  getToolCall(toolCallId: ToolCallId): StoredToolCall | undefined;
  listToolCallsForRun(runId: RunId): StoredToolCall[];
  listToolCallsForAgent(agentId: AgentId): StoredToolCall[];
  upsertToolCall(toolCall: StoredToolCall): void;
  deleteToolCallsForRuns(runIds: readonly RunId[]): void;
  deleteToolCallsForAgent(agentId: AgentId): void;
  eventSequence(): number;
  appendEvent(run: Pick<RunRecord, "agentId" | "id" | "metadata">, runRevision: number, draft: EventDraft): DurableRunEvent;
  listEvents(afterSequence?: number, limit?: number): DurableRunEvent[];
  lastEventCursorForRun(runId: RunId): EventCursor | undefined;
  deleteEventsThrough(sequence: number): number;
  deleteEventsForAgent(agentId: AgentId): void;
  compactEventsBatch(input: {
    cutoffMs: number;
    currentFloor: number;
    consumerFloor: number;
    pruneConsumedEvents: boolean;
    batchSize: number;
  }): { deletedEventCount: number; nextFloor: number; hasMore: boolean };
  compactRunsBatch(input: {
    cutoffMs: number;
    consumerFloor: number;
    batchSize: number;
  }): { deletedRunIds: RunId[]; deletedToolCallIds: ToolCallId[]; hasMore: boolean };
  compactOrphansBatch(input: {
    cutoffIso: string;
    pruneOrphanSnapshots: boolean;
    batchSize: number;
  }): { deletedSnapshotCount: number; deletedBlobCount: number; hasMore: boolean };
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
  putSnapshot(agentId: AgentId, snapshot: ConfigurationSnapshot): ConfigToken;
  getSnapshot(agentId: AgentId, token: ConfigToken): ConfigurationSnapshot | undefined;
  deleteSnapshotsForAgent(agentId: AgentId): void;
  contextArchiveDir?(agentId: AgentId): string;
  ensureAgentArchive?(agentId: AgentId): void;
  deleteContextArchive?(agentId: AgentId): void;
  afterCompact?(): void;
}

const COMPACT_BATCH_SIZE = 1_000;
const TERMINAL_RECEIPT_PREFIXES = new Set([
  "queued_failure", "phase_entered", "input_required", "interaction_raise", "interaction_answer", "outcome", "cancel",
]);

export const clone = <T>(value: T): T => structuredClone(value);

export function assertLeaseDuration(leaseMs: number): void {
  if (!Number.isFinite(leaseMs) || leaseMs <= 0) throw new TypeError("leaseMs must be a positive finite number");
}

export function assertOwnerId(ownerId: string): void {
  if (typeof ownerId !== "string" || ownerId.length === 0) throw new TypeError("ownerId must be non-empty");
}

export function isLeaseActive(lease: Pick<OwnerLease, "expiresAt"> | undefined | null, now = Date.now()): boolean {
  return Boolean(lease && Date.parse(lease.expiresAt) > now);
}

export function assertOwner(lease: OwnerLease, actual: OwnerLease | undefined, options: { requireLive?: boolean; now?: number } = {}): void {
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
      reason: "expired", expectedEpoch: lease.epoch, actualEpoch: actual.epoch, expiresAt: actual.expiresAt,
    });
  }
}

export function computeNextOwnerLease(input: { incarnation: string; ownerId: string; epoch: number; leaseMs: number; now?: number }): StoredOwner {
  const now = input.now ?? Date.now();
  return {
    ownerId: input.ownerId,
    token: `${input.incarnation}:${input.epoch}:${input.ownerId}` as OwnerToken,
    epoch: input.epoch,
    expiresAt: new Date(now + input.leaseMs).toISOString(),
  };
}

export const userInputContent = (input: UserInput): UserContent => typeof input === "string" ? input : input.content;
export const hasUserInput = (input: UserInput): boolean => userInputContent(input).length > 0;
export const userInputMetadata = (input: UserInput): JsonObject | undefined => typeof input === "string" ? undefined : input.metadata;
export const targetInput = (input: UserInput, metadata: JsonObject | undefined): UserInput => {
  const content = userInputContent(input);
  return metadata === undefined ? { content } : { content, metadata: clone(metadata) };
};
export const userInputReplyText = (input: UserInput): string =>
  typeof input === "string" ? input
    : typeof input.content === "string" ? input.content
      : input.content.map((part) => (part.type === "text" ? part.text : "")).join(" ");

export function isControlMetadata(metadata?: JsonObject): boolean {
  const rowan = metadata?.rowan;
  return typeof rowan === "object" && rowan !== null
    && typeof (rowan as { kind?: unknown }).kind === "string"
    && (rowan as { kind: string }).kind.length > 0;
}

export const isControlRun = (run: Pick<RunRecord, "metadata">): boolean => isControlMetadata(run.metadata);

const runConflict = (run: Pick<RunRecord, "id" | "state">, expected: readonly RunState[] = ["running"]) =>
  new RuntimeError("run_state_conflict", { runId: run.id, expected, actual: run.state });

export function assertRunRevision(run: Pick<RunRecord, "id" | "revision" | "state">, expected: number): void {
  if (run.revision !== expected) throw runConflict(run, [run.state]);
}

export function assertRunExecution(run: Pick<StoredRun, "id" | "state" | "execution">, execution: ExecutionToken, actualEpoch: number): void {
  if ((run.state !== "running" && run.state !== "input_required") || !run.execution
    || run.execution.executionId !== execution.executionId || run.execution.ownerEpoch !== execution.ownerEpoch) {
    throw new RuntimeError("runtime_ownership_lost", { reason: "epoch_advanced", expectedEpoch: execution.ownerEpoch, actualEpoch });
  }
}

function assertRunState(run: Pick<RunRecord, "id" | "state">, expected: readonly RunState[]): void {
  if (!expected.includes(run.state)) throw runConflict(run, expected);
}

const isOpenTool = (tc: StoredToolCall): boolean =>
  tc.status === "pending" || tc.status === "in_progress" || tc.state === "pending" || tc.state === "in_progress";

function assertNoOpenTools(run: Pick<RunRecord, "id" | "state">, toolCalls: readonly StoredToolCall[], allowedPendingToolCallIds: readonly ToolCallId[] = []): void {
  const allowed = new Set(allowedPendingToolCallIds);
  const hasOpen = toolCalls.some((tc) => tc.runId === run.id
    && (tc.status === "in_progress" || tc.state === "in_progress"
      || ((tc.status === "pending" || tc.state === "pending") && !allowed.has(tc.id))));
  if (hasOpen) throw runConflict(run);
}

export function isOperationReceiptForRun(key: string, runId: RunId, result?: unknown): boolean {
  if (key.includes(`:${runId}:`) || key.endsWith(`:${runId}`)
    || key.startsWith(`phase_output:${runId}`) || key.startsWith(`tool_reserve_batch:${runId}`)) {
    return true;
  }
  return typeof result === "object" && result !== null && "replacementRun" in result
    && typeof result.replacementRun === "object" && result.replacementRun !== null
    && "id" in result.replacementRun && result.replacementRun.id === runId;
}

export function inferRunIdForReceipt(key: string, payload: string, isKnownRun: (runId: RunId) => boolean): RunId | undefined {
  const parts = key.split(":");
  if (TERMINAL_RECEIPT_PREFIXES.has(parts[0]!) && parts[1]) return parts[1] as RunId;
  const candidate = payload.match(/^\[\s*"([^"]+)"/)?.[1] as RunId | undefined;
  return candidate && (isKnownRun(candidate) || candidate.startsWith("run_") || candidate.startsWith("run-")) ? candidate : undefined;
}

export function messageContentText(content: unknown): string {
  if (!content) return "";
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part: any) => {
    if (!part || typeof part !== "object") return "";
    if (part.type === "text") return part.text ?? "";
    if (part.type === "thinking") return part.thinking ?? "";
    if (part.type === "tool_use") return JSON.stringify(part.input);
    if (part.type === "tool_result") return JSON.stringify(part.result);
    if (part.type === "image") return `[image:${part.mimeType}]`;
    return "";
  }).join("\n");
}

export function estimateMessageTokens(messages: readonly Message[]): number {
  let chars = 0;
  for (const m of messages) {
    chars += m.role === "interaction"
      ? (m.prompt?.length ?? 0) + (m.answer !== undefined ? JSON.stringify(m.answer).length : 0) + (m.reply?.length ?? 0)
      : messageContentText(m.content).length;
    chars += 20;
  }
  return Math.ceil(chars / 4);
}

export function defaultToolCallContent(result: ToolResult): ToolCallContent[] {
  if ("content" in result && Array.isArray(result.content)) {
    return (result.content as readonly (ContentBlock | ToolCallContent)[]).map((block) =>
      typeof block === "object" && block !== null && "type" in block && (block.type === "content" || block.type === "diff" || block.type === "terminal")
        ? block as ToolCallContent
        : { type: "content", content: block as ContentBlock });
  }
  const content = (result as { content?: JsonValue }).content;
  return [{ type: "content", content: { type: "text", text: typeof content === "string" ? content : JSON.stringify(content ?? null) } }];
}

export const digestToolEffects = (toolCalls: readonly StoredToolCall[]): string =>
  createHash("sha256").update(canonicalJson(toolCalls as never)).digest("hex");

export const assertToolValue = (value: JsonValue, argument: string): void =>
  assertUtf8ByteLimit(canonicalJson(value), TOOL_VALUE_JSON_BYTES, argument);

export function remapSeedContent(content: MessageContent, toolIds: Map<ToolCallId, ToolCallId>): MessageContent {
  if (typeof content === "string") return content;
  return content.map((part) => {
    if (part.type !== "tool_result" && part.type !== "tool_use") return clone(part);
    const toolCallId = toolIds.get(part.toolCallId) ?? (createId("tool") as ToolCallId);
    toolIds.set(part.toolCallId, toolCallId);
    return part.type === "tool_result" ? { ...part, toolCallId, result: clone(part.result) } : { ...part, toolCallId };
  }) as MessageContent;
}

export function materializeHistorySeed(agentId: AgentId, source: readonly Message[]): readonly Message[] {
  const seedRunId = createId("seed") as RunId;
  const toolIds = new Map<ToolCallId, ToolCallId>();
  return source.map((message, sequenceWithinRun) => {
    const base = { ...clone(message), id: createId("msg") as MessageId, agentId, runId: seedRunId, sequenceWithinRun, createdAt: createTimestamp() };
    if (message.role === "interaction") {
      if (message.toolCallId === undefined) return base as Message;
      let toolCallId = toolIds.get(message.toolCallId);
      if (toolCallId === undefined) {
        toolCallId = createId("tool") as ToolCallId;
        toolIds.set(message.toolCallId, toolCallId);
      }
      return { ...base, toolCallId } as Message;
    }
    return { ...base, content: remapSeedContent(message.content, toolIds), messageRevision: message.messageRevision ?? 0 } as Message;
  });
}

export function requestMessageContent(
  toolCalls: readonly StoredToolCall[],
  contentBlocks: readonly StreamBlock[] | undefined,
): Exclude<AssistantContent, string>[number][] {
  const toolUse = (tc: StoredToolCall, signature?: string) => ({
    type: "tool_use" as const,
    toolCallId: tc.id,
    ...(tc.providerToolCallId !== undefined ? { providerToolCallId: tc.providerToolCallId } : {}),
    name: tc.name ?? tc.title ?? "tool",
    input: clone(tc.args !== undefined ? tc.args : (tc.rawInput !== undefined ? tc.rawInput : {})),
    ...(signature ? { signature } : {}),
  });
  if (!contentBlocks) return toolCalls.map((tc) => toolUse(tc));
  const reserved = new Map(toolCalls.map((tc) => [tc.providerToolCallId ?? tc.id, tc]));
  const parts: Exclude<AssistantContent, string>[number][] = [];
  for (const block of contentBlocks) {
    if (block.type === "text") parts.push({ type: "text", text: block.text });
    else if (block.type === "thinking") parts.push({ type: "thinking", thinking: block.thinking, ...(block.signature ? { signature: block.signature } : {}) });
    else if (block.type === "tool_call") {
      const tc = reserved.get(block.id);
      if (tc) { reserved.delete(block.id); parts.push(toolUse(tc, block.signature)); }
    }
  }
  for (const tc of reserved.values()) parts.push(toolUse(tc));
  return parts;
}

export function buildDurableEvent(base: DurableEventBase, draft: EventDraft): DurableRunEvent {
  switch (draft.kind) {
    case "run_state_changed":
      return {
        ...base, kind: "run_state_changed", from: draft.from, to: draft.to,
        ...(draft.to === "input_required" ? { interactions: clone(draft.interactions ?? []), answers: clone(draft.answers ?? {}) } : {}),
        ...(draft.to === "completed" && draft.outcome ? { outcome: draft.outcome, ...(draft.output ? { output: draft.output } : {}) } : {}),
        ...(draft.to === "failed" && draft.failure ? { failure: draft.failure as never, ...(draft.failure.withdrawnInput ? { withdrawnInput: draft.failure.withdrawnInput } : {}) } : {}),
        ...(draft.to === "cancelled" && draft.reason ? { reason: draft.reason } : {}),
      } as DurableRunEvent;
    case "message_committed":
      return { ...base, kind: "message_committed", message: draft.message };
    case "message_revised":
      return {
        ...base, kind: "message_revised", message: draft.message, previousRevision: draft.previousRevision,
        invalidatedRunIds: draft.invalidatedRunIds, targetRunId: draft.targetRunId, cutoffSequenceWithinRun: draft.cutoffSequenceWithinRun,
      };
    case "tool_state_changed": {
      const tc = draft.toolCall;
      const acpToolCall: AcpToolCall = {
        toolCallId: tc.toolCallId ?? tc.id, title: tc.title ?? tc.name ?? tc.toolCallId,
        kind: tc.kind ?? "other", status: tc.status ?? (tc.state as ToolCallStatus),
        ...(tc.content ? { content: clone(tc.content) } : {}),
        ...(tc.locations ? { locations: clone(tc.locations) } : {}),
        ...(tc.rawInput !== undefined ? { rawInput: clone(tc.rawInput) } : {}),
        ...(tc.rawOutput !== undefined ? { rawOutput: clone(tc.rawOutput) } : {}),
        ...(tc._meta ? { _meta: clone(tc._meta) } : {}),
      };
      return {
        ...base, kind: "tool_state_changed", transition: draft.transition, toolCall: acpToolCall,
        ...(tc.external ? { external: true } : {}),
        ...(tc.contentIndex === undefined ? {} : { contentIndex: tc.contentIndex }),
      } as DurableRunEvent;
    }
    case "phase_entered":
      return { ...base, kind: "phase_entered", executionId: draft.executionId, phaseId: draft.phaseId, visit: draft.visit };
  }
}

export function buildEventBase(input: {
  id: EventId; cursor: EventCursor; createdAt: string;
  run: Pick<RunRecord, "agentId" | "id" | "metadata">; runRevision: number;
}): DurableEventBase {
  return {
    id: input.id, schemaVersion: 1, cursor: input.cursor, durability: "durable",
    agentId: input.run.agentId, runId: input.run.id, runRevision: input.runRevision,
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
  agentId: AgentId; seed?: readonly Message[]; runs: readonly RunRecord[]; messages: readonly Message[]; beforeSequence: number;
}): readonly Message[] {
  return [
    ...(input.seed ?? []),
    ...input.runs
      .filter((r) => r.agentId === input.agentId && r.agentSequence <= input.beforeSequence)
      .sort((a, b) => a.agentSequence - b.agentSequence)
      .flatMap((r) => input.messages.filter((m) => m.runId === r.id).sort((a, b) => a.sequenceWithinRun - b.sequenceWithinRun)),
  ].map((m) => ({ ...m, messageRevision: m.messageRevision ?? 0 }));
}

function buildInteractionRecord(
  run: Pick<RunRecord, "id" | "agentId">, interaction: RunInteraction, status: "answered" | "replied" | "cancelled",
  input: { answer?: JsonValue; reply?: string; answerMetadata?: JsonObject; contexts?: readonly ContextCandidate[]; configuration?: ContextConfiguration; sequenceWithinRun: number; now?: string },
): InteractionRecord {
  return {
    id: interaction.id as unknown as MessageId, agentId: run.agentId, runId: run.id, role: "interaction",
    interactionId: interaction.id, kind: interaction.kind, prompt: interaction.prompt, phase: interaction.phase, status,
    ...(input.answer !== undefined ? { answer: clone(input.answer) } : {}),
    ...(input.reply !== undefined ? { reply: input.reply } : {}),
    ...(input.answerMetadata !== undefined ? { answerMetadata: clone(input.answerMetadata) } : {}),
    ...(input.contexts !== undefined && input.contexts.length > 0 ? { contexts: clone(input.contexts) } : {}),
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
    state: { ...run.checkpoint!.state, interactions: { ...stored, requests: stored.requests.map(updater) } },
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

function assertToolResultForCommit(input: { result: ToolResult; state: "completed" | "failed" | "indeterminate"; reason?: string }): void {
  assertToolExecutionResult(input.result);
  assertToolValue(input.result, "tool.result");
  const succeeded = "ok" in input.result ? input.result.ok : !input.result.isError;
  if (input.state === "completed" && !succeeded) throw new TypeError("completed ToolCall requires a successful result");
  if (input.state !== "completed" && succeeded) throw new TypeError(`${input.state} ToolCall requires a failed result`);
  if (input.state === "indeterminate" && (!input.reason || input.reason.trim().length === 0)) {
    throw new TypeError("indeterminate ToolCall requires a reason");
  }
}

function nextReadySequenceForRuns(runs: readonly RunRecord[], agentId: AgentId): number {
  let next = 0;
  for (const run of runs) {
    if (run.agentId === agentId && Number.isSafeInteger(run.readySequence) && run.readySequence >= 0) {
      next = Math.max(next, run.readySequence + 1);
    }
  }
  return next;
}

function applyToolMetadataPatch(tc: StoredToolCall, patch: {
  title?: string; kind?: ToolKind; locations?: ToolCallLocation[]; content?: ToolCallContent[]; _meta?: JsonObject;
}): void {
  if (patch.title !== undefined) tc.title = patch.title;
  if (patch.kind !== undefined) tc.kind = patch.kind;
  if (patch.locations !== undefined) tc.locations = clone(patch.locations);
  if (patch.content !== undefined) tc.content = clone(patch.content);
  if (patch._meta !== undefined) tc._meta = { ...(tc._meta ?? {}), ...clone(patch._meta) };
}

/** Single domain core for all DurableStore implementations. */
export class DurableStoreCore implements DurableStore {
  constructor(
    readonly repo: StoreRepository,
    private readonly beforeOpenOwner?: () => void,
    private readonly checkOpen?: () => void,
  ) {}

  private readClone<T>(value: T): T {
    return this.repo.returnsFreshObjects ? value : clone(value);
  }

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
            expiresAt: state.lease.expiresAt, retryAfterMs: Math.max(1, Date.parse(state.lease.expiresAt) - now),
          });
        }
        const renewed = computeNextOwnerLease({ incarnation, ownerId: input.ownerId, epoch: state.epoch, leaseMs: input.leaseMs, now });
        this.repo.setOwnerState({ ...state, lease: renewed });
        return renewed;
      }
      const previousEpoch = state.epoch;
      const epoch = previousEpoch + 1;
      const nextLease = computeNextOwnerLease({ incarnation, ownerId: input.ownerId, epoch, leaseMs: input.leaseMs, now });
      this.repo.setOwnerState({ lease: nextLease, epoch, releasedEpoch: state.releasedEpoch });
      if (previousEpoch > 0) this.interruptRunsForOwner(previousEpoch, "The previous Runtime owner expired or closed.");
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
      const renewed = computeNextOwnerLease({ incarnation: this.repo.incarnation(), ownerId: state.lease!.ownerId, epoch: state.epoch, leaseMs });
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

  // --- Shared transaction, receipt & event helpers ---

  private withWrite<T>(lease: OwnerLease, fn: () => T): T {
    this.checkOpen?.();
    return this.repo.withWrite(() => { assertOwner(lease, this.repo.getOwnerState().lease); return fn(); });
  }

  private withRead<T>(lease: OwnerLease, fn: () => T): T {
    this.checkOpen?.();
    return this.repo.withRead(() => { assertOwner(lease, this.repo.getOwnerState().lease); return fn(); });
  }

  private withOp<T>(lease: OwnerLease, key: string, payload: string, fn: () => T, afterWrite?: (result: T) => void): T {
    return this.withWrite(lease, () => {
      const replay = this.replayOperation(key, payload);
      if (replay !== undefined) return replay as T;
      const result = fn();
      this.writeOperationReceipt(key, payload, result);
      afterWrite?.(result);
      return clone(result);
    });
  }

  private withRunOp<T>(
    lease: OwnerLease, key: string, payload: string, runId: RunId, expectedRevision: number,
    states: readonly RunState[], fn: (existing: StoredRun) => T, afterWrite?: (result: T) => void,
  ): T {
    return this.withOp(lease, key, payload, () => {
      const existing = this.requireRun(runId);
      assertRunRevision(existing, expectedRevision);
      assertRunState(existing, states);
      return fn(existing);
    }, afterWrite);
  }

  private withExecOp<T>(
    lease: OwnerLease, key: string, payload: string, runId: RunId, expectedRevision: number,
    execution: ExecutionToken, states: readonly RunState[], fn: (existing: StoredRun) => T,
    options?: { allowedPendingToolCallIds?: readonly ToolCallId[]; checkNoOpenTools?: boolean; afterWrite?: (result: T) => void },
  ): T {
    return this.withOp(lease, key, payload, () => {
      const existing = this.requireRun(runId);
      assertRunRevision(existing, expectedRevision);
      assertRunExecution(existing, execution, this.repo.getOwnerState().epoch);
      assertRunState(existing, states);
      if (options?.checkNoOpenTools) {
        assertNoOpenTools(existing, this.repo.listToolCallsForRun(existing.id), options.allowedPendingToolCallIds ?? []);
      }
      return fn(existing);
    }, options?.afterWrite);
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

  private requireToolForRun(run: StoredRun, toolCallId: ToolCallId, ok: (tc: StoredToolCall) => boolean): StoredToolCall {
    const tc = this.repo.getToolCall(toolCallId);
    if (!tc || tc.runId !== run.id || !ok(tc)) throw runConflict(run);
    return tc;
  }

  private nextReady(agentId: AgentId): number {
    return nextReadySequenceForRuns(this.repo.listRuns({ agentId }), agentId);
  }

  private bumpRun(run: StoredRun, now = createTimestamp()): string {
    run.revision += 1;
    run.updatedAt = now;
    this.repo.upsertRun(run);
    return now;
  }

  private emitMessage(run: StoredRun, message: Message): void {
    this.repo.upsertMessage(message);
    this.repo.appendEvent(run, run.revision, { kind: "message_committed", runId: run.id, runRevision: run.revision, message });
  }

  private emitStateChange(
    run: StoredRun, from: RunState | null, to: RunState,
    extra: Partial<Pick<Extract<EventDraft, { kind: "run_state_changed" }>, "prompt" | "outcome" | "output" | "failure" | "reason" | "interactions" | "answers">> = {},
  ): void {
    this.repo.appendEvent(run, run.revision, { kind: "run_state_changed", runId: run.id, runRevision: run.revision, from, to, ...extra });
  }

  private emitToolChange(run: StoredRun, from: ToolCallStatus | null, to: ToolCallStatus, toolCall: StoredToolCall): DurableRunEvent {
    this.repo.upsertToolCall(toolCall);
    return this.repo.appendEvent(run, run.revision, { kind: "tool_state_changed", runId: run.id, runRevision: run.revision, transition: { from, to }, toolCall });
  }

  private assertEventCursor(cursor: EventCursor): number {
    const seq = parseEventCursor(cursor, this.repo.incarnation());
    if (seq < this.repo.retentionFloor() - 1) throw new RuntimeError("invalid_cursor", { cursorType: "event", reason: "expired" });
    if (seq > this.repo.eventSequence()) throw new RuntimeError("invalid_cursor", { cursorType: "event", reason: "beyond_waterline" });
    return seq;
  }

  private replayIdempotency(scope: readonly string[], payload: string): unknown | undefined {
    const receipt = this.repo.getIdempotency(encodeIdempotencyScope(this.repo.incarnation(), scope as never));
    if (!receipt) return undefined;
    if (receipt.payload !== payload) {
      throw new RuntimeError("idempotency_conflict", { scope: scope[0] as "create_agent" | "update_agent_config" | "start_run", idempotencyKey: scope.at(-1)! });
    }
    return clone(receipt.result);
  }

  private writeIdempotency(scope: readonly string[], payload: string, result: unknown): void {
    this.repo.putIdempotency(encodeIdempotencyScope(this.repo.incarnation(), scope as never), { payload, result: clone(result) });
  }

  private replayOperation(key: string, payload: string): unknown | undefined {
    const receipt = this.repo.getOperationReceipt(key);
    if (!receipt) return undefined;
    if (receipt.payload !== payload) throw new Error(`Idempotency payload conflict for ${key}.`);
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
      if (isOperationReceiptForRun(key, runId, receipt.result)) this.repo.deleteOperationReceipt(key);
    }
  }

  private dropSettledClaimReceipts(): void {
    const live = new Set<string>();
    for (const r of this.repo.listRuns()) {
      if ((r.state === "running" || r.state === "input_required") && r.execution) live.add(String(r.execution.executionId));
    }
    for (const [key] of this.repo.listOperationReceipts()) {
      if (key.startsWith("claim:") && !live.has(key.slice("claim:".length))) this.repo.deleteOperationReceipt(key);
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
    const createdAt = createTimestamp();
    const message: Message = {
      id: createId("msg") as MessageId, agentId: run.agentId, runId: run.id, role: "tool",
      content: [{ type: "tool_result", toolCallId: toolCall.id, providerToolCallId: toolCall.providerToolCallId, result: clone(result) }],
      sequenceWithinRun: sequence, createdAt,
    };
    const from = (toolCall.status ?? toolCall.state ?? "in_progress") as ToolCallStatus;
    const nextTc: StoredToolCall = {
      ...clone(toolCall), status: "failed", state: "failed",
      result: { toolCallId: toolCall.id, toolName: toolCall.name ?? toolCall.title, ...result },
      resultMessageId: message.id, reason, updatedAt: createdAt,
    };
    run.revision += 1;
    run.updatedAt = createdAt;
    this.repo.upsertMessage(message);
    this.emitToolChange(run, from, "failed", nextTc);
    this.repo.appendEvent(run, run.revision, { kind: "message_committed", runId: run.id, runRevision: run.revision, message });
    return nextTc;
  }

  private cancelOpenInteractions(run: StoredRun, baseSequence: number): number {
    const open = run.openInteractions ?? [];
    if (open.length === 0) return baseSequence;
    let sequence = baseSequence;
    for (const interaction of open) {
      this.emitMessage(run, buildInteractionRecord(run, interaction, "cancelled", { sequenceWithinRun: sequence++ }));
    }
    const cancelled = new Set(open.map(({ id }) => id));
    mapCheckpointInteractions(run, (req) => cancelled.has(req.id) ? { ...req, status: "cancelled" as const } : req);
    delete run.openInteractions;
    delete run.interactionAnswers;
    return sequence;
  }

  private failRun(run: StoredRun, from: RunState, failure: RunFailure, execution?: ExecutionToken): void {
    run.state = "failed";
    run.failure = failure;
    delete run.cancellationReason;
    delete run.execution;
    this.bumpRun(run);
    this.emitStateChange(run, from, "failed", { failure });
    this.dropClaimReceipt(execution);
  }

  private interruptRunsForOwner(ownerEpoch: number, message: string): void {
    for (const existing of this.repo.listRuns()) {
      if (!existing.execution || existing.execution.ownerEpoch > ownerEpoch) continue;
      if (existing.state !== "running" && existing.state !== "input_required") continue;
      const run = clone(existing);
      const from = run.state;
      const execution = run.execution!;
      const activeToolCalls = this.repo.listToolCallsForRun(run.id).filter((tc) => tc.executionId === execution.executionId && isOpenTool(tc));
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
      this.failRun(run, from, failure, execution);
      this.dropRunOperationReceipts(run.id);
    }
  }

  // --- Agent & Config Operations ---

  createAgentWithConfiguration(lease: OwnerLease, input: Parameters<OwnedStore["createAgentWithConfiguration"]>[0]): AgentRecord {
    return this.withWrite(lease, () => {
      const config = parseAgentConfig(input.configuration);
      const configDigest = canonicalAgentConfigDigest(config);
      const scope = createIdempotencyScope("create_agent", input.idempotencyKey);
      const payload = canonicalJson({
        ...(input.agentId === undefined ? {} : { agentId: input.agentId }),
        ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
        ...(input.parentAgentId === undefined ? {} : { parentAgentId: input.parentAgentId }),
        configDigest,
        ...(input.historySeed === undefined ? {} : { historySeed: input.historySeed }),
        ...(input.compaction === undefined ? {} : { compaction: input.compaction }),
        ...(input.workingSet === undefined ? {} : { workingSetDigest: input.workingSet.workingSetDigest }),
      } as never);
      const replay = this.replayIdempotency(scope, payload);
      if (replay !== undefined) return replay as AgentRecord;
      if (input.parentAgentId !== undefined) this.requireAgent(input.parentAgentId);
      const now = createTimestamp();
      const agentId = input.agentId ?? (createId("agt") as AgentId);
      if (this.repo.getAgent(agentId)) throw new RuntimeError("idempotency_conflict", { scope: "create_agent", idempotencyKey: input.idempotencyKey });

      let boundScope: ScopeRef | undefined;
      let historySeed = input.historySeed;
      let compaction = input.compaction;
      if (input.workingSet !== undefined) {
        const ws = input.workingSet;
        if (ws.configDigest !== configDigest || canonicalAgentConfigDigest(ws.configuration) !== configDigest) {
          throw new RuntimeError("invalid_argument", {
            argument: "workingSet.configuration",
            reason: "Working Set configuration does not match Agent configuration.",
          });
        }
        boundScope = normalizeScopeRef(ws.scope, "workingSet.scope");
        const tokenMap = new Map<string, ConfigToken>();
        for (const item of ws.snapshots) {
          if (tokenMap.has(item.token)) {
            throw new RuntimeError("invalid_argument", {
              argument: "workingSet.snapshots",
              reason: `Duplicate snapshot token "${item.token}" in Working Set.`,
            });
          }
          if (configurationSnapshotDigest(item.snapshot) !== item.digest) {
            throw new RuntimeError("invalid_argument", {
              argument: "workingSet.snapshots",
              reason: `Snapshot "${item.token}" failed digest verification.`,
            });
          }
          tokenMap.set(item.token, this.repo.putSnapshot(agentId, item.snapshot));
        }
        const remapToken = (oldToken: ConfigToken): ConfigToken => {
          const mapped = tokenMap.get(String(oldToken));
          if (!mapped) {
            throw new RuntimeError("invalid_argument", {
              argument: "workingSet.snapshots",
              reason: `Dangling snapshot token reference "${oldToken}" in Working Set.`,
            });
          }
          return mapped;
        };
        historySeed = ws.activeMessages.map((msg) =>
          msg.configuration === undefined
            ? msg
            : { ...msg, configuration: { ...msg.configuration, token: remapToken(msg.configuration.token) } },
        );
        compaction = ws.compaction === undefined
          ? undefined
          : (() => {
              const { coveredThrough: _omit, ...rest } = ws.compaction;
              return rest.configuration === undefined
                ? rest
                : { ...rest, configuration: { ...rest.configuration, token: remapToken(rest.configuration.token) } };
            })();
      }

      const agent: StoredAgent = {
        id: agentId,
        ...(input.metadata ? { metadata: clone(input.metadata) } : {}),
        ...(input.parentAgentId === undefined ? {} : { parentAgentId: input.parentAgentId }),
        currentConfig: clone(config),
        ...(boundScope === undefined ? {} : { scope: clone(boundScope) }),
        createdAt: now, activatedAt: now, updatedAt: now,
      };
      this.repo.upsertAgent(agent, 0);
      if (historySeed?.length) this.repo.putHistorySeed(agent.id, materializeHistorySeed(agent.id, historySeed));
      if (compaction !== undefined) {
        if (compaction.id.trim().length === 0 || compaction.summary.trim().length === 0) {
          throw new TypeError("context compaction id and summary must be non-empty");
        }
        this.repo.upsertContextCompaction({ ...clone(compaction), agentId: agent.id });
      }
      this.writeIdempotency(scope, payload, agent);
      this.repo.ensureAgentArchive?.(agent.id);
      return clone(agent);
    });
  }

  updateAgentConfig(lease: OwnerLease, input: Parameters<OwnedStore["updateAgentConfig"]>[0]): AgentRecord {
    return this.withWrite(lease, () => {
      const agent = this.requireAgent(input.agentId);
      const config = parseAgentConfig(input.configuration);
      const scope = createIdempotencyScope("update_agent_config", input.agentId, input.idempotencyKey);
      const payload = canonicalAgentConfigDigest(config);
      const replay = this.replayIdempotency(scope, payload);
      if (replay !== undefined) return replay as AgentRecord;
      const updated: StoredAgent = {
        ...clone(agent),
        currentConfig: clone(config),
        updatedAt: createTimestamp(),
      };
      this.repo.upsertAgent(updated, this.repo.getAgentSequence(input.agentId));
      this.writeIdempotency(scope, payload, updated);
      this.repo.ensureAgentArchive?.(input.agentId);
      return clone(updated);
    });
  }

  getSnapshot(lease: OwnerLease, agentId: AgentId, token: ConfigToken): ConfigurationSnapshot | undefined {
    return this.withRead(lease, () => this.repo.getSnapshot(agentId, token));
  }

  deleteAgent(lease: OwnerLease, input: AgentDeletionRequest): void {
    this.withWrite(lease, () => {
      if (input.confirmation !== "agent-delete-v1") throw new TypeError("Agent deletion requires the agent-delete-v1 confirmation token");
      this.requireAgent(input.agentId);
      const runs = this.repo.listRuns({ agentId: input.agentId });
      const expected = new Set(input.expectedRunIds.map(String));
      const actual = new Set(runs.map((r) => String(r.id)));
      if (expected.size !== actual.size || [...actual].some((id) => !expected.has(id))) {
        throw new RuntimeError("run_state_conflict", { runId: runs[0]?.id ?? input.expectedRunIds[0] ?? "unknown", expected: [], actual: "cancelled" });
      }
      const runIds = new Set(runs.map((r) => r.id));
      this.repo.deleteSnapshotsForAgent(input.agentId);
      this.repo.deleteAgent(input.agentId);
      this.repo.deleteHistorySeed(input.agentId);
      this.repo.deleteContextCompaction(input.agentId);
      this.repo.deleteMessagesForAgent(input.agentId);
      this.repo.deleteToolCallsForAgent(input.agentId);
      this.repo.deleteEventsForAgent(input.agentId);
      this.repo.deleteRunsForAgent(input.agentId);
      this.repo.deleteIdempotencyForAgent(input.agentId, runIds);
      for (const [key, receipt] of this.repo.listOperationReceipts()) {
        if (key.includes(input.agentId) || [...runIds].some((runId) => isOperationReceiptForRun(key, runId, receipt.result))) {
          this.repo.deleteOperationReceipt(key);
        }
      }
      this.repo.deleteContextArchive?.(input.agentId);
    });
  }

  // --- Context & History ---

  contextStatus(lease: OwnerLease, agentId: AgentId, contextWindow: number): ContextStatus {
    return this.withRead(lease, () => {
      if (!Number.isFinite(contextWindow) || contextWindow <= 0) throw new TypeError("contextWindow must be a positive finite number");
      this.requireAgent(agentId);
      const tokens = estimateMessageTokens(this.activeHistory(agentId, Number.MAX_SAFE_INTEGER));
      const record = this.repo.getContextCompaction(agentId);
      const floored = Math.floor(contextWindow);
      return {
        tokens, contextWindow: floored, percent: Math.round((tokens / contextWindow) * 100),
        thresholdTokens: Math.max(0, floored - 16_384), estimated: true,
        ...(record?.coveredThrough ? { coveredThrough: clone(record.coveredThrough) } : {}),
      };
    });
  }

  getContextCompaction(lease: OwnerLease, agentId: AgentId): ContextCompactionRecord | undefined {
    return this.withRead(lease, () => {
      this.requireAgent(agentId);
      const record = this.repo.getContextCompaction(agentId);
      return record ? this.readClone(record) : undefined;
    });
  }

  activeMessagesAfterCompaction(lease: OwnerLease, agentId: AgentId): { compaction?: ContextCompactionRecord; messages: readonly Message[] } {
    return this.withRead(lease, () => {
      this.requireAgent(agentId);
      const record = this.repo.getContextCompaction(agentId);
      if (!record?.coveredThrough) {
        return {
          ...(record ? { compaction: this.readClone(record) } : {}),
          messages: this.readClone(this.activeHistory(agentId, Number.MAX_SAFE_INTEGER)),
        };
      }
      const bounded = this.repo.listMessagesForAgentAfterCompaction?.(agentId, record.coveredThrough.messageId);
      if (bounded) {
        return {
          compaction: this.readClone(record),
          messages: this.readClone(bounded.messages),
        };
      }
      const history = this.activeHistory(agentId, Number.MAX_SAFE_INTEGER);
      const coveredIdx = history.findIndex((m) => m.id === record.coveredThrough!.messageId);
      return {
        compaction: this.readClone(record),
        messages: this.readClone(coveredIdx >= 0 ? history.slice(coveredIdx + 1) : history),
      };
    });
  }

  contextMessages(lease: OwnerLease, agentId: AgentId, recentTokenBudget = 20_000): readonly Message[] {
    return this.withRead(lease, () => {
      if (!Number.isFinite(recentTokenBudget) || recentTokenBudget <= 0) throw new TypeError("recentTokenBudget must be a positive finite number");
      this.requireAgent(agentId);
      const record = this.repo.getContextCompaction(agentId);
      if (!record) return this.readClone(this.activeHistory(agentId, Number.MAX_SAFE_INTEGER));
      let suffix: readonly Message[];
      let covered: Message | undefined;
      let fallbackLastRunId: RunId | undefined;
      const bounded = record.coveredThrough
        ? this.repo.listMessagesForAgentAfterCompaction?.(agentId, record.coveredThrough.messageId)
        : undefined;
      if (bounded) {
        suffix = bounded.messages;
        covered = bounded.coveredMessage;
        fallbackLastRunId = suffix.at(-1)?.runId;
      } else {
        const history = this.activeHistory(agentId, Number.MAX_SAFE_INTEGER);
        const coveredIdx = record.coveredThrough ? history.findIndex((m) => m.id === record.coveredThrough!.messageId) : -1;
        suffix = coveredIdx >= 0 ? history.slice(coveredIdx + 1) : history;
        covered = record.coveredThrough ? history.find((m) => m.id === record.coveredThrough!.messageId) : undefined;
        fallbackLastRunId = history.at(-1)?.runId;
      }
      const recent: Message[] = [];
      let tokens = 0;
      for (let i = suffix.length - 1; i >= 0; i -= 1) {
        const msg = suffix[i]!;
        const msgTokens = estimateMessageTokens([msg]);
        if (recent.length > 0 && tokens + msgTokens > recentTokenBudget) break;
        recent.unshift(msg);
        tokens += msgTokens;
      }
      const summary: Message = {
        id: `context-summary:${record.id}` as MessageId, agentId,
        runId: (covered?.runId ?? fallbackLastRunId ?? `context:${agentId}`) as RunId,
        role: "assistant", content: `[Context summary]\n\n${record.summary}`,
        sequenceWithinRun: covered?.sequenceWithinRun ?? 0, createdAt: record.createdAt,
        metadata: { kind: "context_summary", compactionId: record.id },
        ...(record.configuration === undefined ? {} : { configuration: { ...record.configuration, prefix: true as const } }),
      };
      return this.readClone([summary, ...recent]);
    });
  }

  commitContextCompaction(lease: OwnerLease, record: ContextCompactionRecord): ContextCompactionRecord {
    return this.withWrite(lease, () => {
      if (record.id.trim().length === 0 || record.summary.trim().length === 0) throw new TypeError("context compaction id and summary must be non-empty");
      this.requireAgent(record.agentId);
      const next = clone(record);
      this.repo.upsertContextCompaction(next);
      return clone(next);
    });
  }

  private activeHistory(agentId: AgentId, beforeSequence: number): readonly Message[] {
    return buildActiveHistory({
      agentId, seed: this.repo.getHistorySeed(agentId),
      runs: this.repo.listRuns({ agentId }), messages: this.repo.listMessagesForAgent(agentId), beforeSequence,
    });
  }

  // --- Message Revision ---

  reviseMessage(lease: OwnerLease, input: Parameters<OwnedStore["reviseMessage"]>[0]): MessageRevisionResult {
    if (!Number.isInteger(input.expectedMessageRevision) || input.expectedMessageRevision < 0) {
      throw new TypeError("expectedMessageRevision must be a non-negative integer");
    }
    if (typeof input.operationId !== "string" || input.operationId.length === 0) throw new TypeError("operationId must be non-empty");
    const normalized = normalizeUserInput({ content: input.content });
    const operationKey = `revise_message:${input.agentId}:${input.operationId}`;
    const operationPayload = canonicalJson([input.messageId, input.expectedMessageRevision, normalized, input.effectDigestConfirmation ?? null] as never);
    return this.withOp(lease, operationKey, operationPayload, () => {
      const agent = this.requireAgent(input.agentId);
      const seed = this.repo.getHistorySeed(agent.id);
      const runs = this.repo.listRuns({ agentId: agent.id });
      const messages = this.repo.listMessagesForAgent(agent.id);
      const toolCalls = this.repo.listToolCallsForAgent(agent.id);
      const compaction = this.repo.getContextCompaction(agent.id);
      const conflict = (actual: number) => new RuntimeError("message_revision_conflict", {
        agentId: agent.id, messageId: input.messageId, expected: input.expectedMessageRevision, actual,
      });

      const original = messages.find(({ id }) => id === input.messageId) ?? seed.find(({ id }) => id === input.messageId);
      if (!original || original.agentId !== agent.id || original.role !== "user") throw conflict(-1);
      if (compaction?.coveredThrough) {
        const history = buildActiveHistory({ agentId: agent.id, seed, runs, messages, beforeSequence: Number.MAX_SAFE_INTEGER });
        const coveredIdx = history.findIndex((m) => m.id === compaction.coveredThrough!.messageId);
        const origIdx = history.findIndex((m) => m.id === original.id);
        if (coveredIdx >= 0 && origIdx >= 0 && origIdx <= coveredIdx) {
          throw new RuntimeError("message_history_compacted", { agentId: agent.id, messageId: original.id });
        }
      }
      const actualRevision = original.messageRevision ?? 0;
      if (actualRevision !== input.expectedMessageRevision) throw conflict(actualRevision);
      const targetRun = runs.find((r) => r.id === original.runId);
      if (!targetRun && !seed.some(({ id }) => id === original.id)) throw conflict(actualRevision);

      const affectedRuns = runs.filter((r) => r.agentSequence >= (targetRun?.agentSequence ?? -1)).sort((a, b) => a.agentSequence - b.agentSequence);
      const affectedRunIds = affectedRuns.map((r) => r.id);
      const affectedRunSet = new Set(affectedRunIds);
      const affectedTools = toolCalls.filter((tc) => affectedRunSet.has(tc.runId)).sort((a, b) => a.id.localeCompare(b.id));
      const effectDigest = affectedTools.length > 0 ? digestToolEffects(affectedTools) : undefined;
      if (effectDigest !== undefined && input.effectDigestConfirmation !== effectDigest) {
        throw new RuntimeError("tool_effect_confirmation_required", {
          agentId: agent.id, messageId: input.messageId, effectDigest, toolCallIds: affectedTools.map((tc) => tc.id),
        });
      }

      const timestamp = createTimestamp();
      const agentSequence = this.repo.getAgentSequence(agent.id);
      const pinned = targetRun?.pinnedConfigToken;
      const replacementRun: StoredRun = {
        id: createId("run") as RunId, agentId: agent.id, agentSequence,
        readySequence: nextReadySequenceForRuns(runs, agent.id), revision: 0, state: "queued",
        input: targetInput(normalized, original.metadata), initialMessageId: original.id,
        scope: clone(targetRun?.scope ?? agent.scope ?? []),
        ...(targetRun?.cwd === undefined ? {} : { cwd: targetRun.cwd }),
        ...(pinned === undefined ? {} : { pinnedConfigToken: pinned }),
        createdAt: timestamp, updatedAt: timestamp,
      };
      this.repo.upsertAgent(agent, agentSequence + 1);

      for (const existing of affectedRuns) {
        const run = clone(existing);
        const previousState = run.state;
        const priorExecution = run.execution;
        run.invalidatedBy = { messageId: original.id, messageRevision: actualRevision + 1 };
        if (run.state === "running" || run.state === "queued" || run.state === "input_required") {
          if (run.state === "running") {
            let seq = messages.filter((m) => m.runId === run.id).length;
            for (const tc of toolCalls.filter((c) => c.runId === run.id && c.executionId === priorExecution?.executionId && isOpenTool(c))) {
              this.interruptToolCall(run, tc, "Run superseded by Message revision.", seq++);
            }
          } else {
            delete run.openInteractions; delete run.interactionAnswers; delete run.checkpoint;
          }
          delete run.execution;
          run.state = "cancelled";
          run.cancellationReason = "Run superseded by Message revision.";
          this.bumpRun(run, timestamp);
          this.emitStateChange(run, previousState, "cancelled", { reason: run.cancellationReason });
          this.dropClaimReceipt(priorExecution);
          if (previousState !== "cancelled") this.dropRunOperationReceipts(run.id);
        } else {
          this.bumpRun(run, timestamp);
        }
      }

      const deletedMessageIds = [...new Set(messages
        .filter((m) => affectedRunSet.has(m.runId) && (m.runId !== original.runId || m.sequenceWithinRun > original.sequenceWithinRun))
        .map((m) => m.id))];
      if (deletedMessageIds.length > 0) this.repo.deleteMessages(deletedMessageIds);

      const revisedMessage: UserMessage & Readonly<{ messageRevision: number }> = {
        ...clone(original), runId: replacementRun.id, content: userInputContent(normalized),
        messageRevision: actualRevision + 1, sequenceWithinRun: 0, createdAt: timestamp,
      };
      const seedIndex = seed.findIndex(({ id }) => id === original.id);
      if (seedIndex >= 0) this.repo.putHistorySeed(agent.id, seed.slice(0, seedIndex));

      this.repo.upsertRun(replacementRun);
      this.repo.upsertMessage(revisedMessage);
      this.emitStateChange(replacementRun, null, "queued");
      this.repo.appendEvent(replacementRun, replacementRun.revision, {
        kind: "message_revised", runId: replacementRun.id, runRevision: replacementRun.revision,
        message: revisedMessage, previousRevision: actualRevision, invalidatedRunIds: affectedRunIds,
        targetRunId: original.runId, cutoffSequenceWithinRun: original.sequenceWithinRun,
      });

      return {
        message: clone(revisedMessage), replacementRun: clone(replacementRun),
        invalidatedRunIds: affectedRunIds, affectedToolCallIds: affectedTools.map((tc) => tc.id),
        ...(effectDigest === undefined ? {} : { effectDigest }),
      };
    });
  }

  // --- Run Lifecycle ---

  private currentHistoryHead(agentId: AgentId): Readonly<{ id: MessageId; revision: number }> | null {
    const messages = this.activeHistory(agentId, Number.MAX_SAFE_INTEGER);
    const last = messages.at(-1);
    return last ? { id: last.id, revision: last.messageRevision ?? 0 } : null;
  }

  private assertPreparedTurnFresh(agent: StoredAgent, runId: RunId, runState: RunState, turn: PreparedTurn, checkConfig: boolean): void {
    if (checkConfig && canonicalAgentConfigDigest(agent.currentConfig) !== turn.expectedConfigDigest) {
      throw new RuntimeError("run_state_conflict", { runId, expected: [runState], actual: runState });
    }
    const head = this.currentHistoryHead(agent.id);
    const expected = turn.expectedHistoryHead;
    if ((head === null) !== (expected === null) || (head && expected && (head.id !== expected.id || head.revision !== expected.revision))) {
      throw new RuntimeError("run_state_conflict", { runId, expected: [runState], actual: runState });
    }
  }

  createRun(lease: OwnerLease, input: Parameters<OwnedStore["createRun"]>[0]): RunRecord {
    return this.withWrite(lease, () => {
      const agent = this.requireAgent(input.agentId);
      if (input.phasePayload !== undefined && input.entryPhases !== undefined) {
        throw new TypeError("phasePayload and entryPhases are mutually exclusive");
      }
      const normalizedInput = normalizeUserInput(input.input);
      const normalizedTurnContexts = normalizeContextCandidates(input.turnContexts, "run.turnContexts");
      if (input.phasePayload !== undefined) assertJsonValue(input.phasePayload, "run.phasePayload");
      if (input.entryPhases !== undefined) assertEntryPhases(input.entryPhases, "run.entryPhases");
      const effectiveScope: ScopeRef = input.scope !== undefined
        ? normalizeScopeRef(input.scope, "run.scope")
        : (agent.scope ?? []);
      if (agent.scope !== undefined && scopeKey(agent.scope) !== scopeKey(effectiveScope)) {
        throw new RuntimeError("invalid_argument", {
          argument: "scope",
          reason: `Scope mismatch: Agent is bound to ${scopeKey(agent.scope)}, got ${scopeKey(effectiveScope)}.`,
        });
      }
      const idempScope = createIdempotencyScope("start_run", input.agentId, input.idempotencyKey);
      const payload = canonicalStartRunRequest(
        normalizedInput,
        input.metadata,
        input.phasePayload,
        input.entryPhases,
        effectiveScope,
        input.cwd,
        normalizedTurnContexts,
      );
      const replay = this.replayIdempotency(idempScope, payload);
      if (replay) return replay as RunRecord;

      const updatedAgent: StoredAgent = agent.scope === undefined
        ? { ...clone(agent), scope: clone(effectiveScope), updatedAt: createTimestamp() }
        : agent;

      const waitingRun = isControlMetadata(input.metadata) ? undefined : this.repo.findWaitingRun(input.agentId);
      if (waitingRun) {
        const run = clone(waitingRun);
        let sequence = this.repo.nextMessageSequence(run.id);
        const openInteractions = run.openInteractions ?? [];
        const atTurnBoundary = run.execution === undefined && openInteractions.some((i) => i.kind === "user_input" && i.turnBoundary === true);
        let boundaryConfiguration: ContextConfiguration | undefined;
        let boundaryTurnContexts: readonly ContextCandidate[] | undefined;
        if (atTurnBoundary && input.turn !== undefined) {
          this.assertPreparedTurnFresh(updatedAgent, run.id, run.state, input.turn, true);
          const token = this.repo.putSnapshot(run.agentId, input.turn.snapshot);
          run.pinnedConfigToken = token;
          if (input.turn.configuration !== undefined) {
            boundaryConfiguration = { ...clone(input.turn.configuration), token };
          }
          boundaryTurnContexts = input.turn.turnContexts;
        }
        const replyText = userInputReplyText(normalizedInput);
        const replyMetadata = userInputMetadata(normalizedInput);
        for (const interaction of openInteractions) {
          this.emitMessage(run, buildInteractionRecord(run, interaction, "replied", { reply: replyText, answerMetadata: replyMetadata, sequenceWithinRun: sequence++ }));
        }
        delete run.openInteractions;
        run.interactionAnswers = { ...(run.interactionAnswers ?? {}), ...Object.fromEntries(openInteractions.map(({ id }) => [id, { status: "replied", reply: replyText }])) };
        mapCheckpointInteractions(run, (req) => ({ ...req, status: "replied" as const, reply: replyText, ...(replyMetadata ? { answerMetadata: clone(replyMetadata) } : {}) }));
        const now = createTimestamp();
        const effectiveContexts = boundaryTurnContexts ?? normalizedTurnContexts;
        this.emitMessage(run, {
          id: createId("msg") as MessageId, agentId: run.agentId, runId: run.id, role: "user",
          content: userInputContent(normalizedInput),
          ...(replyMetadata ? { metadata: clone(replyMetadata) } : {}),
          ...(effectiveContexts && effectiveContexts.length > 0 ? { contexts: clone(effectiveContexts) } : {}),
          ...(boundaryConfiguration === undefined ? {} : { configuration: boundaryConfiguration }),
          sequenceWithinRun: sequence++, createdAt: now,
        });
        const held = run.execution !== undefined;
        if (!held) run.readySequence = this.nextReady(run.agentId);
        run.state = held ? "running" : "queued";
        if (agent.scope === undefined) {
          this.repo.upsertAgent(updatedAgent, this.repo.getAgentSequence(input.agentId));
        }
        this.bumpRun(run, now);
        this.emitStateChange(run, "input_required", run.state);
        this.writeIdempotency(idempScope, payload, run);
        return clone(run);
      }

      const now = createTimestamp();
      const agentSequence = this.repo.getAgentSequence(input.agentId);
      const runId = createId("run") as RunId;
      let pinnedConfigToken: ConfigToken | undefined;
      let pendingTurnContexts = normalizedTurnContexts;
      if (input.turn !== undefined) {
        this.assertPreparedTurnFresh(updatedAgent, runId, "queued", input.turn, true);
        pinnedConfigToken = this.repo.putSnapshot(input.agentId, input.turn.snapshot);
        pendingTurnContexts = input.turn.turnContexts;
      }
      const run: StoredRun = {
        id: runId, agentId: input.agentId, agentSequence,
        readySequence: this.nextReady(input.agentId), revision: 0, state: "queued",
        input: clone(normalizedInput),
        scope: clone(effectiveScope),
        ...(input.metadata !== undefined ? { metadata: clone(input.metadata) } : {}),
        ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
        ...(pendingTurnContexts !== undefined && pendingTurnContexts.length > 0 ? { turnContexts: clone(pendingTurnContexts) } : {}),
        ...(input.phasePayload === undefined ? {} : { phasePayload: clone(input.phasePayload) }),
        ...(input.entryPhases === undefined ? {} : { entryPhases: clone(input.entryPhases) }),
        ...(pinnedConfigToken === undefined ? {} : { pinnedConfigToken }),
        createdAt: now, updatedAt: now,
      };
      this.repo.upsertAgent(updatedAgent, agentSequence + 1);
      this.repo.upsertRun(run);
      this.emitStateChange(run, null, "queued");
      this.writeIdempotency(idempScope, payload, run);
      return clone(run);
    });
  }

  claimRun(lease: OwnerLease, input: Parameters<OwnedStore["claimRun"]>[0]): RunClaim {
    const executionId = input.executionId ?? (createId("exec") as ExecutionId);
    const key = `claim:${executionId}`;
    const payload = canonicalJson([
      input.runId,
      input.expectedRevision,
      input.messageId ?? null,
      input.turn ? {
        snapshotDigest: configurationSnapshotDigest(input.turn.snapshot),
        turnContexts: input.turn.turnContexts,
        configuration: input.turn.configuration ?? null,
      } : null,
    ] as never);
    return this.withRunOp(lease, key, payload, input.runId, input.expectedRevision, ["queued"], (existing) => {
      const agent = this.requireAgent(existing.agentId);
      const agentRuns = this.repo.listRuns({ agentId: existing.agentId });
      if (!isControlRun(existing) && agentRuns.some((c) => c.id !== existing.id && c.agentSequence < existing.agentSequence && !isTerminalRunState(c.state))) {
        throw runConflict(existing, ["queued"]);
      }
      if (agentRuns.some((c) => c.id !== existing.id && (c.state === "running" || (c.state === "input_required" && (c.execution !== undefined || !isControlRun(existing)))))) {
        throw runConflict(existing, ["queued"]);
      }
      const run = clone(existing);
      const execution: ExecutionToken = { runId: existing.id, executionId, ownerEpoch: this.repo.getOwnerState().epoch };
      let messageConfiguration: ContextConfiguration | undefined;
      if (input.turn !== undefined) {
        this.assertPreparedTurnFresh(agent, existing.id, existing.state, input.turn, !existing.pinnedConfigToken);
        const token = existing.pinnedConfigToken ?? this.repo.putSnapshot(existing.agentId, input.turn.snapshot);
        run.pinnedConfigToken = token;
        if (input.turn.configuration !== undefined) {
          messageConfiguration = { ...clone(input.turn.configuration), token };
        }
      }
      const now = createTimestamp();
      let initialMessage: Message | undefined;
      if (!run.checkpoint && !run.initialMessageId && (!isControlRun(run) || hasUserInput(run.input))) {
        const userInput = normalizeUserInput(run.input);
        const metadata = userInputMetadata(userInput);
        const turnContexts = input.turn?.turnContexts ?? run.turnContexts ?? [];
        initialMessage = {
          id: input.messageId ?? (createId("msg") as MessageId), agentId: run.agentId, runId: run.id, role: "user",
          content: userInputContent(userInput),
          ...(metadata ? { metadata: clone(metadata) } : {}),
          ...(turnContexts.length > 0 ? { contexts: clone(turnContexts) } : {}),
          ...(messageConfiguration === undefined ? {} : { configuration: messageConfiguration }),
          sequenceWithinRun: this.repo.nextMessageSequence(run.id), createdAt: now,
        };
        this.repo.upsertMessage(initialMessage);
        delete run.turnContexts;
      }
      run.state = "running";
      run.execution = clone(execution);
      this.bumpRun(run, now);
      if (initialMessage) this.repo.appendEvent(run, run.revision, { kind: "message_committed", runId: run.id, runRevision: run.revision, message: initialMessage });
      this.emitStateChange(run, "queued", "running");
      return { run: clone(run), execution: clone(execution), history: clone(this.activeHistory(run.agentId, run.agentSequence)) };
    });
  }

  failQueuedRun(lease: OwnerLease, input: Parameters<OwnedStore["failQueuedRun"]>[0]): RunRecord {
    const key = `queued_failure:${input.runId}:${input.expectedRevision}:${input.failure.code}`;
    return this.withRunOp(lease, key, canonicalJson(input.failure as never), input.runId, input.expectedRevision, ["queued"], (existing) => {
      const run = clone(existing);
      run.state = "failed";
      run.failure = clone(input.failure);
      this.bumpRun(run);
      this.emitStateChange(run, "queued", "failed", { failure: clone(input.failure) });
      return clone(run);
    }, () => this.dropRunOperationReceipts(input.runId));
  }

  commitPhaseEntered(lease: OwnerLease, input: Parameters<OwnedStore["commitPhaseEntered"]>[0]): RunRecord {
    if (input.phaseId.length === 0) throw new TypeError("phaseId must be non-empty");
    const key = `phase_entered:${input.runId}:${input.execution.executionId}:${input.visit}`;
    return this.withExecOp(lease, key, canonicalJson([input.phaseId, input.expectedRevision] as never), input.runId, input.expectedRevision, input.execution, ["running", "input_required"], (existing) => {
      const run = clone(existing);
      run.currentPhaseId = input.phaseId;
      this.bumpRun(run);
      this.repo.appendEvent(run, run.revision, { kind: "phase_entered", runId: run.id, runRevision: run.revision, executionId: input.execution.executionId, phaseId: input.phaseId, visit: input.visit });
      return clone(run);
    });
  }

  commitPhaseOutput(lease: OwnerLease, input: Parameters<OwnedStore["commitPhaseOutput"]>[0]): RunRecord {
    const key = `phase_output:${input.message.id}`;
    const payload = canonicalJson([input.runId, input.execution.executionId, input.expectedRevision, input.message] as never);
    return this.withExecOp(lease, key, payload, input.runId, input.expectedRevision, input.execution, ["running", "input_required"], (existing) => {
      if (this.repo.hasMessage(input.message.id)) throw runConflict(existing);
      const run = clone(existing);
      const message: AssistantMessage = { ...clone(input.message), agentId: run.agentId, runId: run.id, role: "assistant", sequenceWithinRun: this.repo.nextMessageSequence(run.id) };
      this.bumpRun(run);
      this.emitMessage(run, message);
      return clone(run);
    });
  }

  commitUserMessage(lease: OwnerLease, input: Parameters<OwnedStore["commitUserMessage"]>[0]): { run: RunRecord; message: UserMessage } {
    const key = `user_message:${input.message.id}`;
    const payload = canonicalJson([input.runId, input.execution.executionId, input.expectedRevision, input.message] as never);
    return this.withExecOp(lease, key, payload, input.runId, input.expectedRevision, input.execution, ["running", "input_required"], (existing) => {
      if (this.repo.hasMessage(input.message.id)) throw runConflict(existing);
      const run = clone(existing);
      const message: UserMessage = { ...clone(input.message), agentId: run.agentId, runId: run.id, role: "user", sequenceWithinRun: this.repo.nextMessageSequence(run.id) };
      this.bumpRun(run);
      this.emitMessage(run, message);
      return { run: clone(run), message: clone(message) };
    });
  }

  commitInputRequired(lease: OwnerLease, input: Parameters<OwnedStore["commitInputRequired"]>[0]): RunRecord {
    if (typeof input.phase !== "string" || input.phase.length === 0) throw new TypeError("phase must be non-empty");
    const interactions = input.interactions ?? [];
    const key = `input_required:${input.runId}:${input.execution.executionId}`;
    const payload = canonicalJson([input.runId, input.expectedRevision, input.phase, input.prompt?.id ?? null, input.checkpoint, interactions, input.interactionAnswers ?? null] as never);
    return this.withExecOp(lease, key, payload, input.runId, input.expectedRevision, input.execution, ["running"], (existing) => {
      const run = clone(existing);
      const cloned = clone(interactions);
      const prompt = input.prompt && !cloned.some((i) => i.toolCallId !== undefined)
        ? { ...clone(input.prompt), sequenceWithinRun: this.repo.nextMessageSequence(run.id) }
        : undefined;
      run.state = "input_required";
      run.checkpoint = clone(input.checkpoint);
      if (cloned.length > 0) {
        run.openInteractions = cloned;
        run.interactionAnswers = clone(input.interactionAnswers ?? run.interactionAnswers ?? {});
      } else {
        delete run.openInteractions;
        delete run.interactionAnswers;
      }
      delete run.execution;
      this.bumpRun(run);
      if (prompt) this.emitMessage(run, prompt);
      this.emitStateChange(run, "running", "input_required", { prompt, interactions: cloned, answers: run.interactionAnswers ?? {} });
      this.dropClaimReceipt(input.execution);
      return clone(run);
    }, { checkNoOpenTools: true, allowedPendingToolCallIds: input.pendingToolCallIds });
  }

  raiseInteraction(lease: OwnerLease, input: Parameters<OwnedStore["raiseInteraction"]>[0]): InteractionRaise {
    if (input.interaction.id.trim().length === 0) throw new TypeError("interaction id must be non-empty");
    if (input.interaction.prompt.trim().length === 0) throw new TypeError("interaction prompt must be non-empty");
    const key = `interaction_raise:${input.runId}:${input.execution.executionId}:${input.interaction.id}`;
    const payload = canonicalJson([input.expectedRevision, input.interaction.id, input.interaction.kind, input.interaction.prompt, input.interaction.phase, input.interaction.toolCallId ?? null, input.interaction.turnBoundary ?? false] as never);
    return this.withExecOp(lease, key, payload, input.runId, input.expectedRevision, input.execution, ["running", "input_required"], (existing) => {
      const already = existing.openInteractions?.find(({ id }) => id === input.interaction.id);
      if (already) return { run: clone(existing), interaction: clone(already) };
      const run = clone(existing);
      const from = run.state;
      const interaction: RunInteraction = { ...clone(input.interaction), phase: run.currentPhaseId ?? "default", status: "pending" };
      run.openInteractions = [...(run.openInteractions ?? []), interaction];
      run.state = "input_required";
      this.bumpRun(run);
      this.emitStateChange(run, from, "input_required", { interactions: run.openInteractions, answers: run.interactionAnswers ?? {} });
      return { run: clone(run), interaction: clone(interaction) };
    });
  }

  answerInteraction(lease: OwnerLease, input: Parameters<OwnedStore["answerInteraction"]>[0]): RunRecord {
    if (input.interactionId.trim().length === 0) throw new TypeError("interactionId must be non-empty");
    if (!input.cancel && input.input === undefined) throw new TypeError("respond requires input or cancel: true");
    const key = `interaction_answer:${input.runId}:${input.interactionId}`;
    const payload = canonicalJson([input.input ?? null, input.cancel ?? false, input.metadata ?? null, input.turn?.turnContexts ?? null] as never);
    return this.withRunOp(lease, key, payload, input.runId, input.expectedRevision, ["input_required"], (existing) => {
      const agent = this.requireAgent(existing.agentId);
      const open = existing.openInteractions ?? [];
      const target = open.find((i) => i.id === input.interactionId);
      if (!target) throw new RuntimeError("input_request_conflict", { runId: existing.id, interactionId: input.interactionId, reason: "not_found" });
      const run = clone(existing);
      const isCancel = input.cancel === true;
      const status = isCancel ? "cancelled" : "answered";
      const now = createTimestamp();
      let configuration: ContextConfiguration | undefined;
      let contexts: readonly ContextCandidate[] | undefined;
      if (!isCancel && input.turn !== undefined) {
        this.assertPreparedTurnFresh(agent, existing.id, existing.state, input.turn, true);
        const token = this.repo.putSnapshot(existing.agentId, input.turn.snapshot);
        run.pinnedConfigToken = token;
        if (input.turn.configuration !== undefined) {
          configuration = { ...clone(input.turn.configuration), token };
        }
        contexts = input.turn.turnContexts;
      }
      this.emitMessage(run, buildInteractionRecord(run, target, status, {
        answer: isCancel ? undefined : input.input,
        answerMetadata: input.metadata,
        contexts: isCancel ? undefined : contexts,
        configuration: isCancel ? undefined : configuration,
        sequenceWithinRun: this.repo.nextMessageSequence(run.id),
        now,
      }));
      mapCheckpointInteractions(run, (c) => c.id === input.interactionId
        ? { ...c, status, ...(input.metadata ? { answerMetadata: clone(input.metadata) } : {}), ...(!isCancel && input.input !== undefined ? { answer: clone(input.input) } : {}) }
        : c);
      run.openInteractions = open.filter((i) => i.id !== input.interactionId);
      if (!isCancel && input.input !== undefined) run.interactionAnswers = { ...(run.interactionAnswers ?? {}), [input.interactionId]: clone(input.input) };
      const closing = run.openInteractions.length === 0;
      if (closing) {
        delete run.openInteractions;
        if (run.execution) run.state = "running";
        else { run.readySequence = this.nextReady(run.agentId); run.state = "queued"; }
      }
      this.bumpRun(run, now);
      if (closing) this.emitStateChange(run, "input_required", run.state);
      return clone(run);
    });
  }

  // --- Tool Calls ---

  reserveToolCall(lease: OwnerLease, input: Parameters<OwnedStore["reserveToolCall"]>[0]): ToolCommit {
    const providerToolCallId = input.providerToolCallId ?? (input.toolCallId ? String(input.toolCallId) : createId("provider"));
    const result = this.reserveToolCalls(lease, {
      runId: input.runId, execution: input.execution, expectedRevision: input.expectedRevision, requestMessageId: input.requestMessageId,
      ...(input.model ? { model: input.model } : {}), ...(input.usage ? { usage: input.usage } : {}),
      calls: [{
        providerToolCallId, name: input.name, args: input.args,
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

  reserveToolCalls(lease: OwnerLease, input: Parameters<OwnedStore["reserveToolCalls"]>[0]): ToolBatchCommit {
    assertToolCallReservations(input.calls);
    const key = `tool_reserve_batch:${input.requestMessageId}`;
    const payload = canonicalJson([input.runId, input.expectedRevision, input.execution.executionId, input.calls, input.contentBlocks ?? null, input.model ?? null, input.usage ?? null] as never);
    return this.withExecOp(lease, key, payload, input.runId, input.expectedRevision, input.execution, ["running", "input_required"], (existing) => {
      if (this.repo.hasMessage(input.requestMessageId)) throw runConflict(existing);
      const timestamp = createTimestamp();
      const toolCalls: StoredToolCall[] = input.calls.map((call) => {
        const id = call.toolCallId ?? (createId("tool") as ToolCallId);
        if (this.repo.getToolCall(id)) throw runConflict(existing);
        return {
          id, toolCallId: call.providerToolCallId || id,
          ...(call.providerToolCallId ? { providerToolCallId: call.providerToolCallId } : {}),
          agentId: existing.agentId, runId: existing.id, executionId: input.execution.executionId, requestMessageId: input.requestMessageId,
          name: call.name, title: call.title ?? call.name, kind: call.kind ?? "other", status: "pending", state: "pending",
          ...(call.content ? { content: clone(call.content) } : {}), ...(call.locations ? { locations: clone(call.locations) } : {}),
          rawInput: clone(call.args), ...(call._meta ? { _meta: clone(call._meta) } : {}), args: clone(call.args),
          createdAt: timestamp, updatedAt: timestamp,
        };
      });
      const message: AssistantMessage = {
        id: input.requestMessageId, agentId: existing.agentId, runId: existing.id, role: "assistant",
        content: requestMessageContent(toolCalls, input.contentBlocks), sequenceWithinRun: this.repo.nextMessageSequence(existing.id),
        createdAt: timestamp, ...(input.model ? { model: input.model } : {}), ...(input.usage ? { usage: input.usage } : {}),
      };
      const run = clone(existing);
      this.bumpRun(run, timestamp);
      this.emitMessage(run, message);
      for (const tc of toolCalls) this.emitToolChange(run, null, "pending", tc);
      return { run: clone(run), toolCalls: clone(toolCalls) as unknown as ToolCallSnapshot[] };
    });
  }

  private transitionToolCall(
    lease: OwnerLease, opPrefix: "tool_start" | "tool_suspend", fromStatus: ToolCallStatus, toStatus: ToolCallStatus,
    input: { runId: RunId; execution: ExecutionToken; expectedRevision: number; toolCallId: ToolCallId; title?: string; kind?: ToolKind; locations?: ToolCallLocation[]; content?: ToolCallContent[]; _meta?: JsonObject },
    requireSameExecution: boolean,
  ): ToolCommit {
    const key = `${opPrefix}:${input.toolCallId}:${input.execution.executionId}`;
    const payload = canonicalJson([input.runId, input.expectedRevision, input.execution.executionId] as never);
    return this.withExecOp(lease, key, payload, input.runId, input.expectedRevision, input.execution, ["running", "input_required"], (existing) => {
      const existingTc = this.requireToolForRun(existing, input.toolCallId, (tc) =>
        (tc.status === fromStatus || tc.state === fromStatus) && (!requireSameExecution || tc.executionId === input.execution.executionId));
      const run = clone(existing);
      const tc = clone(existingTc);
      const from: ToolCallStatus = tc.status ?? fromStatus;
      const now = createTimestamp();
      tc.status = toStatus;
      tc.state = toStatus;
      if (toStatus === "in_progress") tc.executionId = input.execution.executionId;
      applyToolMetadataPatch(tc, input);
      tc.updatedAt = now;
      this.bumpRun(run, now);
      this.emitToolChange(run, from, toStatus, tc);
      return { run: clone(run), toolCall: clone(tc) as unknown as ToolCallSnapshot };
    });
  }

  startToolCall(lease: OwnerLease, input: Parameters<OwnedStore["startToolCall"]>[0]): ToolCommit {
    return this.transitionToolCall(lease, "tool_start", "pending", "in_progress", input, false);
  }

  suspendToolCall(lease: OwnerLease, input: Parameters<OwnedStore["suspendToolCall"]>[0]): ToolCommit {
    return this.transitionToolCall(lease, "tool_suspend", "in_progress", "pending", input, true);
  }

  commitToolResult(lease: OwnerLease, input: Parameters<OwnedStore["commitToolResult"]>[0]): ToolCommit {
    assertToolResultForCommit(input);
    const key = `tool_commit:${input.toolCallId}`;
    const payload = canonicalJson([input.runId, input.expectedRevision, input.execution.executionId, input.state, input.result, input.reason ?? null] as never);
    let indeterminate = false;
    return this.withExecOp(lease, key, payload, input.runId, input.expectedRevision, input.execution, ["running", "input_required"], (existing) => {
      const existingTc = this.requireToolForRun(existing, input.toolCallId, (tc) => tc.executionId === input.execution.executionId && isOpenTool(tc));
      const run = clone(existing);
      const tc = clone(existingTc);
      const fromStatus = (tc.status ?? tc.state) as ToolCallStatus;
      const toStatus: ToolCallStatus = input.state === "completed" ? "completed" : "failed";
      const now = createTimestamp();
      let sequence = this.repo.nextMessageSequence(run.id);
      const message: Message = {
        id: createId("msg") as MessageId, agentId: run.agentId, runId: run.id, role: "tool",
        content: [{ type: "tool_result", toolCallId: tc.id, providerToolCallId: tc.providerToolCallId, result: clone(input.result) }],
        sequenceWithinRun: sequence++, createdAt: now,
      };
      tc.status = toStatus;
      tc.state = toStatus;
      applyToolMetadataPatch(tc, input);
      if (tc.content === undefined) tc.content = defaultToolCallContent(input.result);
      if (input.rawOutput !== undefined) tc.rawOutput = clone(input.rawOutput);
      else if (tc.rawOutput === undefined) {
        tc.rawOutput = "structuredContent" in input.result && input.result.structuredContent !== undefined
          ? clone(input.result.structuredContent)
          : clone((input.result as any).content);
      }
      tc.result = { toolCallId: tc.id, toolName: tc.name ?? tc.title, ...clone(input.result) };
      tc.resultMessageId = message.id;
      if (input.state === "indeterminate") tc.reason = input.reason!;
      else delete tc.reason;
      tc.updatedAt = now;
      run.revision += 1;
      run.updatedAt = now;
      this.repo.upsertMessage(message);
      this.emitToolChange(run, fromStatus, toStatus, tc);
      this.repo.appendEvent(run, run.revision, { kind: "message_committed", runId: run.id, runRevision: run.revision, message });

      if (input.state === "indeterminate") {
        indeterminate = true;
        const others = this.repo.listToolCallsForRun(run.id).filter((c) => c.executionId === input.execution.executionId && c.id !== tc.id && isOpenTool(c));
        const indeterminateIds: ToolCallId[] = [tc.id];
        for (const c of others) {
          if (c.status === "in_progress" || c.state === "in_progress") indeterminateIds.push(c.id);
          this.interruptToolCall(run, c, input.reason!, sequence++);
        }
        this.failRun(run, run.state, { code: "tool_indeterminate", message: input.reason!, toolCallIds: indeterminateIds as [ToolCallId, ...ToolCallId[]] }, input.execution);
      } else {
        this.repo.upsertRun(run);
      }
      return { run: clone(run), toolCall: clone(tc) as unknown as ToolCallSnapshot };
    }, { afterWrite: () => { if (indeterminate) this.dropRunOperationReceipts(input.runId); } });
  }

  commitOutcome(lease: OwnerLease, input: Parameters<OwnedStore["commitOutcome"]>[0]): RunRecord {
    const key = `outcome:${input.runId}:${input.execution.executionId}`;
    const payload = canonicalJson([input.expectedRevision, input.outcome ?? null, input.failure ?? null, input.output ?? null] as never);
    return this.withExecOp(lease, key, payload, input.runId, input.expectedRevision, input.execution, ["running", "input_required"], (existing) => {
      const toolCalls = this.repo.listToolCallsForRun(existing.id);
      const nextState: Extract<RunState, "completed" | "failed"> = input.failure ? "failed" : "completed";
      if (nextState === "completed" && !input.outcome) throw new TypeError("completed Run requires an outcome");
      if (nextState === "failed" && !input.failure) throw new TypeError("failed Run requires a failure");
      const run = clone(existing);
      const output = input.output ? { ...clone(input.output), sequenceWithinRun: this.repo.nextMessageSequence(run.id) } : undefined;
      if (output) this.emitMessage(run, output);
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
      delete run.execution; delete run.openInteractions; delete run.interactionAnswers;
      this.bumpRun(run);
      this.emitStateChange(run, from, nextState, { outcome: input.outcome, failure, output });
      this.dropClaimReceipt(input.execution);
      return clone(run);
    }, { checkNoOpenTools: true, afterWrite: () => this.dropRunOperationReceipts(input.runId) });
  }

  cancelRun(lease: OwnerLease, input: Parameters<OwnedStore["cancelRun"]>[0]): RunRecord {
    return this.withWrite(lease, () => {
      const key = `cancel:${input.runId}:${input.expectedRevision ?? "current"}`;
      const payload = canonicalJson([input.reason ?? null, input.output ?? null, input.failure ?? null] as never);
      const replay = this.replayOperation(key, payload);
      if (replay) return replay as RunRecord;
      const existing = this.requireRun(input.runId);
      if (input.expectedRevision !== undefined) assertRunRevision(existing, input.expectedRevision);
      if (input.output) {
        const existingOutput = this.repo.getMessage(input.output.id);
        if (existingOutput && existingOutput.runId !== existing.id) throw new TypeError("cancelled output message id belongs to another Run");
        if (!isAssistantMessage(input.output) || input.output.agentId !== existing.agentId || input.output.runId !== existing.id || input.output.interrupted !== true) {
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
              const ids = cp && typeof cp === "object" && !Array.isArray(cp) ? (cp as Record<string, JsonValue>).toolCallIds : undefined;
              const allowed = new Set(Array.isArray(ids) ? ids : []);
              return toolCalls.filter((tc) => (tc.status === "pending" || tc.state === "pending") && allowed.has(tc.id));
            })()
          : [];
      const indeterminateIds = activeToolCalls.filter((tc) => tc.status === "in_progress" || tc.state === "in_progress").map((tc) => tc.id);
      let sequence = this.repo.nextMessageSequence(run.id);
      for (const tc of activeToolCalls) this.interruptToolCall(run, tc, input.reason ?? "The Run was cancelled.", sequence++);
      if (input.output && input.output.content.length > 0) this.emitMessage(run, { ...clone(input.output), sequenceWithinRun: sequence++ });
      this.cancelOpenInteractions(run, sequence);
      if (input.failure) {
        this.failRun(run, from, clone(input.failure), priorExecution);
      } else if (indeterminateIds.length > 0) {
        this.failRun(run, from, {
          code: "tool_indeterminate",
          message: input.reason ?? "The Run was cancelled while a Tool effect was in flight.",
          toolCallIds: indeterminateIds as [ToolCallId, ...ToolCallId[]],
        }, priorExecution);
      } else {
        run.state = "cancelled";
        run.cancellationReason = input.reason;
        delete run.execution;
        this.bumpRun(run);
        this.emitStateChange(run, from, "cancelled", input.reason ? { reason: input.reason } : {});
        this.dropClaimReceipt(priorExecution);
      }
      this.writeOperationReceipt(key, payload, run);
      this.dropRunOperationReceipts(run.id);
      return clone(run);
    });
  }

  recordToolCall(lease: OwnerLease, input: Parameters<OwnedStore["recordToolCall"]>[0]): DurableRunEvent {
    return this.withWrite(lease, () => {
      const existing = this.requireRun(input.runId);
      if (input.execution) assertRunExecution(existing, input.execution, this.repo.getOwnerState().epoch);
      const run = clone(existing);
      const timestamp = createTimestamp();
      const toolCallId = input.update.toolCallId as ToolCallId;
      const existingTc = this.repo.getToolCall(toolCallId);
      const fromStatus: ToolCallStatus | null = existingTc ? existingTc.status : null;
      const toStatus: ToolCallStatus = input.update.status ?? (existingTc ? existingTc.status : "in_progress");
      const stored: StoredToolCall = existingTc
        ? { ...clone(existingTc), status: toStatus, state: toStatus, ...(input.external === undefined ? {} : { external: input.external }), updatedAt: timestamp }
        : {
            id: toolCallId, toolCallId, providerToolCallId: toolCallId, agentId: run.agentId, runId: run.id, executionId: input.execution?.executionId,
            title: ("title" in input.update && input.update.title) ? input.update.title : "external_tool",
            kind: ("kind" in input.update && input.update.kind) ? input.update.kind : "other",
            status: toStatus, state: toStatus, external: input.external ?? false,
            ...(input.contentIndex === undefined ? {} : { contentIndex: input.contentIndex }),
            createdAt: timestamp, updatedAt: timestamp,
          };
      mergeToolCall(stored, input.update);
      if (existingTc) { stored.status = toStatus; stored.state = toStatus; }
      this.bumpRun(run, timestamp);
      return clone(this.emitToolChange(run, fromStatus, toStatus, stored));
    });
  }

  // --- Queries & Retention ---

  snapshotRun(lease: OwnerLease, runId: RunId): RunSnapshot {
    return this.withRead(lease, () => {
      const run = this.requireRun(runId);
      const messages = this.repo.listMessagesForRun(run.id);
      const toolCalls = this.repo.listToolCallsForRun(run.id);
      const cursor = this.repo.lastEventCursorForRun(run.id) ?? (`${this.repo.incarnation()}:0` as EventCursor);
      const lastAssistant = messages.filter((m): m is AssistantMessage => m.role === "assistant").at(-1);
      const base = {
        runId: run.id, agentId: run.agentId, agentSequence: run.agentSequence, revision: run.revision, input: clone(run.input),
        ...(run.metadata ? { metadata: clone(run.metadata) } : {}),
        ...(run.scope !== undefined ? { scope: clone(run.scope) } : {}),
        ...(run.cwd !== undefined ? { cwd: run.cwd } : {}),
        ...(run.phasePayload === undefined ? {} : { phasePayload: clone(run.phasePayload) }),
        ...(run.entryPhases === undefined ? {} : { entryPhases: clone(run.entryPhases) }),
        messageCount: messages.length, toolCallCount: toolCalls.length,
        ...(run.currentPhaseId === undefined ? {} : { currentPhaseId: run.currentPhaseId }),
        createdAt: run.createdAt, updatedAt: run.updatedAt, cursor,
      };
      switch (run.state) {
        case "queued":
        case "running": return { ...base, state: run.state };
        case "input_required": return { ...base, state: run.state, interactions: clone(run.openInteractions ?? []), answers: clone(run.interactionAnswers ?? {}) } as RunSnapshot;
        case "completed": return { ...base, state: "completed", outcome: clone(run.outcome!), ...(lastAssistant ? { output: clone(lastAssistant) } : {}) } as RunSnapshot;
        case "failed": return { ...base, state: "failed", failure: clone(run.failure!) } as RunSnapshot;
        case "cancelled": return { ...base, state: "cancelled", ...(run.cancellationReason ? { reason: run.cancellationReason } : {}) } as RunSnapshot;
      }
    });
  }

  runMessages(lease: OwnerLease, runId: RunId): readonly Message[] {
    return this.withRead(lease, () => { this.requireRun(runId); return this.readClone(this.repo.listMessagesForRun(runId)); });
  }

  history(lease: OwnerLease, agentId: AgentId): readonly Message[] {
    return this.withRead(lease, () => { this.requireAgent(agentId); return this.readClone(this.activeHistory(agentId, Number.MAX_SAFE_INTEGER)); });
  }

  listAgents(lease: OwnerLease): readonly AgentRecord[] { return this.withRead(lease, () => this.readClone(this.repo.listAgents())); }
  listRuns(lease: OwnerLease, input: { agentId?: AgentId; states?: readonly RunState[] } = {}): readonly RunRecord[] {
    return this.withRead(lease, () => this.readClone(this.repo.listRuns(input)));
  }

  listAgentsPage(lease: OwnerLease, input: { after?: AgentListCursor; limit?: number } = {}): Page<AgentSummary, AgentListCursor> {
    return this.withRead(lease, () => {
      if (this.repo.listAgentsPage) return this.readClone(this.repo.listAgentsPage(input));
      return pageAgents(this.repo.listAgents(), { ...input, storeIncarnation: this.repo.incarnation() });
    });
  }

  listRunsPage(lease: OwnerLease, input: { agentId?: AgentId; states?: readonly RunState[]; after?: RunListCursor; limit?: number } = {}): Page<RunSummary, RunListCursor> {
    return this.withRead(lease, () => {
      if (this.repo.listRunsPage) return this.readClone(this.repo.listRunsPage(input));
      return pageRuns(this.repo.listRuns(input), { ...input, storeIncarnation: this.repo.incarnation() });
    });
  }

  listEvents(lease: OwnerLease, input: { after?: EventCursor; limit?: number } = {}): readonly DurableRunEvent[] {
    return this.withRead(lease, () => {
      const after = input.after ? this.assertEventCursor(input.after) : this.repo.retentionFloor() - 1;
      return this.readClone(this.repo.listEvents(after, input.limit));
    });
  }

  openConsumer(lease: OwnerLease, consumerId: string): ConsumerRegistration {
    return this.withRead(lease, () => {
      if (consumerId.trim().length === 0) throw new TypeError("consumerId must be non-empty");
      const cursor = this.repo.getConsumerCheckpoint(consumerId);
      return { ...(cursor === undefined ? {} : { cursor }), waterline: `${this.repo.incarnation()}:${this.repo.eventSequence()}` as EventCursor };
    });
  }

  advanceConsumerCheckpoint(lease: OwnerLease, input: { consumerId: string; cursor: EventCursor }): void {
    this.withWrite(lease, () => {
      const next = this.assertEventCursor(input.cursor);
      const previous = this.repo.getConsumerCheckpoint(input.consumerId);
      if (previous !== undefined && next <= parseEventCursor(previous, this.repo.incarnation())) return;
      this.repo.upsertConsumerCheckpoint(input.consumerId, input.cursor);
    });
  }

  compact(
    lease: OwnerLease,
    input: { now?: string; retentionMs?: number; pruneConsumedEvents?: boolean; pruneOrphanSnapshots?: boolean } = {},
  ): RetentionResult {
    const retentionMs = input.retentionMs ?? 7 * 24 * 60 * 60 * 1000;
    if (!Number.isFinite(retentionMs) || retentionMs < 0) throw new TypeError("retentionMs must be a non-negative finite number");
    const now = input.now === undefined ? Date.now() : Date.parse(input.now);
    if (!Number.isFinite(now)) throw new TypeError("now must be an ISO timestamp");
    const cutoffMs = now - retentionMs;
    const cutoffIso = new Date(cutoffMs).toISOString();
    const pruneConsumedEvents = input.pruneConsumedEvents ?? false;
    const pruneOrphanSnapshots = input.pruneOrphanSnapshots ?? true;

    const initial = this.withRead(lease, () => {
      const incarnation = this.repo.incarnation();
      const currentFloor = this.repo.retentionFloor();
      const checkpoints = this.repo.listConsumerCheckpoints();
      const checkpointSeqs = checkpoints.map(([, c]) => parseEventCursor(c, incarnation));
      const consumerFloor = checkpointSeqs.length > 0 ? Math.min(...checkpointSeqs) : this.repo.eventSequence();
      return { incarnation, currentFloor, consumerFloor };
    });

    let deletedEventCount = 0;
    let nextFloor = initial.currentFloor;
    while (true) {
      const batch = this.withWrite(lease, () =>
        this.repo.compactEventsBatch({
          cutoffMs,
          currentFloor: nextFloor,
          consumerFloor: initial.consumerFloor,
          pruneConsumedEvents,
          batchSize: COMPACT_BATCH_SIZE,
        }),
      );
      deletedEventCount += batch.deletedEventCount;
      nextFloor = batch.nextFloor;
      if (!batch.hasMore) break;
    }

    const deletedRunIds: RunId[] = [];
    const deletedToolCallIds: ToolCallId[] = [];
    while (true) {
      const batch = this.withWrite(lease, () =>
        this.repo.compactRunsBatch({
          cutoffMs,
          consumerFloor: initial.consumerFloor,
          batchSize: COMPACT_BATCH_SIZE,
        }),
      );
      deletedRunIds.push(...batch.deletedRunIds);
      deletedToolCallIds.push(...batch.deletedToolCallIds);
      if (!batch.hasMore) break;
    }

    let deletedSnapshotCount = 0;
    let deletedBlobCount = 0;
    while (true) {
      const batch = this.withWrite(lease, () =>
        this.repo.compactOrphansBatch({
          cutoffIso,
          pruneOrphanSnapshots,
          batchSize: COMPACT_BATCH_SIZE,
        }),
      );
      deletedSnapshotCount += batch.deletedSnapshotCount;
      deletedBlobCount += batch.deletedBlobCount;
      if (!batch.hasMore) break;
    }

    const changed = deletedEventCount > 0 || deletedRunIds.length > 0 || deletedSnapshotCount > 0 || deletedBlobCount > 0;
    if (changed) this.repo.afterCompact?.();

    return {
      deletedRunIds,
      deletedToolCallIds,
      deletedEventCount,
      ...(deletedSnapshotCount > 0 ? { deletedSnapshotCount } : {}),
      ...(deletedBlobCount > 0 ? { deletedBlobCount } : {}),
      retentionFloor: `${initial.incarnation}:${nextFloor}` as EventCursor,
      ...(!changed ? { skipped: "no_eligible_events" as const } : {}),
    };
  }
}

class OwnedStoreHandle implements OwnedStore {
  constructor(private readonly core: DurableStoreCore, public lease: OwnerLease) {}

  contextArchiveDir(agentId: AgentId): string | undefined { return this.core.repo.contextArchiveDir?.(agentId); }
  async createAgentWithConfiguration(input: Parameters<OwnedStore["createAgentWithConfiguration"]>[0]) { return this.core.createAgentWithConfiguration(this.lease, input); }
  async updateAgentConfig(input: Parameters<OwnedStore["updateAgentConfig"]>[0]) { return this.core.updateAgentConfig(this.lease, input); }
  async getSnapshot(agentId: AgentId, token: ConfigToken) { return this.core.getSnapshot(this.lease, agentId, token); }
  async deleteAgent(input: AgentDeletionRequest) { this.core.deleteAgent(this.lease, input); }
  async reviseMessage(input: Parameters<OwnedStore["reviseMessage"]>[0]) { return this.core.reviseMessage(this.lease, input); }
  async compact(input?: Parameters<OwnedStore["compact"]>[0]) { return this.core.compact(this.lease, input); }
  async contextStatus(agentId: AgentId, contextWindow: number) { return this.core.contextStatus(this.lease, agentId, contextWindow); }
  async contextMessages(agentId: AgentId, recentTokenBudget?: number) { return this.core.contextMessages(this.lease, agentId, recentTokenBudget); }
  async getContextCompaction(agentId: AgentId) { return this.core.getContextCompaction(this.lease, agentId); }
  async activeMessagesAfterCompaction(agentId: AgentId) { return this.core.activeMessagesAfterCompaction(this.lease, agentId); }
  async commitContextCompaction(record: ContextCompactionRecord) { return this.core.commitContextCompaction(this.lease, record); }
  async createRun(input: Parameters<OwnedStore["createRun"]>[0]) { return this.core.createRun(this.lease, input); }
  async claimRun(input: Parameters<OwnedStore["claimRun"]>[0]) { return this.core.claimRun(this.lease, input); }
  async failQueuedRun(input: Parameters<OwnedStore["failQueuedRun"]>[0]) { return this.core.failQueuedRun(this.lease, input); }
  async commitPhaseEntered(input: Parameters<OwnedStore["commitPhaseEntered"]>[0]) { return this.core.commitPhaseEntered(this.lease, input); }
  async commitPhaseOutput(input: Parameters<OwnedStore["commitPhaseOutput"]>[0]) { return this.core.commitPhaseOutput(this.lease, input); }
  async commitUserMessage(input: Parameters<OwnedStore["commitUserMessage"]>[0]) { return this.core.commitUserMessage(this.lease, input); }
  async commitInputRequired(input: Parameters<OwnedStore["commitInputRequired"]>[0]) { return this.core.commitInputRequired(this.lease, input); }
  async raiseInteraction(input: Parameters<OwnedStore["raiseInteraction"]>[0]) { return this.core.raiseInteraction(this.lease, input); }
  async answerInteraction(input: Parameters<OwnedStore["answerInteraction"]>[0]) { return this.core.answerInteraction(this.lease, input); }
  async reserveToolCall(input: Parameters<OwnedStore["reserveToolCall"]>[0]) { return this.core.reserveToolCall(this.lease, input); }
  async reserveToolCalls(input: Parameters<OwnedStore["reserveToolCalls"]>[0]) { return this.core.reserveToolCalls(this.lease, input); }
  async startToolCall(input: Parameters<OwnedStore["startToolCall"]>[0]) { return this.core.startToolCall(this.lease, input); }
  async suspendToolCall(input: Parameters<OwnedStore["suspendToolCall"]>[0]) { return this.core.suspendToolCall(this.lease, input); }
  async commitToolResult(input: Parameters<OwnedStore["commitToolResult"]>[0]) { return this.core.commitToolResult(this.lease, input); }
  async commitOutcome(input: Parameters<OwnedStore["commitOutcome"]>[0]) { return this.core.commitOutcome(this.lease, input); }
  async cancelRun(input: Parameters<OwnedStore["cancelRun"]>[0]) { return this.core.cancelRun(this.lease, input); }
  async recordToolCall(input: Parameters<OwnedStore["recordToolCall"]>[0]) { return this.core.recordToolCall(this.lease, input); }
  async snapshotRun(runId: RunId) { return this.core.snapshotRun(this.lease, runId); }
  async runMessages(runId: RunId) { return this.core.runMessages(this.lease, runId); }
  async history(agentId: AgentId) { return this.core.history(this.lease, agentId); }
  async listAgents() { return this.core.listAgents(this.lease); }
  async listRuns(input?: Parameters<OwnedStore["listRuns"]>[0]) { return this.core.listRuns(this.lease, input); }
  async listAgentsPage(input?: { after?: AgentListCursor; limit?: number }) { return this.core.listAgentsPage(this.lease, input); }
  async listRunsPage(input?: { agentId?: AgentId; states?: readonly RunState[]; after?: RunListCursor; limit?: number }) { return this.core.listRunsPage(this.lease, input); }
  async listEvents(input?: { after?: EventCursor; limit?: number }) { return this.core.listEvents(this.lease, input); }
  async openConsumer(consumerId: string) { return this.core.openConsumer(this.lease, consumerId); }
  async advanceConsumerCheckpoint(input: Parameters<OwnedStore["advanceConsumerCheckpoint"]>[0]) { this.core.advanceConsumerCheckpoint(this.lease, input); }
  async renewOwner(leaseMs: number) { this.lease = this.core.renewOwner(this.lease, leaseMs); return clone(this.lease); }
  async sealAndReleaseOwner() { this.core.sealAndReleaseOwner(this.lease); }
}
