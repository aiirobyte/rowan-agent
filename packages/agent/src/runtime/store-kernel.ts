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
  MessageCommitted,
  MessageContent,
  MessageRevised,
  PhaseEntered,
  RunFailure,
  RunStateChanged,
  ToolResultRecord,
  ToolStateChanged,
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
  ConfigToken,
  ContextCompactionRecord,
  ContextStatus,
  ContextCandidate,
  EntryPhaseSpec,
  ExecutionCheckpoint,
  ExecutionId,
  ExecutionToken,
  InteractionRaise,
  MessageId,
  MessageRevisionResult,
  Outcome,
  OwnerLease,
  OwnerToken,
  RunId,
  RunRecord,
  RunSnapshot,
  RunState,
  ToolCallId,
  ToolCallReservation,
  ToolCommit,
  ToolBatchCommit,
  ToolCallSnapshot,
  UserInput,
} from "./contracts";
import { RuntimeError } from "./errors";
import { assertJsonValue, assertUtf8ByteLimit, canonicalJson } from "./json";
import { TOOL_VALUE_JSON_BYTES } from "./idempotency";
import { mergeToolCall } from "./tool-call-merge";

export type Mutable<T> = { -readonly [Key in keyof T]: T[Key] };
export type StoredAgent = Mutable<AgentRecord>;
export type StoredRun = Mutable<RunRecord>;
export type StoredOwner = Mutable<OwnerLease>;
export type StoredToolCall = Mutable<ToolCallSnapshot>;

type EventDraft =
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

export type TransitionResult = {
  run?: StoredRun;
  runs?: readonly StoredRun[];
  messages?: readonly Message[];
  deletedMessageIds?: readonly MessageId[];
  toolCalls?: readonly StoredToolCall[];
  events: readonly EventDraft[];
};

export type IdempotencyReceipt = {
  payload: string;
  result: unknown;
};

const RETENTION_BLOCKING_TOOL_STATES: readonly string[] = ["pending", "in_progress"];

function clone<T>(value: T): T {
  return structuredClone(value);
}

function expiry(leaseMs: number, now = Date.now()): string {
  return new Date(now + leaseMs).toISOString();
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

function ownershipLost(
  expected: OwnerLease,
  actual: OwnerLease | undefined,
  reason: "expired" | "released" | "epoch_advanced" = "epoch_advanced",
): RuntimeError<"runtime_ownership_lost"> {
  return new RuntimeError("runtime_ownership_lost", {
    reason: actual ? reason : "released",
    expectedEpoch: expected.epoch,
    actualEpoch: actual?.epoch ?? expected.epoch,
    ...(actual ? { expiresAt: actual.expiresAt } : {}),
  });
}

export function assertOwner(
  lease: OwnerLease,
  actual: OwnerLease | undefined,
  options: { requireLive?: boolean; now?: number } = {},
): void {
  const { requireLive = true, now = Date.now() } = options;
  if (!actual || actual.token !== lease.token || actual.epoch !== lease.epoch || actual.ownerId !== lease.ownerId) {
    throw ownershipLost(lease, actual, "epoch_advanced");
  }
  if (requireLive && !isLeaseActive(actual, now)) {
    throw ownershipLost(lease, actual, "expired");
  }
}

function ownerToken(incarnation: string, epoch: number, ownerId: string): OwnerToken {
  return `${incarnation}:${epoch}:${ownerId}` as OwnerToken;
}

export function computeNextOwnerLease(input: {
  incarnation: string;
  ownerId: string;
  epoch: number;
  leaseMs: number;
  now?: number;
}): StoredOwner {
  return {
    ownerId: input.ownerId,
    token: ownerToken(input.incarnation, input.epoch, input.ownerId),
    epoch: input.epoch,
    expiresAt: expiry(input.leaseMs, input.now ?? Date.now()),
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
    : (typeof input.content === "string"
      ? input.content
      : input.content.map((content) => content.type === "text" ? content.text : "").join(" "));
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

function assertRunState(run: Pick<RunRecord, "id" | "state">, expected: readonly RunState[]): void {
  if (!expected.includes(run.state)) {
    throw new RuntimeError("run_state_conflict", { runId: run.id, expected, actual: run.state });
  }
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

export function assertExecutionToken(
  run: StoredRun,
  execution: ExecutionToken,
  expectedRevision: number,
  actualEpoch: number,
): void {
  assertRunRevision(run, expectedRevision);
  assertRunExecution(run, execution, actualEpoch);
}

function assertNoOpenTools(
  run: Pick<RunRecord, "id" | "state">,
  toolCalls: readonly StoredToolCall[],
  allowedPendingToolCallIds: readonly ToolCallId[] = [],
): void {
  const allowed = new Set(allowedPendingToolCallIds);
  const hasOpen = toolCalls.some((toolCall) => toolCall.runId === run.id
    && (toolCall.status === "in_progress" || toolCall.state === "in_progress"
      || ((toolCall.status === "pending" || toolCall.state === "pending") && !allowed.has(toolCall.id))));
  if (hasOpen) {
    throw new RuntimeError("run_state_conflict", { runId: run.id, expected: ["running"], actual: run.state });
  }
}

export function assertIdempotencyMatch(
  receipt: IdempotencyReceipt | undefined,
  payload: string,
  scope: readonly string[],
): unknown | undefined {
  if (!receipt) return undefined;
  if (receipt.payload !== payload) {
    throw new RuntimeError("idempotency_conflict", {
      scope: scope[0] as "create_agent" | "update_agent_config" | "start_run",
      idempotencyKey: scope.at(-1)!,
    });
  }
  return receipt.result;
}

export function assertOperationReceiptMatch(
  receipt: IdempotencyReceipt | undefined,
  payload: string,
  key: string,
): unknown | undefined {
  if (!receipt) return undefined;
  if (receipt.payload !== payload) {
    throw new Error(`Idempotency payload conflict for ${key}.`);
  }
  return receipt.result;
}

export function createIdempotencyReceipt(payload: string, result: unknown): IdempotencyReceipt {
  return { payload, result: clone(result) };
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

export function dropClaimReceipt(
  execution: ExecutionToken | undefined,
  receipts: Map<string, IdempotencyReceipt>,
  onDelete: (key: string) => void,
): void {
  if (!execution) return;
  const key = `claim:${execution.executionId}`;
  receipts.delete(key);
  onDelete(key);
}

export function dropRunOperationReceipts(
  runId: RunId,
  receipts: Map<string, IdempotencyReceipt>,
  indexedKeys: Map<RunId, Set<string>>,
  onDelete: (key: string) => void,
): void {
  const keys = new Set(indexedKeys.get(runId));
  for (const [key, receipt] of receipts) {
    if (isOperationReceiptForRun(key, runId, receipt.result)) keys.add(key);
  }
  for (const key of keys) {
    receipts.delete(key);
    onDelete(key);
  }
  indexedKeys.delete(runId);
}

export function dropSettledClaimReceipts(
  runs: Iterable<StoredRun>,
  receipts: Map<string, IdempotencyReceipt>,
  onDelete: (key: string) => void,
): void {
  const liveExecutions = new Set<string>();
  for (const run of runs) {
    if ((run.state === "running" || run.state === "input_required") && run.execution) {
      liveExecutions.add(String(run.execution.executionId));
    }
  }
  for (const key of receipts.keys()) {
    if (key.startsWith("claim:") && !liveExecutions.has(key.slice("claim:".length))) {
      receipts.delete(key);
      onDelete(key);
    }
  }
}

export function compactTerminalOperationReceipts(
  receipts: Map<string, IdempotencyReceipt>,
  runs: ReadonlyMap<RunId, StoredRun>,
  indexedKeys: Map<RunId, Set<string>>,
  isKnownRun: (runId: RunId) => boolean,
  onDelete: (key: string) => void,
): number {
  let count = 0;
  for (const [key, receipt] of [...receipts]) {
    const runId = inferRunIdForReceipt(key, receipt.payload, isKnownRun);
    if (!runId) continue;
    const run = runs.get(runId);
    if (run && !isTerminalRunState(run.state)) continue;
    receipts.delete(key);
    const keys = indexedKeys.get(runId);
    if (keys) {
      keys.delete(key);
      if (keys.size === 0) indexedKeys.delete(runId);
    }
    onDelete(key);
    count += 1;
  }
  return count;
}

export function inferRunIdForReceipt(
  key: string,
  payload: string,
  isKnownRun: (runId: RunId) => boolean,
): RunId | undefined {
  const parts = key.split(":");
  const prefix = parts[0];
  if (
    ["queued_failure", "phase_entered", "input_required", "interaction_raise", "interaction_answer", "outcome", "cancel"].includes(prefix!)
    && parts[1]
  ) {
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

export function computeContextStatus(input: {
  messages: readonly Message[];
  record?: ContextCompactionRecord;
  contextWindow: number;
}): ContextStatus {
  assertContextWindow(input.contextWindow);
  const tokens = estimateMessageTokens(input.messages);
  const thresholdTokens = Math.max(0, Math.floor(input.contextWindow) - 16_384);
  return {
    tokens,
    contextWindow: Math.floor(input.contextWindow),
    percent: Math.round((tokens / input.contextWindow) * 100),
    thresholdTokens,
    estimated: true,
    ...(input.record?.coveredThrough ? { coveredThrough: clone(input.record.coveredThrough) } : {}),
  };
}

export function assertContextWindow(contextWindow: number): void {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) {
    throw new TypeError("contextWindow must be a positive finite number");
  }
}

export function assertRecentTokenBudget(recentTokenBudget: number): void {
  if (!Number.isFinite(recentTokenBudget) || recentTokenBudget <= 0) {
    throw new TypeError("recentTokenBudget must be a positive finite number");
  }
}

export function selectContextMessages(input: {
  agentId: AgentId;
  history: readonly Message[];
  record?: ContextCompactionRecord;
  recentTokenBudget?: number;
}): readonly Message[] {
  const recentTokenBudget = input.recentTokenBudget ?? 20_000;
  assertRecentTokenBudget(recentTokenBudget);
  if (!input.record) return input.history;
  const coveredIndex = input.record.coveredThrough
    ? input.history.findIndex((message) => message.id === input.record!.coveredThrough!.messageId)
    : -1;
  const suffix = coveredIndex >= 0 ? input.history.slice(coveredIndex + 1) : input.history;
  const recent: Message[] = [];
  let tokens = 0;
  for (let index = suffix.length - 1; index >= 0; index -= 1) {
    const message = suffix[index]!;
    const messageTokens = estimateMessageTokens([message]);
    if (recent.length > 0 && tokens + messageTokens > recentTokenBudget) break;
    recent.unshift(message);
    tokens += messageTokens;
  }
  const covered = input.record.coveredThrough
    ? input.history.find((message) => message.id === input.record!.coveredThrough!.messageId)
    : undefined;
  const summary: Message = {
    id: `context-summary:${input.record.id}` as MessageId,
    agentId: input.agentId,
    runId: (covered?.runId ?? input.history.at(-1)?.runId ?? `context:${input.agentId}`) as RunId,
    role: "assistant",
    content: `[Context summary]\n\n${input.record.summary}`,
    sequenceWithinRun: covered?.sequenceWithinRun ?? 0,
    createdAt: input.record.createdAt,
    metadata: { kind: "context_summary", compactionId: input.record.id },
    ...(input.record.configuration === undefined
      ? {}
      : { configuration: { ...input.record.configuration, prefix: true as const } }),
  };
  return [summary, ...recent];
}

export function buildActiveHistory(input: {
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

export function assertContextCompactionRecord(record: ContextCompactionRecord): void {
  if (record.id.trim().length === 0 || record.summary.trim().length === 0) {
    throw new TypeError("context compaction id and summary must be non-empty");
  }
}

export function defaultToolCallContent(result: ToolResult): ToolCallContent[] {
  if ("content" in result && Array.isArray(result.content)) {
    return (result.content as readonly (ContentBlock | ToolCallContent)[]).map((block) => {
      if (typeof block === "object" && block !== null && "type" in block && (block.type === "content" || block.type === "diff" || block.type === "terminal")) {
        return block as ToolCallContent;
      }
      return {
        type: "content",
        content: block as ContentBlock,
      };
    });
  }
  const content = (result as { content?: JsonValue }).content;
  if (typeof content === "string") {
    return [{ type: "content", content: { type: "text", text: content } }];
  }
  return [{ type: "content", content: { type: "text", text: JSON.stringify(content ?? null) } }];
}

export function digestToolEffects(toolCalls: readonly StoredToolCall[]): string {
  return createHash("sha256")
    .update(canonicalJson(toolCalls as never))
    .digest("hex");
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
    const content = remapSeedContent(message.content, toolIds);
    return {
      ...clone(message),
      id: createId("msg") as MessageId,
      agentId,
      runId: seedRunId,
      content,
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

function buildRunStateChangedEvent(
  base: DurableEventBase,
  input: {
    from: RunState | null;
    to: RunState;
    prompt?: AssistantMessage;
    outcome?: Outcome;
    output?: AssistantMessage;
    failure?: RunFailure;
    reason?: string;
    interactions?: readonly RunInteraction[];
    answers?: Readonly<Record<string, JsonValue>>;
  },
): RunStateChanged {
  return {
    ...base,
    kind: "run_state_changed",
    from: input.from,
    to: input.to,
    ...(input.to === "input_required"
      ? { interactions: clone(input.interactions ?? []), answers: clone(input.answers ?? {}) }
      : {}),
    ...(input.to === "completed" && input.outcome
      ? { outcome: input.outcome, ...(input.output ? { output: input.output } : {}) }
      : {}),
    ...(input.to === "failed" && input.failure
      ? {
          failure: input.failure as never,
          ...(input.failure.withdrawnInput ? { withdrawnInput: input.failure.withdrawnInput } : {}),
        }
      : {}),
    ...(input.to === "cancelled" && input.reason ? { reason: input.reason } : {}),
  } as RunStateChanged;
}

function buildMessageCommittedEvent(base: DurableEventBase, message: Message): MessageCommitted {
  return { ...base, kind: "message_committed", message };
}

function buildMessageRevisedEvent(
  base: DurableEventBase,
  input: {
    message: UserMessage;
    previousRevision: number;
    invalidatedRunIds: readonly RunId[];
    targetRunId: RunId;
    cutoffSequenceWithinRun: number;
  },
): MessageRevised {
  return {
    ...base,
    kind: "message_revised",
    message: input.message,
    previousRevision: input.previousRevision,
    invalidatedRunIds: input.invalidatedRunIds,
    targetRunId: input.targetRunId,
    cutoffSequenceWithinRun: input.cutoffSequenceWithinRun,
  };
}

function buildToolStateChangedEvent(
  base: DurableEventBase,
  transition: { from: ToolCallStatus | null; to: ToolCallStatus },
  toolCall: StoredToolCall,
): Extract<ToolStateChanged, { durability: "durable" }> {
  const acpToolCall: AcpToolCall = {
    toolCallId: toolCall.toolCallId ?? toolCall.id,
    title: toolCall.title ?? toolCall.name ?? toolCall.toolCallId,
    kind: toolCall.kind ?? "other",
    status: toolCall.status ?? (toolCall.state as ToolCallStatus),
    ...(toolCall.content ? { content: clone(toolCall.content) } : {}),
    ...(toolCall.locations ? { locations: clone(toolCall.locations) } : {}),
    ...(toolCall.rawInput !== undefined ? { rawInput: clone(toolCall.rawInput) } : {}),
    ...(toolCall.rawOutput !== undefined ? { rawOutput: clone(toolCall.rawOutput) } : {}),
    ...(toolCall._meta ? { _meta: clone(toolCall._meta) } : {}),
  };
  return {
    ...base,
    kind: "tool_state_changed",
    transition,
    toolCall: acpToolCall,
    ...(toolCall.external ? { external: true } : {}),
    ...(toolCall.contentIndex === undefined ? {} : { contentIndex: toolCall.contentIndex }),
  } as Extract<ToolStateChanged, { durability: "durable" }>;
}

function buildPhaseEnteredEvent(
  base: DurableEventBase,
  input: { executionId: ExecutionId; phaseId: string; visit: number },
): PhaseEntered {
  return {
    ...base,
    kind: "phase_entered",
    executionId: input.executionId,
    phaseId: input.phaseId,
    visit: input.visit,
  };
}

export function buildDurableEvent(base: DurableEventBase, draft: EventDraft): DurableRunEvent {
  switch (draft.kind) {
    case "run_state_changed":
      return buildRunStateChangedEvent(base, draft);
    case "message_committed":
      return buildMessageCommittedEvent(base, draft.message);
    case "message_revised":
      return buildMessageRevisedEvent(base, draft);
    case "tool_state_changed":
      return buildToolStateChangedEvent(base, draft.transition, draft.toolCall);
    case "phase_entered":
      return buildPhaseEnteredEvent(base, draft);
  }
}

export function createAgentRecord(input: {
  id?: AgentId;
  metadata?: JsonObject;
  parentAgentId?: AgentId;
  now?: string;
}): StoredAgent {
  const timestamp = input.now ?? createTimestamp();
  return {
    id: input.id ?? (createId("agt") as AgentId),
    ...(input.metadata ? { metadata: clone(input.metadata) } : {}),
    ...(input.parentAgentId === undefined ? {} : { parentAgentId: input.parentAgentId }),
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

export function configureAgentRecord(
  agent: AgentRecord,
  input: { configToken?: ConfigToken; configIdentity?: string; now?: string } = {},
): StoredAgent {
  const next = clone(agent) as StoredAgent;
  if (!next.activatedAt) next.activatedAt = input.now ?? createTimestamp();
  if (input.configToken !== undefined) next.currentConfigToken = input.configToken;
  if (input.configIdentity !== undefined) next.currentConfigIdentity = input.configIdentity;
  next.updatedAt = input.now ?? createTimestamp();
  return next;
}

export function updateAgentConfigTokenRecord(
  agent: AgentRecord,
  input: { token: ConfigToken; configIdentity?: string; now?: string },
): StoredAgent {
  const next = clone(agent) as StoredAgent;
  next.currentConfigToken = input.token;
  if (input.configIdentity !== undefined) next.currentConfigIdentity = input.configIdentity;
  next.updatedAt = input.now ?? createTimestamp();
  return next;
}

export function assertAgentDeletionConfirmation(input: Pick<AgentDeletionRequest, "confirmation">): void {
  if (input.confirmation !== "agent-delete-v1") {
    throw new TypeError("Agent deletion requires the agent-delete-v1 confirmation token");
  }
}

export function assertAgentDeletionRuns(
  input: Pick<AgentDeletionRequest, "expectedRunIds">,
  runs: readonly RunRecord[],
): void {
  const expected = new Set(input.expectedRunIds.map(String));
  const actual = new Set(runs.map((run) => String(run.id)));
  if (expected.size !== actual.size || [...actual].some((runId) => !expected.has(runId))) {
    throw new RuntimeError("run_state_conflict", {
      runId: runs[0]?.id ?? input.expectedRunIds[0] ?? "unknown",
      expected: [],
      actual: "cancelled",
    });
  }
}

export function normalizeCreateRunInput(input: {
  input: UserInput;
  phasePayload?: JsonValue;
  entryPhases?: readonly EntryPhaseSpec[];
}): UserInput {
  if (input.phasePayload !== undefined && input.entryPhases !== undefined) {
    throw new TypeError("phasePayload and entryPhases are mutually exclusive");
  }
  const normalizedInput = normalizeUserInput(input.input);
  if (input.phasePayload !== undefined) assertJsonValue(input.phasePayload, "run.phasePayload");
  if (input.entryPhases !== undefined) assertEntryPhases(input.entryPhases, "run.entryPhases");
  return normalizedInput;
}

export function createQueuedRunRecord(input: {
  id?: RunId;
  agentId: AgentId;
  agentSequence: number;
  readySequence: number;
  input: UserInput;
  metadata?: JsonObject;
  scope?: ScopeRef;
  cwd?: string;
  phasePayload?: JsonValue;
  entryPhases?: readonly EntryPhaseSpec[];
  pinnedConfigToken?: ConfigToken;
  now?: string;
}): StoredRun {
  const timestamp = input.now ?? createTimestamp();
  return {
    id: input.id ?? (createId("run") as RunId),
    agentId: input.agentId,
    agentSequence: input.agentSequence,
    readySequence: input.readySequence,
    revision: 0,
    state: "queued",
    input: clone(input.input),
    ...(input.metadata !== undefined ? { metadata: clone(input.metadata) } : {}),
    ...(input.scope !== undefined ? { scope: clone(input.scope) } : {}),
    ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
    ...(input.phasePayload === undefined ? {} : { phasePayload: clone(input.phasePayload) }),
    ...(input.entryPhases === undefined ? {} : { entryPhases: clone(input.entryPhases) }),
    ...(input.pinnedConfigToken === undefined ? {} : { pinnedConfigToken: input.pinnedConfigToken }),
    createdAt: timestamp,
    updatedAt: timestamp,
  };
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
  const now = input.now ?? createTimestamp();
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
    createdAt: now,
  };
}

export function replyToWaitingRun(input: {
  run: StoredRun;
  normalizedInput: UserInput;
  configuration?: ContextConfiguration;
  pinnedConfigToken?: ConfigToken;
  baseSequence: number;
  nextReadySequence?: number;
  now?: string;
}): { run: StoredRun; messages: readonly Message[]; events: readonly EventDraft[] } {
  const run = clone(input.run) as StoredRun;
  const messages: Message[] = [];
  const events: EventDraft[] = [];
  let sequence = input.baseSequence;
  const atTurnBoundary = run.execution === undefined
    && (run.openInteractions ?? []).some((interaction) => interaction.kind === "user_input" && interaction.turnBoundary === true);
  const replyText = userInputReplyText(input.normalizedInput);
  const replyMetadata = userInputMetadata(input.normalizedInput);
  const openInteractions = run.openInteractions ?? [];
  for (const interaction of openInteractions) {
    const record = buildInteractionRecord(run, interaction, "replied", {
      reply: replyText,
      answerMetadata: replyMetadata,
      sequenceWithinRun: sequence++,
    });
    messages.push(record);
    events.push({ kind: "message_committed", runId: run.id, runRevision: run.revision, message: record });
  }
  delete run.openInteractions;
  run.interactionAnswers = {
    ...(run.interactionAnswers ?? {}),
    ...Object.fromEntries(openInteractions.map(({ id }) => [id, { status: "replied", reply: replyText }])),
  };
  if (run.checkpoint?.data && typeof run.checkpoint.data === "object") {
    const stored = (run.checkpoint.data as any).runInteractions ?? (run.checkpoint.data as any).phaseInteractions;
    if (stored?.requests && Array.isArray(stored.requests)) {
      for (const request of stored.requests) {
        request.status = "replied";
        request.reply = replyText;
        if (replyMetadata) request.answerMetadata = clone(replyMetadata);
      }
    }
  }
  const now = input.now ?? createTimestamp();
  if (atTurnBoundary && input.pinnedConfigToken !== undefined) {
    run.pinnedConfigToken = input.pinnedConfigToken;
  }
  const message: Message = {
    id: createId("msg") as MessageId,
    agentId: run.agentId,
    runId: run.id,
    role: "user",
    content: userInputContent(input.normalizedInput),
    ...(replyMetadata ? { metadata: clone(replyMetadata) } : {}),
    ...(input.configuration === undefined || !atTurnBoundary ? {} : { configuration: clone(input.configuration) }),
    sequenceWithinRun: sequence++,
    createdAt: now,
  };
  messages.push(message);
  events.push({ kind: "message_committed", runId: run.id, runRevision: run.revision, message });
  const held = run.execution !== undefined;
  if (!held && input.nextReadySequence !== undefined) run.readySequence = input.nextReadySequence;
  run.state = held ? "running" : "queued";
  run.revision += 1;
  run.updatedAt = now;
  events.push({
    kind: "run_state_changed",
    runId: run.id,
    runRevision: run.revision,
    from: "input_required",
    to: run.state,
  });
  return { run, messages, events };
}

export function assertRunCanClaim(run: StoredRun, runs: readonly RunRecord[]): void {
  assertRunState(run, ["queued"]);
  if (!isControlRun(run) && runs.some((candidate) =>
    candidate.agentId === run.agentId
    && candidate.id !== run.id
    && candidate.agentSequence < run.agentSequence
    && !isTerminalRunState(candidate.state))) {
    throw new RuntimeError("run_state_conflict", { runId: run.id, expected: ["queued"], actual: run.state });
  }
  if (runs.some((candidate) =>
    candidate.agentId === run.agentId
    && candidate.id !== run.id
    && (candidate.state === "running"
      || (candidate.state === "input_required"
          && (candidate.execution !== undefined || !isControlRun(run)))))) {
    throw new RuntimeError("run_state_conflict", { runId: run.id, expected: ["queued"], actual: run.state });
  }
}

export function applyClaimRun(input: {
  run: StoredRun;
  execution: ExecutionToken;
  configToken?: ConfigToken;
  configuration?: ContextConfiguration;
  additionalContexts?: readonly ContextCandidate[];
  messageId?: MessageId;
  baseSequence: number;
  now?: string;
}): { run: StoredRun; messages: readonly Message[]; events: readonly EventDraft[] } {
  const run = clone(input.run) as StoredRun;
  assertRunState(run, ["queued"]);
  if (run.pinnedConfigToken && input.configToken && run.pinnedConfigToken !== input.configToken) {
    throw new RuntimeError("run_state_conflict", { runId: run.id, expected: ["queued"], actual: run.state });
  }
  if (!run.pinnedConfigToken && input.configToken) run.pinnedConfigToken = input.configToken;
  const messages: Message[] = [];
  const events: EventDraft[] = [];
  let sequence = input.baseSequence;
  if (!run.checkpoint && !run.initialMessageId && (!isControlRun(run) || hasUserInput(run.input))) {
    const userInput = normalizeUserInput(run.input);
    const metadata = userInputMetadata(userInput);
    const turnContexts = input.additionalContexts ?? [];
    const message: Message = {
      id: input.messageId ?? (createId("msg") as MessageId),
      agentId: run.agentId,
      runId: run.id,
      role: "user",
      content: userInputContent(userInput),
      ...(metadata ? { metadata: clone(metadata) } : {}),
      ...(turnContexts.length > 0 ? { contexts: clone(turnContexts) } : {}),
      ...(input.configuration === undefined ? {} : { configuration: clone(input.configuration) }),
      sequenceWithinRun: sequence++,
      createdAt: input.now ?? createTimestamp(),
    };
    messages.push(message);
  }
  run.state = "running";
  run.execution = clone(input.execution);
  run.revision += 1;
  run.updatedAt = input.now ?? createTimestamp();
  for (const message of messages) {
    events.push({ kind: "message_committed", runId: run.id, runRevision: run.revision, message });
  }
  events.push({
    kind: "run_state_changed",
    runId: run.id,
    runRevision: run.revision,
    from: "queued",
    to: "running",
  });
  return { run, messages, events };
}

export function failQueuedRunTransition(input: {
  run: StoredRun;
  failure: RunFailure;
  now?: string;
}): { run: StoredRun; events: readonly EventDraft[] } {
  const run = clone(input.run) as StoredRun;
  assertRunState(run, ["queued"]);
  run.state = "failed";
  run.failure = clone(input.failure);
  run.revision += 1;
  run.updatedAt = input.now ?? createTimestamp();
  return {
    run,
    events: [{
      kind: "run_state_changed",
      runId: run.id,
      runRevision: run.revision,
      from: "queued",
      to: "failed",
      failure: clone(input.failure),
    }],
  };
}

export function commitPhaseEnteredTransition(input: {
  run: StoredRun;
  executionId: ExecutionId;
  phaseId: string;
  visit: number;
  now?: string;
}): { run: StoredRun; events: readonly EventDraft[] } {
  const run = clone(input.run) as StoredRun;
  if (input.phaseId.length === 0) throw new TypeError("phaseId must be non-empty");
  assertRunState(run, ["running", "input_required"]);
  run.currentPhaseId = input.phaseId;
  run.revision += 1;
  run.updatedAt = input.now ?? createTimestamp();
  return {
    run,
    events: [{
      kind: "phase_entered",
      runId: run.id,
      runRevision: run.revision,
      executionId: input.executionId,
      phaseId: input.phaseId,
      visit: input.visit,
    }],
  };
}

export function commitPhaseOutputTransition(input: {
  run: StoredRun;
  message: AssistantMessage;
  baseSequence: number;
  messageExists?: boolean;
  now?: string;
}): { run: StoredRun; message: AssistantMessage; events: readonly EventDraft[] } {
  const run = clone(input.run) as StoredRun;
  assertRunState(run, ["running", "input_required"]);
  if (input.messageExists) {
    throw new RuntimeError("run_state_conflict", { runId: run.id, expected: ["running"], actual: run.state });
  }
  const message: AssistantMessage = {
    ...clone(input.message),
    agentId: run.agentId,
    runId: run.id,
    role: "assistant",
    sequenceWithinRun: input.baseSequence,
  };
  run.revision += 1;
  run.updatedAt = input.now ?? createTimestamp();
  return {
    run,
    message,
    events: [{ kind: "message_committed", runId: run.id, runRevision: run.revision, message }],
  };
}

export function commitInputRequiredTransition(input: {
  run: StoredRun;
  toolCalls: readonly StoredToolCall[];
  phase: string;
  prompt?: AssistantMessage;
  checkpoint: ExecutionCheckpoint;
  interactions?: readonly RunInteraction[];
  interactionAnswers?: Readonly<Record<string, JsonValue>>;
  pendingToolCallIds?: readonly ToolCallId[];
  baseSequence: number;
  now?: string;
}): { run: StoredRun; prompt?: AssistantMessage; events: readonly EventDraft[] } {
  const run = clone(input.run) as StoredRun;
  if (typeof input.phase !== "string" || input.phase.length === 0) {
    throw new TypeError("phase must be non-empty");
  }
  if (run.state !== "running") {
    throw new RuntimeError("run_state_conflict", { runId: run.id, expected: ["running"], actual: run.state });
  }
  assertNoOpenTools(run, input.toolCalls, input.pendingToolCallIds ?? []);
  const interactions = clone(input.interactions ?? []);
  const isToolCallInteraction = interactions.length > 0 && interactions.some((interaction) => interaction.toolCallId !== undefined);
  let prompt: AssistantMessage | undefined;
  let sequence = input.baseSequence;
  if (input.prompt && !isToolCallInteraction) {
    prompt = {
      ...clone(input.prompt),
      sequenceWithinRun: sequence++,
    };
  }
  run.state = "input_required";
  run.checkpoint = clone(input.checkpoint);
  if (interactions.length > 0) {
    run.openInteractions = clone(interactions);
    run.interactionAnswers = clone(input.interactionAnswers ?? run.interactionAnswers ?? {});
  } else {
    delete run.openInteractions;
    delete run.interactionAnswers;
  }
  delete run.execution;
  run.revision += 1;
  run.updatedAt = input.now ?? createTimestamp();
  const events: EventDraft[] = [];
  if (prompt) {
    events.push({ kind: "message_committed", runId: run.id, runRevision: run.revision, message: prompt });
  }
  events.push({
    kind: "run_state_changed",
    runId: run.id,
    runRevision: run.revision,
    from: "running",
    to: "input_required",
    prompt,
    interactions,
    answers: run.interactionAnswers ?? {},
  });
  return { run, prompt, events };
}

export function raiseInteractionTransition(input: {
  run: StoredRun;
  interaction: RunInteraction;
}): { run: StoredRun; interaction: RunInteraction; existing?: RunInteraction; events: readonly EventDraft[] } {
  const run = clone(input.run) as StoredRun;
  if (input.interaction.id.trim().length === 0) throw new TypeError("interaction id must be non-empty");
  if (input.interaction.prompt.trim().length === 0) throw new TypeError("interaction prompt must be non-empty");
  assertRunState(run, ["running", "input_required"]);
  const existing = run.openInteractions?.find(({ id }) => id === input.interaction.id);
  if (existing) {
    return { run, interaction: clone(existing), existing: clone(existing), events: [] };
  }
  const interaction: RunInteraction = {
    ...clone(input.interaction),
    phase: run.currentPhaseId ?? "default",
    status: "pending",
  };
  const from = run.state;
  const openInteractions = [...(run.openInteractions ?? []), interaction];
  run.openInteractions = openInteractions;
  run.state = "input_required";
  run.revision += 1;
  run.updatedAt = createTimestamp();
  return {
    run,
    interaction,
    events: [{
      kind: "run_state_changed",
      runId: run.id,
      runRevision: run.revision,
      from,
      to: "input_required",
      interactions: openInteractions,
      answers: run.interactionAnswers ?? {},
    }],
  };
}

export function answerInteractionTransition(input: {
  run: StoredRun;
  interactionId: string;
  interactionInput?: JsonValue;
  cancel?: boolean;
  metadata?: JsonObject;
  configuration?: ContextConfiguration;
  pinnedConfigToken?: ConfigToken;
  baseSequence: number;
  nextReadySequence?: number;
  now?: string;
}): { run: StoredRun; messages: readonly Message[]; events: readonly EventDraft[] } {
  const run = clone(input.run) as StoredRun;
  if (input.interactionId.trim().length === 0) throw new TypeError("interactionId must be non-empty");
  if (!input.cancel && input.interactionInput === undefined) {
    throw new TypeError("respondInteraction requires input or cancel: true");
  }
  assertRunState(run, ["input_required"]);
  const openInteractions = run.openInteractions ?? [];
  const targetInteraction = openInteractions.find((interaction) => interaction.id === input.interactionId);
  if (!targetInteraction) {
    throw new RuntimeError("input_request_conflict", { runId: run.id, interactionId: input.interactionId, reason: "not_found" });
  }
  const isCancel = input.cancel === true;
  const status = isCancel ? "cancelled" : "answered";
  const now = input.now ?? createTimestamp();
  if (!isCancel && input.pinnedConfigToken !== undefined) {
    run.pinnedConfigToken = input.pinnedConfigToken;
  }
  const record = buildInteractionRecord(run, targetInteraction, status, {
    answer: isCancel ? undefined : input.interactionInput,
    answerMetadata: input.metadata,
    configuration: isCancel ? undefined : input.configuration,
    sequenceWithinRun: input.baseSequence,
    now,
  });
  const events: EventDraft[] = [{
    kind: "message_committed",
    runId: run.id,
    runRevision: run.revision,
    message: record,
  }];
  if (run.checkpoint?.data && typeof run.checkpoint.data === "object") {
    const stored = (run.checkpoint.data as any).runInteractions ?? (run.checkpoint.data as any).phaseInteractions;
    if (stored?.requests && Array.isArray(stored.requests)) {
      const request = stored.requests.find((candidate: any) => candidate.id === input.interactionId);
      if (request) {
        request.status = status;
        if (input.metadata) request.answerMetadata = clone(input.metadata);
        if (!isCancel && input.interactionInput !== undefined) request.answer = clone(input.interactionInput);
      }
    }
  }
  run.openInteractions = openInteractions.filter((interaction) => interaction.id !== input.interactionId);
  if (!isCancel && input.interactionInput !== undefined) {
    run.interactionAnswers = {
      ...(run.interactionAnswers ?? {}),
      [input.interactionId]: clone(input.interactionInput),
    };
  }
  run.revision += 1;
  run.updatedAt = now;
  if (run.openInteractions.length === 0) {
    delete run.openInteractions;
    if (run.execution) {
      run.state = "running";
    } else {
      if (input.nextReadySequence !== undefined) run.readySequence = input.nextReadySequence;
      run.state = "queued";
    }
    events.push({
      kind: "run_state_changed",
      runId: run.id,
      runRevision: run.revision,
      from: "input_required",
      to: run.state,
    });
  }
  return { run, messages: [record], events };
}

function buildToolCallReservation(input: {
  call: ToolCallReservation;
  run: Pick<RunRecord, "id" | "agentId">;
  executionId: ExecutionId;
  requestMessageId: MessageId;
  timestamp: string;
}): StoredToolCall {
  const toolCallId = input.call.providerToolCallId || (input.call.toolCallId ?? (createId("tool") as ToolCallId));
  return {
    id: input.call.toolCallId ?? (createId("tool") as ToolCallId),
    toolCallId,
    ...(input.call.providerToolCallId ? { providerToolCallId: input.call.providerToolCallId } : {}),
    agentId: input.run.agentId,
    runId: input.run.id,
    executionId: input.executionId,
    requestMessageId: input.requestMessageId,
    name: input.call.name,
    title: input.call.title ?? input.call.name,
    kind: input.call.kind ?? "other",
    status: "pending",
    state: "pending",
    ...(input.call.content ? { content: clone(input.call.content) } : {}),
    ...(input.call.locations ? { locations: clone(input.call.locations) } : {}),
    rawInput: clone(input.call.args),
    ...(input.call._meta ? { _meta: clone(input.call._meta) } : {}),
    args: clone(input.call.args),
    createdAt: input.timestamp,
    updatedAt: input.timestamp,
  };
}

export function assertToolCallReservations(calls: readonly ToolCallReservation[]): void {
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

export function reserveToolCallsTransition(input: {
  run: StoredRun;
  executionId: ExecutionId;
  requestMessageId: MessageId;
  calls: readonly ToolCallReservation[];
  contentBlocks?: readonly import("@rowan-agent/models").StreamBlock[];
  model?: ModelRef;
  usage?: LlmTokenUsage;
  baseSequence: number;
  messageExists?: boolean;
  toolCallExists?: (id: ToolCallId) => boolean;
  timestamp?: string;
}): { run: StoredRun; toolCalls: readonly StoredToolCall[]; message: AssistantMessage; events: readonly EventDraft[] } {
  assertToolCallReservations(input.calls);
  const run = clone(input.run) as StoredRun;
  assertRunState(run, ["running", "input_required"]);
  if (input.messageExists) {
    throw new RuntimeError("run_state_conflict", { runId: run.id, expected: ["running"], actual: run.state });
  }
  const timestamp = input.timestamp ?? createTimestamp();
  const toolCalls = input.calls.map((call) => buildToolCallReservation({
    call,
    run,
    executionId: input.executionId,
    requestMessageId: input.requestMessageId,
    timestamp,
  }));
  for (const toolCall of toolCalls) {
    if (input.toolCallExists?.(toolCall.id)) {
      throw new RuntimeError("run_state_conflict", { runId: run.id, expected: ["running"], actual: run.state });
    }
  }
  const message: AssistantMessage = {
    id: input.requestMessageId,
    agentId: run.agentId,
    runId: run.id,
    role: "assistant",
    content: requestMessageContent(toolCalls, input.contentBlocks),
    sequenceWithinRun: input.baseSequence,
    createdAt: timestamp,
    ...(input.model ? { model: input.model } : {}),
    ...(input.usage ? { usage: input.usage } : {}),
  };
  run.revision += 1;
  run.updatedAt = timestamp;
  const events: EventDraft[] = [
    { kind: "message_committed", runId: run.id, runRevision: run.revision, message },
    ...toolCalls.map((toolCall): EventDraft => ({
      kind: "tool_state_changed",
      runId: run.id,
      runRevision: run.revision,
      transition: { from: null, to: "pending" },
      toolCall,
    })),
  ];
  return { run, toolCalls, message, events };
}

export function startToolCallTransition(input: {
  run: StoredRun;
  toolCall: StoredToolCall;
  executionId: ExecutionId;
  title?: string;
  kind?: ToolKind;
  locations?: ToolCallLocation[];
  content?: ToolCallContent[];
  _meta?: JsonObject;
  now?: string;
}): { run: StoredRun; toolCall: StoredToolCall; events: readonly EventDraft[] } {
  const run = clone(input.run) as StoredRun;
  const toolCall = clone(input.toolCall) as StoredToolCall;
  if (toolCall.status !== "pending" && toolCall.state !== "pending") {
    throw new RuntimeError("run_state_conflict", { runId: run.id, expected: ["running"], actual: run.state });
  }
  const from: ToolCallStatus = toolCall.status ?? "pending";
  toolCall.status = "in_progress";
  toolCall.state = "in_progress";
  toolCall.executionId = input.executionId;
  if (input.title !== undefined) toolCall.title = input.title;
  if (input.kind !== undefined) toolCall.kind = input.kind;
  if (input.locations !== undefined) toolCall.locations = clone(input.locations);
  if (input.content !== undefined) toolCall.content = clone(input.content);
  if (input._meta !== undefined) {
    toolCall._meta = {
      ...(toolCall._meta ?? {}),
      ...clone(input._meta),
    };
  }
  toolCall.updatedAt = input.now ?? createTimestamp();
  run.revision += 1;
  run.updatedAt = toolCall.updatedAt;
  return {
    run,
    toolCall,
    events: [{
      kind: "tool_state_changed",
      runId: run.id,
      runRevision: run.revision,
      transition: { from, to: "in_progress" },
      toolCall,
    }],
  };
}

export function suspendToolCallTransition(input: {
  run: StoredRun;
  toolCall: StoredToolCall;
  executionId: ExecutionId;
  now?: string;
}): { run: StoredRun; toolCall: StoredToolCall; events: readonly EventDraft[] } {
  const run = clone(input.run) as StoredRun;
  const toolCall = clone(input.toolCall) as StoredToolCall;
  if (
    (toolCall.status !== "in_progress" && toolCall.state !== "in_progress")
    || toolCall.executionId !== input.executionId
  ) {
    throw new RuntimeError("run_state_conflict", { runId: run.id, expected: ["running"], actual: run.state });
  }
  const from: ToolCallStatus = toolCall.status ?? "in_progress";
  toolCall.status = "pending";
  toolCall.state = "pending";
  toolCall.updatedAt = input.now ?? createTimestamp();
  run.revision += 1;
  run.updatedAt = toolCall.updatedAt;
  return {
    run,
    toolCall,
    events: [{
      kind: "tool_state_changed",
      runId: run.id,
      runRevision: run.revision,
      transition: { from, to: "pending" },
      toolCall,
    }],
  };
}

function interruptToolCallTransition(input: {
  run: StoredRun;
  toolCall: StoredToolCall;
  reason: string;
  baseSequence: number;
}): { run: StoredRun; toolCall: StoredToolCall; message: Message; events: readonly EventDraft[] } {
  const run = clone(input.run) as StoredRun;
  const toolCall = clone(input.toolCall) as StoredToolCall;
  const result: ToolResult = { ok: false, content: null, error: input.reason };
  const durableResult: ToolResultRecord = { toolCallId: toolCall.id, toolName: toolCall.name ?? toolCall.title, ...result };
  const message: Message = {
    id: createId("msg") as MessageId,
    agentId: run.agentId,
    runId: run.id,
    role: "tool",
    content: [{ type: "tool_result", toolCallId: toolCall.id, providerToolCallId: toolCall.providerToolCallId, result: clone(result) }],
    sequenceWithinRun: input.baseSequence,
    createdAt: createTimestamp(),
  };
  const from = (toolCall.status ?? toolCall.state ?? "in_progress") as ToolCallStatus;
  const to: ToolCallStatus = "failed";
  toolCall.status = to;
  toolCall.state = to;
  toolCall.result = durableResult;
  toolCall.resultMessageId = message.id;
  toolCall.reason = input.reason;
  toolCall.updatedAt = message.createdAt;
  run.revision += 1;
  run.updatedAt = message.createdAt;
  return {
    run,
    toolCall,
    message,
    events: [
      {
        kind: "tool_state_changed",
        runId: run.id,
        runRevision: run.revision,
        transition: { from, to },
        toolCall,
      },
      { kind: "message_committed", runId: run.id, runRevision: run.revision, message },
    ],
  };
}

export function commitToolResultTransition(input: {
  run: StoredRun;
  toolCall: StoredToolCall;
  otherToolCalls: readonly StoredToolCall[];
  executionId: ExecutionId;
  result: ToolResult;
  state: "completed" | "failed" | "indeterminate";
  reason?: string;
  title?: string;
  kind?: ToolKind;
  content?: ToolCallContent[];
  locations?: ToolCallLocation[];
  rawOutput?: JsonValue;
  _meta?: JsonObject;
  baseSequence: number;
  now?: string;
}): {
  run: StoredRun;
  toolCall: StoredToolCall;
  toolCalls: readonly StoredToolCall[];
  messages: readonly Message[];
  events: readonly EventDraft[];
} {
  assertToolResultForCommit(input);
  let run = clone(input.run) as StoredRun;
  const toolCall = clone(input.toolCall) as StoredToolCall;
  const events: EventDraft[] = [];
  const messages: Message[] = [];
  const toolCalls: StoredToolCall[] = [toolCall];
  const fromStatus = (toolCall.status ?? (toolCall.state === "in_progress" ? "in_progress" : toolCall.state)) as ToolCallStatus;
  const toStatus: ToolCallStatus = input.state === "completed" ? "completed" : "failed";
  const durableResult: ToolResultRecord = { toolCallId: toolCall.id, toolName: toolCall.name ?? toolCall.title, ...clone(input.result) };
  const createdAt = input.now ?? createTimestamp();
  const message: Message = {
    id: createId("msg") as MessageId,
    agentId: run.agentId,
    runId: run.id,
    role: "tool",
    content: [{ type: "tool_result", toolCallId: toolCall.id, providerToolCallId: toolCall.providerToolCallId, result: clone(input.result) }],
    sequenceWithinRun: input.baseSequence,
    createdAt,
  };
  messages.push(message);
  toolCall.status = toStatus;
  toolCall.state = toStatus;
  if (input.title !== undefined) toolCall.title = input.title;
  if (input.kind !== undefined) toolCall.kind = input.kind;
  if (input.locations !== undefined) toolCall.locations = clone(input.locations);
  if (input.content !== undefined) toolCall.content = clone(input.content);
  else if (toolCall.content === undefined) toolCall.content = defaultToolCallContent(input.result);
  if (input.rawOutput !== undefined) toolCall.rawOutput = clone(input.rawOutput);
  else if (toolCall.rawOutput === undefined) {
    toolCall.rawOutput = "structuredContent" in input.result && input.result.structuredContent !== undefined
      ? clone(input.result.structuredContent)
      : clone((input.result as any).content);
  }
  if (input._meta !== undefined) {
    toolCall._meta = {
      ...(toolCall._meta ?? {}),
      ...clone(input._meta),
    };
  }
  toolCall.result = durableResult;
  toolCall.resultMessageId = message.id;
  if (input.state === "indeterminate") toolCall.reason = input.reason!;
  else delete toolCall.reason;
  toolCall.updatedAt = message.createdAt;
  run.revision += 1;
  run.updatedAt = message.createdAt;
  events.push(
    {
      kind: "tool_state_changed",
      runId: run.id,
      runRevision: run.revision,
      transition: { from: fromStatus, to: toStatus },
      toolCall,
    },
    { kind: "message_committed", runId: run.id, runRevision: run.revision, message },
  );
  if (input.state === "indeterminate") {
    const openToolCalls = input.otherToolCalls.filter((candidate) => candidate.runId === run.id
      && candidate.executionId === input.executionId
      && candidate.id !== toolCall.id
      && (candidate.status === "pending" || candidate.status === "in_progress"
        || candidate.state === "pending" || candidate.state === "in_progress"));
    const indeterminateToolCallIds: ToolCallId[] = [toolCall.id];
    let sequence = input.baseSequence + 1;
    for (const candidate of openToolCalls) {
      if (candidate.status === "in_progress" || candidate.state === "in_progress") indeterminateToolCallIds.push(candidate.id);
      const interrupted = interruptToolCallTransition({
        run,
        toolCall: candidate,
        reason: input.reason!,
        baseSequence: sequence++,
      });
      run = interrupted.run;
      toolCalls.push(interrupted.toolCall);
      messages.push(interrupted.message);
      events.push(...interrupted.events);
    }
    const failure: RunFailure = {
      code: "tool_indeterminate",
      message: input.reason!,
      toolCallIds: indeterminateToolCallIds as [ToolCallId, ...ToolCallId[]],
    };
    const from = run.state;
    run.state = "failed";
    run.failure = failure;
    delete run.execution;
    run.revision += 1;
    run.updatedAt = createTimestamp();
    events.push({
      kind: "run_state_changed",
      runId: run.id,
      runRevision: run.revision,
      from,
      to: "failed",
      failure,
    });
  }
  return { run, toolCall, toolCalls, messages, events };
}

export function recordToolCallTransition(input: {
  run: StoredRun;
  existing?: StoredToolCall;
  update: AcpToolCall | ToolCallUpdate;
  executionId?: ExecutionId;
  external?: boolean;
  contentIndex?: number;
  now?: string;
}): { run: StoredRun; toolCall: StoredToolCall; events: readonly EventDraft[] } {
  const run = clone(input.run) as StoredRun;
  const timestamp = input.now ?? createTimestamp();
  const toolCallId = input.update.toolCallId as ToolCallId;
  const existing = input.existing;
  const fromStatus: ToolCallStatus | null = existing ? existing.status : null;
  const toStatus: ToolCallStatus = input.update.status ?? (existing ? existing.status : "in_progress");
  let stored: StoredToolCall;
  if (existing) {
    stored = clone(existing) as StoredToolCall;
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
      executionId: input.executionId,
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
  return {
    run,
    toolCall: stored,
    events: [{
      kind: "tool_state_changed",
      runId: run.id,
      runRevision: run.revision,
      transition: { from: fromStatus, to: toStatus },
      toolCall: stored,
    }],
  };
}

function withdrawUserInputIfNoOutput(input: {
  run: Pick<RunRecord, "id">;
  runMessages: readonly Message[];
  toolCalls: readonly StoredToolCall[];
  failure: RunFailure;
  output?: AssistantMessage;
}): { failure: RunFailure; deletedMessageId?: MessageId } {
  const hasAssistantMessage = input.runMessages.some((message) => message.role === "assistant") || input.output !== undefined;
  const hasToolMessage = input.runMessages.some((message) => message.role === "tool");
  const hasToolCalls = input.toolCalls.some((toolCall) => toolCall.runId === input.run.id);
  if (hasAssistantMessage || hasToolMessage || hasToolCalls) return { failure: input.failure };
  const userInputMessage = input.runMessages.find((message): message is UserMessage => message.role === "user");
  if (!userInputMessage) return { failure: input.failure };
  const withdrawnInput: WithdrawnUserInput = {
    messageId: userInputMessage.id,
    content: clone(userInputMessage.content),
  };
  return {
    failure: { ...input.failure, withdrawnInput } as RunFailure,
    deletedMessageId: userInputMessage.id,
  };
}

export function commitOutcomeTransition(input: {
  run: StoredRun;
  toolCalls: readonly StoredToolCall[];
  runMessages: readonly Message[];
  outcome?: Outcome;
  failure?: RunFailure;
  output?: AssistantMessage;
  baseSequence: number;
  now?: string;
}): {
  run: StoredRun;
  output?: AssistantMessage;
  deletedMessageId?: MessageId;
  events: readonly EventDraft[];
} {
  const run = clone(input.run) as StoredRun;
  assertRunState(run, ["running", "input_required"]);
  assertNoOpenTools(run, input.toolCalls);
  const nextState: Extract<RunState, "completed" | "failed"> = input.failure ? "failed" : "completed";
  if (nextState === "completed" && !input.outcome) throw new TypeError("completed Run requires an outcome");
  if (nextState === "failed" && !input.failure) throw new TypeError("failed Run requires a failure");
  const output = input.output
    ? { ...clone(input.output), sequenceWithinRun: input.baseSequence }
    : undefined;
  const events: EventDraft[] = [];
  if (output) {
    events.push({ kind: "message_committed", runId: run.id, runRevision: run.revision, message: output });
  }
  const from = run.state;
  run.state = nextState;
  if (input.outcome) run.outcome = clone(input.outcome);
  let failure = input.failure ? clone(input.failure) : undefined;
  let deletedMessageId: MessageId | undefined;
  if (nextState === "failed" && failure) {
    const withdrawn = withdrawUserInputIfNoOutput({
      run,
      runMessages: input.runMessages,
      toolCalls: input.toolCalls,
      failure,
      output,
    });
    failure = withdrawn.failure;
    deletedMessageId = withdrawn.deletedMessageId;
    run.failure = failure;
  }
  delete run.execution;
  delete run.openInteractions;
  delete run.interactionAnswers;
  run.revision += 1;
  run.updatedAt = createTimestamp();
  events.push({
    kind: "run_state_changed",
    runId: run.id,
    runRevision: run.revision,
    from,
    to: nextState,
    outcome: input.outcome,
    failure,
    output,
  });
  return { run, output, deletedMessageId, events };
}

export function assertToolResultForCommit(input: {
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

function cancelOpenInteractionsTransition(input: {
  run: StoredRun;
  baseSequence: number;
}): { run: StoredRun; messages: readonly Message[]; events: readonly EventDraft[] } {
  const run = clone(input.run) as StoredRun;
  const openInteractions = run.openInteractions ?? [];
  if (openInteractions.length === 0) return { run, messages: [], events: [] };
  const messages: Message[] = [];
  const events: EventDraft[] = [];
  let sequence = input.baseSequence;
  for (const interaction of openInteractions) {
    const record = buildInteractionRecord(run, interaction, "cancelled", { sequenceWithinRun: sequence++ });
    messages.push(record);
    events.push({ kind: "message_committed", runId: run.id, runRevision: run.revision, message: record });
  }
  if (run.checkpoint?.data && typeof run.checkpoint.data === "object") {
    const stored = (run.checkpoint.data as any).runInteractions ?? (run.checkpoint.data as any).phaseInteractions;
    if (stored?.requests && Array.isArray(stored.requests)) {
      const cancelled = new Set(openInteractions.map(({ id }) => id));
      for (const request of stored.requests) {
        if (cancelled.has(request.id)) request.status = "cancelled";
      }
    }
  }
  delete run.openInteractions;
  delete run.interactionAnswers;
  return { run, messages, events };
}

export function cancelRunTransition(input: {
  run: StoredRun;
  messages: readonly Message[];
  toolCalls: readonly StoredToolCall[];
  reason?: string;
  output?: AssistantMessage;
  outputMessageRunId?: RunId;
  now?: string;
}): {
  run: StoredRun;
  messages: readonly Message[];
  toolCalls: readonly StoredToolCall[];
  deletedMessageIds: readonly MessageId[];
  events: readonly EventDraft[];
} {
  let run = clone(input.run) as StoredRun;
  if (input.output) {
    if (input.outputMessageRunId && input.outputMessageRunId !== run.id) {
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
  if (isTerminalRunState(run.state)) {
    return { run, messages: [], toolCalls: [], deletedMessageIds: [], events: [] };
  }
  const from = run.state;
  const allToolCalls = input.toolCalls.map((toolCall) => clone(toolCall) as StoredToolCall);
  const activeToolCalls = run.execution
    ? allToolCalls.filter((toolCall) => toolCall.runId === run.id
      && toolCall.executionId === run.execution?.executionId
      && (toolCall.status === "pending" || toolCall.status === "in_progress"
        || toolCall.state === "pending" || toolCall.state === "in_progress"))
    : run.state === "input_required" && run.checkpoint?.data && typeof run.checkpoint.data === "object" && !Array.isArray(run.checkpoint.data)
      ? (() => {
          const interactionState = (run.checkpoint!.data as Record<string, JsonValue>).runInteractions;
          const interactionCheckpoint = interactionState && typeof interactionState === "object" && !Array.isArray(interactionState)
            ? (interactionState as Record<string, JsonValue>).checkpoint
            : undefined;
          const ids = interactionCheckpoint && typeof interactionCheckpoint === "object" && !Array.isArray(interactionCheckpoint)
            ? (interactionCheckpoint as Record<string, JsonValue>).toolCallIds
            : undefined;
          const allowed = new Set(Array.isArray(ids) ? ids : []);
          return allToolCalls.filter((toolCall) => toolCall.runId === run.id
            && (toolCall.status === "pending" || toolCall.state === "pending")
            && allowed.has(toolCall.id));
        })()
      : [];
  const indeterminateToolCallIds = activeToolCalls
    .filter((toolCall) => toolCall.status === "in_progress" || toolCall.state === "in_progress")
    .map((toolCall) => toolCall.id);
  const messages: Message[] = [];
  const events: EventDraft[] = [];
  let sequence = input.messages.filter((message) => message.runId === run.id).length;
  const updatedToolCalls = new Map(allToolCalls.map((toolCall) => [toolCall.id, toolCall]));
  for (const toolCall of activeToolCalls) {
    const interrupted = interruptToolCallTransition({
      run,
      toolCall,
      reason: input.reason ?? "The Run was cancelled.",
      baseSequence: sequence++,
    });
    run = interrupted.run;
    updatedToolCalls.set(toolCall.id, interrupted.toolCall);
    messages.push(interrupted.message);
    events.push(...interrupted.events);
  }
  if (input.output && (typeof input.output.content === "string" ? input.output.content.length > 0 : input.output.content.length > 0)) {
    const output = { ...clone(input.output), sequenceWithinRun: sequence++ };
    messages.push(output);
    events.push({ kind: "message_committed", runId: run.id, runRevision: run.revision, message: output });
  }
  const closed = cancelOpenInteractionsTransition({ run, baseSequence: sequence });
  run = closed.run;
  for (const message of closed.messages) messages.push(message);
  events.push(...closed.events);
  sequence += closed.messages.length;
  if (indeterminateToolCallIds.length > 0) {
    const failure: RunFailure = {
      code: "tool_indeterminate",
      message: input.reason ?? "The Run was cancelled while a Tool effect was in flight.",
      toolCallIds: indeterminateToolCallIds as [ToolCallId, ...ToolCallId[]],
    };
    run.state = "failed";
    run.failure = failure;
    delete run.cancellationReason;
    delete run.execution;
    run.revision += 1;
    run.updatedAt = createTimestamp();
    events.push({
      kind: "run_state_changed",
      runId: run.id,
      runRevision: run.revision,
      from,
      to: "failed",
      failure,
    });
  } else {
    run.state = "cancelled";
    run.cancellationReason = input.reason;
    delete run.execution;
    run.revision += 1;
    run.updatedAt = createTimestamp();
    events.push({
      kind: "run_state_changed",
      runId: run.id,
      runRevision: run.revision,
      from,
      to: "cancelled",
      ...(input.reason ? { reason: input.reason } : {}),
    });
  }
  return {
    run,
    messages,
    toolCalls: [...updatedToolCalls.values()],
    deletedMessageIds: [],
    events,
  };
}

export function interruptOwnerRunTransition(input: {
  run: StoredRun;
  messages: readonly Message[];
  toolCalls: readonly StoredToolCall[];
  ownerEpoch: number;
  message: string;
}): {
  run: StoredRun;
  messages: readonly Message[];
  toolCalls: readonly StoredToolCall[];
  events: readonly EventDraft[];
} {
  let run = clone(input.run) as StoredRun;
  if (!run.execution || run.execution.ownerEpoch > input.ownerEpoch) {
    return { run, messages: [], toolCalls: [], events: [] };
  }
  if (run.state !== "running" && run.state !== "input_required") {
    return { run, messages: [], toolCalls: [], events: [] };
  }
  const from = run.state;
  const execution = run.execution;
  const allToolCalls = input.toolCalls.map((toolCall) => clone(toolCall) as StoredToolCall);
  const activeToolCalls = allToolCalls.filter((toolCall) => toolCall.runId === run.id
    && toolCall.executionId === execution.executionId
    && (toolCall.status === "pending" || toolCall.status === "in_progress"
      || toolCall.state === "pending" || toolCall.state === "in_progress"));
  const indeterminateToolCallIds: ToolCallId[] = [];
  const messages: Message[] = [];
  const events: EventDraft[] = [];
  let sequence = input.messages.length;
  const updatedToolCalls = new Map(allToolCalls.map((toolCall) => [toolCall.id, toolCall]));
  for (const toolCall of activeToolCalls) {
    if (toolCall.status === "in_progress" || toolCall.state === "in_progress") indeterminateToolCallIds.push(toolCall.id);
    const interrupted = interruptToolCallTransition({
      run,
      toolCall,
      reason: input.message,
      baseSequence: sequence++,
    });
    run = interrupted.run;
    updatedToolCalls.set(toolCall.id, interrupted.toolCall);
    messages.push(interrupted.message);
    events.push(...interrupted.events);
  }
  const closed = cancelOpenInteractionsTransition({ run, baseSequence: sequence });
  run = closed.run;
  messages.push(...closed.messages);
  events.push(...closed.events);
  const failure: RunFailure = indeterminateToolCallIds.length > 0
    ? { code: "tool_indeterminate", message: input.message, toolCallIds: indeterminateToolCallIds as [ToolCallId, ...ToolCallId[]] }
    : { code: "runtime_interrupted", message: input.message, ownerEpoch: input.ownerEpoch };
  run.state = "failed";
  run.failure = failure;
  delete run.execution;
  run.revision += 1;
  run.updatedAt = createTimestamp();
  events.push({
    kind: "run_state_changed",
    runId: run.id,
    runRevision: run.revision,
    from,
    to: "failed",
    failure,
  });
  return { run, messages, toolCalls: [...updatedToolCalls.values()], events };
}

export function reviseMessageTransition(input: {
  agent: AgentRecord;
  seed: readonly Message[];
  runs: readonly RunRecord[];
  messages: readonly Message[];
  toolCalls: readonly StoredToolCall[];
  compaction?: ContextCompactionRecord;
  currentConfigToken?: ConfigToken;
  messageId: MessageId;
  expectedMessageRevision: number;
  normalized: UserInput;
  effectDigestConfirmation?: string;
  replacementRunId?: RunId;
  agentSequence: number;
  readySequence: number;
  now?: string;
}): {
  runs: readonly StoredRun[];
  messages: readonly Message[];
  deletedMessageIds: readonly MessageId[];
  toolCalls: readonly StoredToolCall[];
  historySeed?: readonly Message[];
  events: readonly EventDraft[];
  result: MessageRevisionResult;
  replacementRun: StoredRun;
  effectDigest?: string;
} {
  const agent = input.agent;
  const original = input.messages.find(({ id }) => id === input.messageId)
    ?? input.seed.find(({ id }) => id === input.messageId);
  if (!original || original.agentId !== agent.id || original.role !== "user") {
    throw new RuntimeError("message_revision_conflict", {
      agentId: agent.id,
      messageId: input.messageId,
      expected: input.expectedMessageRevision,
      actual: -1,
    });
  }
  const history = buildActiveHistory({
    agentId: agent.id,
    seed: input.seed,
    runs: input.runs,
    messages: input.messages,
    beforeSequence: Number.MAX_SAFE_INTEGER,
  });
  if (input.compaction?.coveredThrough) {
    const coveredIndex = history.findIndex((message) => message.id === input.compaction!.coveredThrough!.messageId);
    const originalIndex = history.findIndex((message) => message.id === original.id);
    if (coveredIndex >= 0 && originalIndex >= 0 && originalIndex <= coveredIndex) {
      throw new RuntimeError("message_history_compacted", {
        agentId: agent.id,
        messageId: original.id,
      });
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
  const targetRun = input.runs.find((run) => run.id === original.runId);
  const isSeedMessage = !targetRun && input.seed.some(({ id }) => id === original.id);
  if (!targetRun && !isSeedMessage) {
    throw new RuntimeError("message_revision_conflict", {
      agentId: agent.id,
      messageId: input.messageId,
      expected: input.expectedMessageRevision,
      actual: actualRevision,
    });
  }
  const targetAgentSequence = targetRun?.agentSequence ?? -1;
  const affectedRuns = input.runs
    .filter((run) => run.agentId === agent.id && run.agentSequence >= targetAgentSequence)
    .sort((left, right) => left.agentSequence - right.agentSequence);
  const affectedRunIds = affectedRuns.map((run) => run.id);
  const affectedRunSet = new Set(affectedRunIds);
  const affectedTools = input.toolCalls
    .filter((toolCall) => affectedRunSet.has(toolCall.runId))
    .sort((a, b) => a.id.localeCompare(b.id));
  const effectDigest = affectedTools.length > 0 ? digestToolEffects(affectedTools) : undefined;
  if (effectDigest !== undefined && input.effectDigestConfirmation !== effectDigest) {
    throw new RuntimeError("tool_effect_confirmation_required", {
      agentId: agent.id,
      messageId: input.messageId,
      effectDigest,
      toolCallIds: affectedTools.map((toolCall) => toolCall.id),
    });
  }
  const timestamp = input.now ?? createTimestamp();
  const replacementRun: StoredRun = {
    id: input.replacementRunId ?? (createId("run") as RunId),
    agentId: agent.id,
    agentSequence: input.agentSequence,
    readySequence: input.readySequence,
    revision: 0,
    state: "queued",
    input: targetInput(input.normalized, original.metadata),
    initialMessageId: original.id,
    ...((targetRun?.pinnedConfigToken ?? input.currentConfigToken) === undefined
      ? {}
      : { pinnedConfigToken: targetRun?.pinnedConfigToken ?? input.currentConfigToken }),
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  const updatedRuns: StoredRun[] = [];
  const deletedMessageIds: MessageId[] = [];
  const updatedTools = new Map(input.toolCalls.map((toolCall) => [toolCall.id, clone(toolCall) as StoredToolCall]));
  const events: EventDraft[] = [];
  for (const originalRun of affectedRuns) {
    const run = clone(originalRun) as StoredRun;
    const previousState = run.state;
    run.invalidatedBy = { messageId: original.id, messageRevision: actualRevision + 1 };
    let sequence = input.messages.filter((message) => message.runId === run.id).length;
    if (run.state === "running" || run.state === "queued" || run.state === "input_required") {
      if (run.state === "running") {
        const openToolCalls = [...updatedTools.values()]
          .filter((toolCall) => toolCall.runId === run.id
            && toolCall.executionId === run.execution?.executionId
            && (toolCall.status === "pending" || toolCall.status === "in_progress"
              || toolCall.state === "pending" || toolCall.state === "in_progress"));
        for (const toolCall of openToolCalls) {
          const interrupted = interruptToolCallTransition({
            run,
            toolCall,
            reason: "Run superseded by Message revision.",
            baseSequence: sequence++,
          });
          Object.assign(run, interrupted.run);
          updatedTools.set(toolCall.id, interrupted.toolCall);
          events.push(...interrupted.events);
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
      events.push({
        kind: "run_state_changed",
        runId: run.id,
        runRevision: run.revision,
        from: previousState,
        to: "cancelled",
        reason: run.cancellationReason,
      });
    } else {
      run.revision += 1;
      run.updatedAt = timestamp;
    }
    updatedRuns.push(run);
  }
  for (const message of input.messages) {
    if (!affectedRunSet.has(message.runId)) continue;
    if (message.runId !== original.runId || message.sequenceWithinRun > original.sequenceWithinRun) {
      deletedMessageIds.push(message.id);
    }
  }
  const revisedMessage: UserMessage & Readonly<{ messageRevision: number }> = {
    ...clone(original),
    runId: replacementRun.id,
    content: userInputContent(input.normalized),
    messageRevision: actualRevision + 1,
    sequenceWithinRun: 0,
    createdAt: timestamp,
  };
  const seedIndex = input.seed.findIndex(({ id }) => id === original.id);
  const historySeed = seedIndex >= 0 ? input.seed.slice(0, seedIndex) : undefined;
  updatedRuns.push(replacementRun);
  events.push(
    {
      kind: "run_state_changed",
      runId: replacementRun.id,
      runRevision: replacementRun.revision,
      from: null,
      to: "queued",
    },
    {
      kind: "message_revised",
      runId: replacementRun.id,
      runRevision: replacementRun.revision,
      message: revisedMessage,
      previousRevision: actualRevision,
      invalidatedRunIds: affectedRunIds,
      targetRunId: original.runId,
      cutoffSequenceWithinRun: original.sequenceWithinRun,
    },
  );
  const result: MessageRevisionResult = {
    message: clone(revisedMessage),
    replacementRun: clone(replacementRun),
    invalidatedRunIds: affectedRunIds,
    affectedToolCallIds: affectedTools.map((toolCall) => toolCall.id),
    ...(effectDigest === undefined ? {} : { effectDigest }),
  };
  return {
    runs: updatedRuns,
    messages: [revisedMessage],
    deletedMessageIds: [...new Set(deletedMessageIds)],
    toolCalls: [...updatedTools.values()],
    historySeed,
    events,
    result,
    replacementRun,
    effectDigest,
  };
}

export function buildRunSnapshot(
  run: StoredRun,
  input: {
    messageCount: number;
    toolCallCount: number;
    cursor: EventCursor;
    lastAssistantMessage?: AssistantMessage;
  },
): RunSnapshot {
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
    messageCount: input.messageCount,
    toolCallCount: input.toolCallCount,
    ...(run.currentPhaseId === undefined ? {} : { currentPhaseId: run.currentPhaseId }),
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    cursor: input.cursor,
  };
  switch (run.state) {
    case "queued":
    case "running":
      return { ...base, state: run.state };
    case "input_required":
      return {
        ...base,
        state: run.state,
        interactions: clone(run.openInteractions ?? []),
        answers: clone(run.interactionAnswers ?? {}),
      } as RunSnapshot;
    case "completed":
      return {
        ...base,
        state: "completed",
        outcome: clone(run.outcome!),
        ...(input.lastAssistantMessage ? { output: clone(input.lastAssistantMessage) } : {}),
      } as RunSnapshot;
    case "failed":
      return { ...base, state: "failed", failure: clone(run.failure!) } as RunSnapshot;
    case "cancelled":
      return { ...base, state: "cancelled", ...(run.cancellationReason ? { reason: run.cancellationReason } : {}) } as RunSnapshot;
  }
}

export function parseEventCursor(cursor: EventCursor, incarnation: string): number {
  const [cursorIncarnation, sequence] = String(cursor).split(":");
  if (cursorIncarnation !== incarnation || !sequence || !/^\d+$/.test(sequence)) {
    throw new RuntimeError("invalid_cursor", { cursorType: "event", reason: "wrong_store" });
  }
  return Number(sequence);
}

export function computeRetentionPlan(input: {
  incarnation: string;
  retentionFloor: number;
  eventSequence: number;
  now: number;
  retentionMs: number;
  events: readonly DurableRunEvent[];
  runs: readonly RunRecord[];
  messages: readonly Message[];
  toolCalls: readonly StoredToolCall[];
  consumerCheckpoints: readonly (readonly [string, EventCursor])[];
}): {
  deleteThrough: number;
  retainedEvents: readonly DurableRunEvent[];
  deletedEventIds: readonly string[];
  retentionFloor: number;
  expiredConsumerIds: readonly string[];
  deletedRunIds: readonly RunId[];
  deletedMessageIds: readonly MessageId[];
  deletedToolCallIds: readonly ToolCallId[];
  deletedEventCount: number;
  skipped?: "no_eligible_events";
} {
  const cutoff = input.now - input.retentionMs;
  const checkpointSequences = input.consumerCheckpoints.map(([, cursor]) => parseEventCursor(cursor, input.incarnation));
  const consumerFloor = checkpointSequences.length > 0 ? Math.min(...checkpointSequences) : input.eventSequence;
  const blockedRunIds = new Set<RunId>();
  for (const run of input.runs) {
    if (run.state === "running" || (run.state === "input_required" && run.execution)) blockedRunIds.add(run.id);
  }
  for (const tool of input.toolCalls) {
    if (RETENTION_BLOCKING_TOOL_STATES.includes(tool.status) || RETENTION_BLOCKING_TOOL_STATES.includes(tool.state ?? "")) {
      blockedRunIds.add(tool.runId);
    }
  }
  let deleteThrough = input.retentionFloor - 1;
  const runById = new Map(input.runs.map((run) => [run.id, run]));
  for (const event of input.events) {
    const sequence = parseEventCursor(event.cursor, input.incarnation);
    if (sequence < input.retentionFloor) continue;
    if (sequence > consumerFloor) break;
    if (Date.parse(event.createdAt) > cutoff || blockedRunIds.has(event.runId)) break;
    const eventRun = runById.get(event.runId);
    if (
      !eventRun
      || eventRun.invalidatedBy === undefined
      || !isTerminalRunState(eventRun.state)
      || Date.parse(eventRun.updatedAt) > cutoff
    ) break;
    deleteThrough = sequence;
  }
  const truncated = deleteThrough >= input.retentionFloor;
  const retentionFloor = truncated ? deleteThrough + 1 : input.retentionFloor;
  const retainedEvents = truncated
    ? input.events.filter((event) => parseEventCursor(event.cursor, input.incarnation) > deleteThrough)
    : input.events;
  const deletedEvents = truncated
    ? input.events.filter((event) => parseEventCursor(event.cursor, input.incarnation) <= deleteThrough)
    : [];
  const expiredConsumerIds = truncated
    ? input.consumerCheckpoints
      .filter(([, cursor]) => parseEventCursor(cursor, input.incarnation) < retentionFloor - 1)
      .map(([consumerId]) => consumerId)
    : [];
  const activeMessageRunIds = new Set(input.messages.map((message) => message.runId));
  const deletableRuns = input.runs.filter((run) =>
    run.invalidatedBy !== undefined
    && isTerminalRunState(run.state)
    && Date.parse(run.updatedAt) <= cutoff
    && !activeMessageRunIds.has(run.id)
    && !blockedRunIds.has(run.id)
    && retainedEvents
      .filter((event) => event.runId === run.id)
      .every((event) => parseEventCursor(event.cursor, input.incarnation) <= consumerFloor && Date.parse(event.createdAt) <= cutoff));
  const deletedRunIds = deletableRuns.map((run) => run.id);
  const deletedRunSet = new Set(deletedRunIds);
  const deletedToolCalls = input.toolCalls.filter((tool) => deletedRunSet.has(tool.runId));
  const deletedMessageIds = input.messages.filter((message) => deletedRunSet.has(message.runId)).map((message) => message.id);
  return {
    deleteThrough,
    retainedEvents,
    deletedEventIds: deletedEvents.map((event) => event.id),
    retentionFloor,
    expiredConsumerIds,
    deletedRunIds,
    deletedMessageIds,
    deletedToolCallIds: deletedToolCalls.map((tool) => tool.id),
    deletedEventCount: deletedEvents.length,
    ...(deletedRunIds.length === 0 && deletedEvents.length === 0 ? { skipped: "no_eligible_events" as const } : {}),
  };
}

export function nextReadySequenceForRuns(runs: readonly RunRecord[], agentId: AgentId): number {
  let next = 0;
  for (const run of runs) {
    if (run.agentId !== agentId) continue;
    const readySequence = run.readySequence;
    if (Number.isSafeInteger(readySequence) && readySequence >= 0) {
      next = Math.max(next, readySequence + 1);
    }
  }
  return next;
}

export function buildRunClaim(input: {
  run: StoredRun;
  execution: ExecutionToken;
  history: readonly Message[];
}): import("./contracts").RunClaim {
  return { run: clone(input.run), execution: clone(input.execution), history: clone(input.history) };
}

export function buildToolCommit(input: { run: StoredRun; toolCall: StoredToolCall }): ToolCommit {
  return {
    run: clone(input.run),
    toolCall: clone(input.toolCall) as unknown as ToolCallSnapshot,
  };
}

export function buildToolBatchCommit(input: {
  run: StoredRun;
  toolCalls: readonly StoredToolCall[];
}): ToolBatchCommit {
  return {
    run: clone(input.run),
    toolCalls: input.toolCalls.map((toolCall) => clone(toolCall) as unknown as ToolCallSnapshot),
  };
}

export function buildInteractionRaise(input: {
  run: StoredRun;
  interaction: RunInteraction;
}): InteractionRaise {
  return { run: clone(input.run), interaction: clone(input.interaction) };
}
