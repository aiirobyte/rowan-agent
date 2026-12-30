import Type from "typebox";
import {
  THINKING_LEVELS,
  parseModelRef,
  validateModelGenerationOptions,
} from "@rowan-agent/models";
import type {
  AudioBlock,
  ContentBlock,
  ImageBlock,
  LlmTokenUsage,
  LlmToolDefinition,
  ModelConfig,
  ModelRef,
  ResourceBlock,
  ResourceLinkBlock,
  ScopeRef,
  StreamBlock,
  StreamFn,
  TextBlock,
  ThinkingBlock,
  ThinkingLevel,
  ToolAnnotations,
  ToolCall,
  ToolCallContent,
  ToolCallLocation,
  ToolCallStatus,
  ToolCallUpdate,
  ToolKind,
  ToolProgress,
  ToolResult,
} from "@rowan-agent/models";
import type {
  AgentId,
  AgentListCursor,
  AssistantContent,
  AssistantMessage,
  ConfigToken,
  ContextCandidate,
  ContextConfiguration,
  DurableRunEvent,
  EventCursor,
  ExecutionId,
  JsonObject,
  JsonValue,
  Message,
  MessageDelta,
  MessageId,
  MessageRevised,
  ModelRetry,
  OwnerToken,
  Outcome,
  RunFailure,
  RunId,
  RunEvent,
  RunListCursor,
  RunState,
  QueuedRunFailure,
  ToolCallId,
  ToolCallSnapshot,
  ToolResultRecord,
  ToolResultBlock,
  ToolUseBlock,
  UserContent,
  UserMessage,
  WithdrawnUserInput,
} from "../runtime-events";
import type { Skill } from "../protocol";
import type { PhaseRegistry } from "../harness/phases/types";
import type { RunInteraction, RunInteractionDriver, RunInteractionKind, RunInteractionRequest } from "../harness/phases/interactions";
import type { PhaseRegistrySelection } from "../harness/definitions";
import { normalizeInlineAgentFields } from "../harness/definitions";
import { normalizeSelectionEntries } from "../harness/resource-selection";
import {
  normalizeResourceView,
} from "./resource-registry";
import type {
  LoadResult,
  ResourceLoadInput,
  ResourceUnloadInput,
} from "./resource-registry";
import type { RuntimeBootstrapRegistry } from "./extension-lifetime";
import {
  isConfigurationSnapshot,
  type AgentConfiguration,
  type ConfigurationSnapshot,
  type DefinitionLayer,
  type InlineAgentConfiguration,
  type RegisteredAgentConfiguration,
} from "./configuration-snapshot";
import { assertConfigIdentity } from "./config-identity";
import { assertJsonValue, assertUtf8ByteLimit, canonicalJson, isJsonValue } from "./json";
import { validateMaxAttempts } from "../loop/types";

export type {
  AgentId,
  AgentListCursor,
  AssistantContent,
  AssistantMessage,
  AudioBlock,
  ConfigToken,
  ContentBlock,
  ContextCandidate,
  DurableEventBase,
  DurableRunEvent,
  EventCursor,
  EventId,
  ExecutionId,
  ImageBlock,
  InteractionRecord,
  JsonObject,
  JsonPrimitive,
  JsonValue,
  Message,
  MessageDelta,
  ThinkingDelta,
  ToolCallDelta,
  ModelRetry,
  MessageBase,
  MessageCommitted,
  MessageContent,
  MessageId,
  MessageRevised,
  OpaqueId,
  OwnerToken,
  Outcome,
  ResourceBlock,
  ResourceLinkBlock,
  RunFailure,
  RunId,
  RunEvent,
  RunListCursor,
  RunState,
  RunStateChanged,
  StreamBlock,
  TextBlock,
  ThinkingBlock,
  ToolCallId,
  ToolCallSnapshot,
  ToolMessage,
  ToolMessageContent,
  ToolResult,
  ToolResultBlock,
  ToolResultRecord,
  ToolStateChanged,
  ToolUseBlock,
  ContextConfiguration,
  UserContent,
  UserMessage,
  WithdrawnUserInput,
} from "../runtime-events";

export type {
  LlmTokenUsage,
  LlmToolDefinition,
  ModelRef,
  ScopeRef,
  ToolAnnotations,
  ToolCall,
  ToolCallContent,
  ToolCallLocation,
  ToolCallStatus,
  ToolCallUpdate,
  ToolKind,
} from "@rowan-agent/models";

export type { RunInteraction, RunInteractionDriver, RunInteractionKind, RunInteractionRequest, RunInteractionState, RunInteractionStatus } from "../harness/phases/interactions";

export type UserInput = string | Readonly<{ content: UserContent; metadata?: JsonObject; thinkingLevel?: ThinkingLevel; providerOptions?: JsonObject }>;
export type HistorySeed = readonly Message[];
export type ContextStatus = Readonly<{
  tokens: number;
  contextWindow: number;
  percent: number;
  thresholdTokens: number;
  estimated: boolean;
  coveredThrough?: Readonly<{ messageId: MessageId; sequence: number }>;
}>;
export type ContextCompactionRecord = Readonly<{
  id: string;
  agentId: AgentId;
  summary: string;
  coveredThrough?: Readonly<{ messageId: MessageId; sequence: number }>;
  instructions?: string;
  configuration?: Readonly<{ token: ConfigToken; digest: string }>;
  createdAt: string;
}>;

export function thinkingLevelFromUserInput(input: UserInput): ThinkingLevel | undefined {
  return typeof input === "string" ? undefined : input.thinkingLevel;
}

export function providerOptionsFromUserInput(input: UserInput): JsonObject | undefined {
  return typeof input === "string" ? undefined : input.providerOptions;
}

/** Who is calling which tool, without the ability to ask or suspend. Hosts that
 * describe a call before it runs (for example to build a confirmation) only
 * have this much. */
/** The Phase whose execution issued a Tool call, with its PHASE.md metadata. */
export type ToolCallPhase = Readonly<{ name: string; metadata?: Readonly<Record<string, JsonValue>> }>;
export type ToolCallContext = Readonly<{
  agentId: AgentId;
  runId: RunId;
  /** Opaque JSON metadata captured from the Agent and Run records. Rowan does
   * not interpret host/domain fields. */
  agentMetadata?: JsonObject;
  runMetadata?: JsonObject;
  toolCallId: ToolCallId;
  /** The model's id for this call, matching `tool_call_delta` events; absent when a host runs the tool itself. */
  providerToolCallId?: string;
  scope?: ScopeRef;
  turn?: JsonObject;
  phase?: ToolCallPhase;
  reportProgress(progress: ToolProgress): void;
}>;
export type ToolInvocationContext = ToolCallContext & Readonly<{
  interaction: RunInteractionDriver;
}>;
export type {
  ToolCallPresentationInput,
  ToolCallPresentationOutput,
} from "./tool-call-merge";
export { mergeToolCall, isValidPresentationOutput } from "./tool-call-merge";

export type Tool = Readonly<{
  name: string;
  /** Rowan-owned Core Tool; Core Tools bypass Definition/Phase filtering. */
  core?: boolean;
  description: string;
  parameters: Type.TSchema | JsonObject;
  promptSnippet?: string;
  promptGuidelines?: readonly string[];
  kind?: ToolKind;
  annotations?: ToolAnnotations;
  _meta?: JsonObject;
  executionMode?: "sequential" | "parallel";
  present?(call: import("./tool-call-merge").ToolCallPresentationInput): {
    title?: string;
    content?: ToolCallContent[];
    locations?: ToolCallLocation[];
    _meta?: JsonObject;
  } | undefined | void | Promise<{
    title?: string;
    content?: ToolCallContent[];
    locations?: ToolCallLocation[];
    _meta?: JsonObject;
  } | undefined | void>;
  execute(args: JsonValue, context: ToolInvocationContext, signal: AbortSignal): Promise<ToolResult>;
}>;
export type BeforeToolCallDecision =
  | Readonly<{ allow: true }>
  | Readonly<{ allow: false; reason: string }>
  | Readonly<{ interaction: RunInteractionRequest }>;

export type BeforeToolCall = (input: Readonly<{
  tool: Tool;
  args: JsonValue;
  context: ToolInvocationContext;
  signal: AbortSignal;
  answer?: JsonValue;
}>) => BeforeToolCallDecision | Promise<BeforeToolCallDecision>;
export type AfterToolCall = (input: Readonly<{
  tool: Tool;
  result: ToolResult;
  context: ToolInvocationContext;
  signal: AbortSignal;
}>) => ToolResult | Promise<ToolResult>;
export type ResolvedAgentContext = Readonly<{
  systemPrompt: string;
  tools: readonly Tool[];
  skills: readonly Skill[];
  phases?: PhaseRegistry;
}>;
export type AgentRecord = Readonly<{
  id: AgentId;
  metadata?: JsonObject;
  /** The Agent that delegated this one; set only by `PhaseExecution.agents.delegate`. */
  parentAgentId?: AgentId;
  currentConfigToken?: ConfigToken;
  currentConfigIdentity?: string;
  createdAt: string;
  activatedAt?: string;
  updatedAt: string;
}>;
export type AgentDeletionRequest = Readonly<{
  agentId: AgentId;
  expectedRunIds: readonly RunId[];
  confirmation: "agent-delete-v1";
}>;
export type ExecutionToken = Readonly<{ runId: RunId; ownerEpoch: number; executionId: ExecutionId }>;
export type ExecutionCheckpointMetrics = Readonly<{
  iterations: number;
  phaseTransitions: readonly Readonly<{ from: string; to: string; ts: string }>[];
  compactionCount: number;
  retryCount: number;
  startedAt: string;
  startedAtMs: number;
  endedAt?: string;
  durationMs?: number;
}>;

export type ExecutionCheckpointContinuation = Readonly<{
  isContinuing: boolean;
  previousPayload?: JsonValue;
  previousResults: readonly Readonly<{ name: string; output?: JsonValue }>[];
  pendingInstruction?: string;
  previousPhaseMessageId?: string;
}>;

export type ExecutionCheckpointState = Readonly<{
  currentPhase?: string;
  attempt: number;
  metrics: ExecutionCheckpointMetrics;
  initialPhasePayload?: JsonValue;
  entryPhases?: readonly EntryPhaseSpec[];
  continuation?: ExecutionCheckpointContinuation;
  interactions?: import("../harness/phases/interactions").RunInteractionState;
}>;

export type ExecutionCheckpoint = Readonly<{
  codec: "rowan.agent.execution";
  version: 1;
  mode: "single" | "phase";
  state: ExecutionCheckpointState;
}>;
export type OwnerLease = Readonly<{ ownerId: string; token: OwnerToken; epoch: number; expiresAt: string }>;
export type RunClaim = Readonly<{ run: RunRecord; execution: ExecutionToken; history: readonly Message[] }>;
export type ToolCallReservation = Readonly<{
  providerToolCallId: string;
  name: string;
  args: JsonValue;
  toolCallId?: ToolCallId;
  title?: string;
  kind?: ToolKind;
  locations?: ToolCallLocation[];
  content?: ToolCallContent[];
  _meta?: JsonObject;
}>;
export type ToolCommit = Readonly<{ run: RunRecord; toolCall: ToolCallSnapshot }>;
export type ToolBatchCommit = Readonly<{ run: RunRecord; toolCalls: readonly ToolCallSnapshot[] }>;
export type InteractionRaise = Readonly<{ run: RunRecord; interaction: RunInteraction }>;
export type EntryPhaseSpec = Readonly<{ phase: string; payload?: JsonValue }>;
export type RunRecord = Readonly<{
  id: RunId;
  agentId: AgentId;
  agentSequence: number;
  readySequence: number;
  revision: number;
  state: RunState;
  input: UserInput;
  scope?: ScopeRef;
  cwd?: string;
  initialMessageId?: MessageId;
  invalidatedBy?: Readonly<{ messageId: MessageId; messageRevision: number }>;
  metadata?: JsonObject;
  phasePayload?: JsonValue;
  entryPhases?: readonly EntryPhaseSpec[];
  pinnedConfigToken?: ConfigToken;
  checkpoint?: ExecutionCheckpoint;
  currentPhaseId?: string;
  openInteractions?: readonly RunInteraction[];
  interactionAnswers?: Readonly<Record<string, JsonValue>>;
  execution?: ExecutionToken;
  outcome?: Outcome;
  failure?: RunFailure;
  cancellationReason?: string;
  createdAt: string;
  updatedAt: string;
}>;
export type MessageRevisionResult = Readonly<{
  message: UserMessage & Readonly<{ messageRevision: number }>;
  replacementRun: RunRecord;
  invalidatedRunIds: readonly RunId[];
  affectedToolCallIds: readonly ToolCallId[];
  effectDigest?: string;
}>;
export type RetentionResult = Readonly<{
  deletedRunIds: readonly RunId[];
  deletedToolCallIds: readonly ToolCallId[];
  deletedEventCount: number;
  deletedSnapshotCount?: number;
  deletedBlobCount?: number;
  retentionFloor: EventCursor;
  skipped?: "active_consumers" | "no_eligible_events";
}>;
export type WorkingSetAnchor = Readonly<{
  bindingId: string;
  generation: number;
  throughSeq: number;
}>;
export type PortableWorkingSet = Readonly<{
  version: 1;
  agentId: AgentId;
  configDigest: string;
  configuration: AgentConfiguration;
  compaction?: ContextCompactionRecord;
  activeMessages: readonly Message[];
  anchor?: WorkingSetAnchor;
  workingSetDigest: string;
  exportedAt: string;
}>;
export type AgentSummary = Readonly<{ id: AgentId; metadata?: JsonObject; parentAgentId?: AgentId; currentConfigIdentity?: string; createdAt: string; activatedAt: string; updatedAt: string }>;
export type RunSummary = Readonly<{ id: RunId; agentId: AgentId; agentSequence: number; state: RunState; metadata?: JsonObject; createdAt: string; updatedAt: string }>;
export type Page<T, Cursor> = Readonly<{ items: readonly T[]; next?: Cursor }>;
export type RunSnapshotBase = Readonly<{
  runId: RunId;
  agentId: AgentId;
  agentSequence: number;
  revision: number;
  input: UserInput;
  scope?: ScopeRef;
  cwd?: string;
  metadata?: JsonObject;
  /** Effective entry Phase payload the Run started with (defaults filled). */
  phasePayload?: JsonValue;
  entryPhases?: readonly EntryPhaseSpec[];
  messageCount: number;
  toolCallCount: number;
  currentPhaseId?: string;
  createdAt: string;
  updatedAt: string;
  cursor: EventCursor;
}>;
export type RunSnapshot = RunSnapshotBase & (
  | Readonly<{ state: "queued" | "running"; currentPhaseId?: string; interactions?: readonly RunInteraction[] }>
  | Readonly<{
      state: "input_required";
      interactions: readonly RunInteraction[];
      answers: Readonly<Record<string, JsonValue>>;
    }>
  | Readonly<{ state: "completed"; outcome: Outcome; output?: AssistantMessage }>
  | Readonly<{ state: "failed"; failure: RunFailure }>
  | Readonly<{ state: "cancelled"; reason?: string }>
);
export type RunBoundary =
  | Readonly<{
      type: "input_required";
      interactions: readonly RunInteraction[];
      answers: Readonly<Record<string, JsonValue>>;
    }>
  | Readonly<{ type: "completed"; outcome: Outcome; output?: AssistantMessage; usage?: LlmTokenUsage }>
  | Readonly<{ type: "failed"; failure: RunFailure }>
  | Readonly<{ type: "cancelled"; reason?: string }>;

export type ConfigResolution = Readonly<
  | { kind: "available"; config: AgentConfiguration | ConfigurationSnapshot }
  | { kind: "deferred"; retryAfterMs?: number }
  | { kind: "unavailable"; reason: string }
>;
export type ModelStreamResolution = Readonly<
  | { kind: "available"; model: ModelRef; stream: StreamFn; contextWindow?: number }
  | { kind: "deferred"; retryAfterMs?: number }
  | { kind: "unavailable"; reason: string }
>;
export type ModelStreamResolveInput = Readonly<{
  agentId: AgentId;
  agentMetadata?: JsonObject;
  runId: RunId;
  snapshot: ConfigurationSnapshot;
  ephemeral: boolean;
  signal: AbortSignal;
}>;
export type ModelStreamResolver = (
  input: ModelStreamResolveInput,
) => ModelStreamResolution | undefined | Promise<ModelStreamResolution | undefined>;
export type ConfigPutResult = Readonly<{ kind: "stored"; token: string } | { kind: "identity_conflict" }>;
export interface ConfigProvider {
  put(input: { agentId: AgentId; agentMetadata?: JsonObject; config: AgentConfiguration | ConfigurationSnapshot; operationId: string; signal: AbortSignal }): Promise<ConfigPutResult>;
  resolve(input: { agentId: AgentId; agentMetadata?: JsonObject; token: ConfigToken; signal: AbortSignal }): Promise<ConfigResolution>;
  delete?(input: { agentId: AgentId; signal: AbortSignal }): Promise<void> | void;
}
export interface OwnedStore {
  readonly lease: OwnerLease;
  createAgentWithConfiguration(input: {
    idempotencyKey: string;
    agentId?: AgentId;
    metadata?: JsonObject;
    parentAgentId?: AgentId;
    configuration?: AgentConfiguration | ConfigurationSnapshot;
    configToken?: ConfigToken;
    configIdentity?: string;
    configOperationId?: string;
    historySeed?: HistorySeed;
    compaction?: ContextCompactionRecord;
  }): Promise<AgentRecord>;
  updateAgentConfigToken(input: { agentId: AgentId; token: ConfigToken; configIdentity?: string; idempotencyKey: string }): Promise<AgentRecord>;
  deleteAgent(input: AgentDeletionRequest): Promise<void>;
  reviseMessage(input: {
    agentId: AgentId;
    messageId: MessageId;
    expectedMessageRevision: number;
    content: UserContent;
    operationId: string;
    effectDigestConfirmation?: string;
  }): Promise<MessageRevisionResult>;
  compact(input?: { now?: string; retentionMs?: number; pruneConsumedEvents?: boolean; pruneOrphanSnapshots?: boolean }): Promise<RetentionResult>;
  contextStatus(agentId: AgentId, contextWindow: number): Promise<ContextStatus>;
  contextMessages(agentId: AgentId, recentTokenBudget?: number): Promise<readonly Message[]>;
  getContextCompaction?(agentId: AgentId): Promise<ContextCompactionRecord | undefined>;
  activeMessagesAfterCompaction?(agentId: AgentId): Promise<{ compaction?: ContextCompactionRecord; messages: readonly Message[] }>;
  commitContextCompaction(record: ContextCompactionRecord): Promise<ContextCompactionRecord>;
  createRun(input: { agentId: AgentId; input: UserInput; metadata?: JsonObject; scope?: ScopeRef; cwd?: string; phasePayload?: JsonValue; entryPhases?: readonly EntryPhaseSpec[]; pinnedConfigToken?: ConfigToken; configuration?: ContextConfiguration; idempotencyKey: string }): Promise<RunRecord>;
  claimRun(input: { runId: RunId; expectedRevision: number; executionId?: ExecutionId; messageId?: MessageId; configToken?: ConfigToken; configuration?: ContextConfiguration; additionalContexts?: readonly ContextCandidate[] }): Promise<RunClaim>;
  failQueuedRun(input: { runId: RunId; expectedRevision: number; failure: QueuedRunFailure }): Promise<RunRecord>;
  commitPhaseEntered(input: { runId: RunId; execution: ExecutionToken; expectedRevision: number; phaseId: string; visit: number }): Promise<RunRecord>;
  commitPhaseOutput(input: { runId: RunId; execution: ExecutionToken; expectedRevision: number; message: AssistantMessage }): Promise<RunRecord>;
  commitInputRequired(input: {
    runId: RunId;
    execution: ExecutionToken;
    expectedRevision: number;
    phase: string;
    prompt?: AssistantMessage;
    checkpoint: ExecutionCheckpoint;
    interactions?: readonly RunInteraction[];
    interactionAnswers?: Readonly<Record<string, JsonValue>>;
    pendingToolCallIds?: readonly ToolCallId[];
  }): Promise<RunRecord>;
  raiseInteraction(input: {
    runId: RunId;
    execution: ExecutionToken;
    expectedRevision: number;
    interaction: RunInteraction;
  }): Promise<InteractionRaise>;
  answerInteraction(input: {
    runId: RunId;
    interactionId: string;
    expectedRevision: number;
    input?: JsonValue;
    cancel?: boolean;
    metadata?: JsonObject;
    pinnedConfigToken?: ConfigToken;
    configuration?: ContextConfiguration;
  }): Promise<RunRecord>;
  commitOutcome(input: {
    runId: RunId;
    execution: ExecutionToken;
    expectedRevision: number;
    outcome?: Outcome;
    failure?: RunFailure;
    output?: AssistantMessage;
  }): Promise<RunRecord>;
  reserveToolCall(input: {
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
  }): Promise<ToolCommit>;
  reserveToolCalls(input: {
    runId: RunId;
    execution: ExecutionToken;
    expectedRevision: number;
    requestMessageId: MessageId;
    calls: readonly ToolCallReservation[];
    /** The model response's blocks, so the request message keeps what preceded the Tool Calls. */
    contentBlocks?: readonly StreamBlock[];
    model?: ModelRef;
    usage?: LlmTokenUsage;
  }): Promise<ToolBatchCommit>;
  startToolCall(input: {
    runId: RunId;
    execution: ExecutionToken;
    expectedRevision: number;
    toolCallId: ToolCallId;
    title?: string;
    kind?: ToolKind;
    locations?: ToolCallLocation[];
    content?: ToolCallContent[];
    _meta?: JsonObject;
  }): Promise<ToolCommit>;
  suspendToolCall(input: {
    runId: RunId;
    execution: ExecutionToken;
    expectedRevision: number;
    toolCallId: ToolCallId;
  }): Promise<ToolCommit>;
  commitToolResult(input: {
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
  }): Promise<ToolCommit>;
  cancelRun(input: { runId: RunId; expectedRevision?: number; reason?: string; output?: AssistantMessage }): Promise<RunRecord>;
  recordToolCall(input: {
    runId: RunId;
    execution?: ExecutionToken;
    update: ToolCall | ToolCallUpdate;
    external?: boolean;
    contentIndex?: number;
  }): Promise<DurableRunEvent>;
  snapshotRun(runId: RunId): Promise<RunSnapshot>;
  runMessages(runId: RunId): Promise<readonly Message[]>;
  history(agentId: AgentId): Promise<readonly Message[]>;
  listAgents(): Promise<readonly AgentRecord[]>;
  listRuns(input?: { agentId?: AgentId; states?: readonly RunState[] }): Promise<readonly RunRecord[]>;
  listAgentsPage?(input?: { after?: AgentListCursor; limit?: number }): Promise<Page<AgentSummary, AgentListCursor>>;
  listRunsPage?(input?: { agentId?: AgentId; states?: readonly RunState[]; after?: RunListCursor; limit?: number }): Promise<Page<RunSummary, RunListCursor>>;
  listEvents(input?: { after?: EventCursor }): Promise<readonly DurableRunEvent[]>;
  openConsumer(consumerId: string): Promise<ConsumerRegistration>;
  advanceConsumerCheckpoint(input: { consumerId: string; cursor: EventCursor }): Promise<void>;
  renewOwner(leaseMs: number): Promise<OwnerLease>;
  sealAndReleaseOwner(): Promise<void>;
}
export interface DurableStore {
  openOwner(input: { ownerId: string; leaseMs: number }): Promise<OwnedStore>;
  defaultConfigProvider?(): ConfigProvider;
}
export type AgentRuntimeOptions = Readonly<{
  store: DurableStore;
  configs?: ConfigProvider;
  resolveModelStream?: ModelStreamResolver;
  concurrency?: number;
  bootstrap?: (registry: RuntimeBootstrapRegistry) => void | Promise<void>;
  host?: import("../extensions").ExtensionHost;
  sessionFiles?: Readonly<{ dir: string }>;
  /** @internal Private / testing parameter to override retry delay */
  retryDelayMs?: number;
}>;
export type DurableConsumer = Readonly<{ caughtUp: Promise<void>; done: Promise<void>; stop(): void }>;
export interface AgentRun {
  readonly id: RunId;
  snapshot(): Promise<RunSnapshot>;
  messages(): Promise<readonly Message[]>;
  observe(options?: { after?: EventCursor; signal?: AbortSignal }): AsyncIterable<RunEvent>;
  wait(options?: { signal?: AbortSignal }): Promise<RunBoundary>;
  respondInteraction(input: { interactionId: string; input?: JsonValue; cancel?: boolean; metadata?: JsonObject }): Promise<void>;
  cancel(reason?: string): Promise<RunBoundary>;
}
export type DurableRunOptions = Readonly<{
  idempotencyKey: string;
  metadata?: JsonObject;
  scope?: ScopeRef;
  cwd?: string;
  phasePayload?: JsonValue;
  entryPhases?: ReadonlyArray<EntryPhaseSpec>;
}>;

export type ControlPhaseRunOptions = Readonly<{
  phase: string;
  payload?: JsonValue;
  input?: UserInput;
  yieldToInput?: boolean;
  idempotencyKey?: string;
  /** Host correlation data merged beside Rowan's reserved `rowan` Control Run metadata. */
  metadata?: JsonObject;
}>;

export type EphemeralRunOptions = Readonly<{
  /** Optional caller-chosen AgentId (useful when an extension provider keys per-run resources by agentId). */
  agentId?: AgentId;
  metadata?: JsonObject;
  scope?: ScopeRef;
  cwd?: string;
  phasePayload?: JsonValue;
  entryPhases?: readonly EntryPhaseSpec[];
  signal?: AbortSignal;
  timeoutMs?: number;
}>;

export interface AgentRuntime {
  readonly host: import("../extensions").ExtensionHost;
  load(input: ResourceLoadInput): Promise<LoadResult>;
  unload(input: ResourceUnloadInput): Promise<LoadResult>;
  createAgent(config: AgentConfiguration | ConfigurationSnapshot, options?: { idempotencyKey?: string; metadata?: JsonObject; historySeed?: HistorySeed }): Promise<AgentId>;
  updateAgentConfig(agentId: AgentId, config: AgentConfiguration | ConfigurationSnapshot, options: { idempotencyKey: string }): Promise<void>;
  resolveConfiguration(config: AgentConfiguration | ConfigurationSnapshot): ConfigurationSnapshot;
  deleteAgent(input: AgentDeletionRequest): Promise<void>;
  revise(agentId: AgentId, input: {
    messageId: MessageId;
    expectedMessageRevision: number;
    content: UserContent;
    operationId: string;
    effectDigestConfirmation?: string;
  }): Promise<MessageRevisionResult>;
  compact(input?: { now?: string; retentionMs?: number; pruneConsumedEvents?: boolean; pruneOrphanSnapshots?: boolean }): Promise<RetentionResult>;
  exportWorkingSet(agentId: AgentId, options?: { anchor?: WorkingSetAnchor }): Promise<PortableWorkingSet>;
  hydrateWorkingSet(workingSet: PortableWorkingSet, options?: { idempotencyKey?: string; metadata?: JsonObject; cwd?: string; expectedAnchor?: WorkingSetAnchor; expectedConfigDigest?: string }): Promise<AgentId>;
  run(agentId: AgentId, input: UserInput, options: DurableRunOptions): Promise<AgentRun>;
  run(agentId: AgentId, options: ControlPhaseRunOptions): Promise<AgentRun>;
  run(config: AgentConfiguration | ConfigurationSnapshot, input: UserInput, options?: EphemeralRunOptions): Promise<AgentRun>;
  getRun(runId: RunId): AgentRun;
  history(agentId: AgentId): Promise<readonly Message[]>;
  listAgents(input?: { after?: AgentListCursor; limit?: number }): Promise<Page<AgentSummary, AgentListCursor>>;
  listRuns(input?: { agentId?: AgentId; states?: readonly RunState[]; after?: RunListCursor; limit?: number }): Promise<Page<RunSummary, RunListCursor>>;
  consume(input: { consumerId: string; signal: AbortSignal; onEvent(event: DurableRunEvent, context: Readonly<{ signal: AbortSignal }>): void | Promise<void> }): Promise<DurableConsumer>;
  close(): Promise<void>;
}
export type ConsumerRegistration = Readonly<{ cursor?: EventCursor; waterline: EventCursor }>;

const METADATA_LIMIT = 64 * 1024;
function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
function hasOnlyKeys(value: object, allowed: readonly string[]): boolean {
  return Reflect.ownKeys(value).every((key) => typeof key === "string" && allowed.includes(key));
}
function isMetadata(value: unknown): value is JsonObject {
  if (!isRecord(value) || !isJsonValue(value)) return false;
  try {
    assertUtf8ByteLimit(canonicalJson(value), METADATA_LIMIT, "metadata");
    return true;
  } catch {
    return false;
  }
}
export function assertMetadata(value: unknown, argument: string): asserts value is JsonObject {
  if (!isMetadata(value)) throw new TypeError(`${argument} must be a JSON-safe metadata object`);
}
export function assertEntryPhases(value: unknown, argument = "entryPhases"): asserts value is readonly EntryPhaseSpec[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new TypeError(`${argument} must be a non-empty array`);
  }
  for (const item of value) {
    if (!isRecord(item) || typeof item.phase !== "string" || item.phase.trim() === "") {
      throw new TypeError(`${argument} items must contain a non-blank phase name`);
    }
    if (item.payload !== undefined) {
      assertJsonValue(item.payload, `${argument}.payload`);
    }
  }
}
export function assertStartOptions(options: Readonly<{
  phasePayload?: JsonValue;
  entryPhases?: ReadonlyArray<EntryPhaseSpec>;
}>): void {
  if (options.phasePayload !== undefined && options.entryPhases !== undefined) {
    throw new TypeError("phasePayload and entryPhases are mutually exclusive");
  }
  if (options.entryPhases !== undefined) assertEntryPhases(options.entryPhases);
}
function isText(value: unknown): boolean { return isRecord(value) && value.type === "text" && typeof value.text === "string"; }
function isImage(value: unknown): boolean { return isRecord(value) && value.type === "image" && typeof value.data === "string" && typeof value.mimeType === "string"; }
function isUserContent(value: unknown): value is UserContent { return typeof value === "string" || (Array.isArray(value) && value.every((part) => isText(part) || isImage(part))); }
function isAssistantContent(value: unknown): value is AssistantContent {
  return typeof value === "string" || (Array.isArray(value) && value.every((part) => {
    if (isText(part)) return true;
    if (!isRecord(part)) return false;
    if (part.type === "thinking") return typeof part.thinking === "string" && (part.signature === undefined || typeof part.signature === "string");
    return part.type === "tool_use"
      && typeof part.toolCallId === "string"
      && typeof part.name === "string"
      && isJsonValue(part.input)
      && (part.signature === undefined || typeof part.signature === "string");
  }));
}
export function normalizeUserInput(input: UserInput): UserInput {
  const normalized = typeof input === "string" ? { content: input } : input;
  if (!isRecord(normalized) || !hasOnlyKeys(normalized, ["content", "metadata", "thinkingLevel", "providerOptions"]) || !isUserContent(normalized.content)) {
    throw new TypeError("input must contain only valid UserContent");
  }
  if (normalized.metadata !== undefined) assertMetadata(normalized.metadata, "input.metadata");
  if (normalized.thinkingLevel !== undefined && !THINKING_LEVELS.includes(normalized.thinkingLevel as ThinkingLevel)) {
    throw new TypeError("input.thinkingLevel must be a valid ThinkingLevel");
  }
  if (normalized.providerOptions !== undefined && (!isRecord(normalized.providerOptions) || !isJsonValue(normalized.providerOptions))) {
    throw new TypeError("input.providerOptions must be a JSON object");
  }
  assertJsonValue(normalized, "input");
  return normalized;
}
export function canonicalUserInput(input: UserInput): string { return canonicalJson(normalizeUserInput(input) as never); }
export function isAssistantMessage(value: unknown): value is AssistantMessage {
  return isRecord(value) && hasOnlyKeys(value, ["id", "agentId", "runId", "messageRevision", "role", "content", "metadata", "sequenceWithinRun", "createdAt", "interrupted", "model", "usage"])
    && typeof value.id === "string" && typeof value.agentId === "string" && typeof value.runId === "string" && value.role === "assistant"
    && (value.messageRevision === undefined || (Number.isInteger(value.messageRevision) && (value.messageRevision as number) >= 0))
    && Number.isInteger(value.sequenceWithinRun) && (value.sequenceWithinRun as number) >= 0 && typeof value.createdAt === "string"
    && isAssistantContent(value.content) && (value.metadata === undefined || isMetadata(value.metadata))
    && (value.interrupted === undefined || typeof value.interrupted === "boolean")
    && (value.model === undefined || (isRecord(value.model) && typeof value.model.provider === "string" && typeof value.model.id === "string"))
    && (value.usage === undefined || isRecord(value.usage));
}
function isToolResult(value: unknown): value is ToolResult {
  if (!isRecord(value)) return false;
  if (value.structuredContent !== undefined && !isJsonValue(value.structuredContent)) return false;
  if (Array.isArray(value.content)) {
    if (value.isError !== undefined && typeof value.isError !== "boolean") return false;
    return true;
  }
  if (!isJsonValue(value.content) || typeof value.ok !== "boolean") return false;
  const keys = Object.keys(value).filter((k) => k !== "structuredContent").sort();
  const expected = value.ok ? ["content", "ok"] : ["content", "error", "ok"];
  if (JSON.stringify(keys) !== JSON.stringify(expected)) return false;
  return value.ok || typeof value.error === "string";
}
function isToolResultRecord(value: unknown): boolean {
  if (!isRecord(value) || typeof value.toolCallId !== "string" || typeof value.toolName !== "string") return false;
  const result = { ...value };
  delete result.toolCallId;
  delete result.toolName;
  return isToolResult(result);
}
function isOutcome(value: unknown): value is Outcome {
  return isRecord(value) && hasOnlyKeys(value, ["id", "message", "payload", "toolResults"])
    && typeof value.id === "string" && typeof value.message === "string"
    && (value.payload === undefined || isJsonValue(value.payload))
    && (value.toolResults === undefined || (Array.isArray(value.toolResults) && value.toolResults.every(isToolResultRecord)));
}
function isWithdrawnUserInput(value: unknown): value is WithdrawnUserInput {
  return isRecord(value) && hasOnlyKeys(value, ["messageId", "content"])
    && typeof value.messageId === "string" && isUserContent(value.content);
}

export function isRunFailure(value: unknown): value is RunFailure {
  if (!isRecord(value) || typeof value.code !== "string" || typeof value.message !== "string") return false;
  if (value.withdrawnInput !== undefined && !isWithdrawnUserInput(value.withdrawnInput)) return false;
  const baseKeys = value.withdrawnInput !== undefined ? ["withdrawnInput"] : [];
  switch (value.code) {
    case "configuration_unavailable": return hasOnlyKeys(value, ["code", "message", ...baseKeys]);
    case "checkpoint_incompatible": return hasOnlyKeys(value, ["code", "message", "expected", "actual", ...baseKeys])
      && isRecord(value.expected) && typeof value.expected.codec === "string" && Array.isArray(value.expected.versions) && value.expected.versions.every((v) => Number.isInteger(v))
      && isRecord(value.actual) && typeof value.actual.codec === "string" && Number.isInteger(value.actual.version);
    case "runtime_interrupted": return hasOnlyKeys(value, ["code", "message", "ownerEpoch", ...baseKeys]) && Number.isInteger(value.ownerEpoch) && (value.ownerEpoch as number) >= 0;
    case "tool_indeterminate": return hasOnlyKeys(value, ["code", "message", "toolCallIds", ...baseKeys]) && Array.isArray(value.toolCallIds) && value.toolCallIds.length > 0 && value.toolCallIds.every((id) => typeof id === "string");
    case "timeout": return hasOnlyKeys(value, ["code", "message", "timeoutMs", ...baseKeys])
      && typeof value.timeoutMs === "number" && Number.isFinite(value.timeoutMs) && value.timeoutMs > 0;
    case "execution_failed": return hasOnlyKeys(value, ["code", "message", "details", ...baseKeys]) && (value.details === undefined || isJsonValue(value.details));
    default: return false;
  }
}
function assertAssistantReference(message: unknown, agentId: string, runId: string, committedMessages: readonly Message[] | undefined, argument: string): asserts message is AssistantMessage {
  if (!isAssistantMessage(message) || message.agentId !== agentId || message.runId !== runId) throw new TypeError(`${argument} must be an AssistantMessage from this Run`);
  if (!committedMessages) throw new TypeError(`${argument} must reference committed history`);
  const committed = committedMessages.find((candidate) => candidate.id === message.id);
  if (!committed || !isAssistantMessage(committed) || committed.agentId !== agentId || committed.runId !== runId) throw new TypeError(`${argument} must reference a committed AssistantMessage`);
}
export function assertValidRunSnapshot(value: unknown, options: { committedMessages?: readonly Message[] } = {}): asserts value is RunSnapshot {
  if (!isRecord(value) || typeof value.runId !== "string" || typeof value.agentId !== "string" || !Number.isInteger(value.agentSequence) || (value.agentSequence as number) < 0 || !Number.isInteger(value.revision) || (value.revision as number) < 0 || typeof value.createdAt !== "string" || typeof value.updatedAt !== "string" || typeof value.cursor !== "string" || !Number.isInteger(value.messageCount) || !Number.isInteger(value.toolCallCount) || (value.messageCount as number) < 0 || (value.toolCallCount as number) < 0) throw new TypeError("Invalid Run snapshot base");
  normalizeUserInput(value.input as UserInput);
  if (value.metadata !== undefined) assertMetadata(value.metadata, "snapshot.metadata");
  switch (value.state) {
    case "queued":
    case "running":
      if (["request", "outcome", "output", "failure", "reason"].some((key) => key in value)) throw new TypeError("Snapshot contains incompatible state data");
      return;
    case "input_required":
      if (!Array.isArray(value.interactions)) throw new TypeError("Invalid interactions array in input_required snapshot");
      if (!isRecord(value.answers)) throw new TypeError("Invalid answers in input_required snapshot");
      if (["request", "outcome", "output", "failure", "reason"].some((key) => key in value)) throw new TypeError("Input-required snapshot contains incompatible data");
      return;
    case "completed":
      if (!isOutcome(value.outcome)) throw new TypeError("Invalid completed outcome");
      if (value.output !== undefined) assertAssistantReference(value.output, value.agentId, value.runId, options.committedMessages, "output");
      if (["request", "failure", "reason"].some((key) => key in value)) throw new TypeError("Completed snapshot contains incompatible data");
      return;
    case "failed":
      if (!isRunFailure(value.failure) || ["request", "outcome", "output", "reason"].some((key) => key in value)) throw new TypeError("Invalid failed snapshot");
      return;
    case "cancelled":
      if ((value.reason !== undefined && typeof value.reason !== "string") || ["request", "outcome", "output", "failure"].some((key) => key in value)) throw new TypeError("Invalid cancelled snapshot");
      return;
    default:
      throw new TypeError("Invalid Run state");
  }
}
export type ValidatedAgentConfiguration = AgentConfiguration | ConfigurationSnapshot;

export function validateAgentConfiguration(
  config: AgentConfiguration | ConfigurationSnapshot,
): ValidatedAgentConfiguration {
  if (isConfigurationSnapshot(config)) return config;
  if (!config || typeof config !== "object") throw new TypeError("config is invalid");
  if (config.identity !== undefined) assertConfigIdentity(config.identity);
  const record = config as unknown as Record<string, unknown>;
  const definitionValue = record.definition;
  const inlineOnlyFields = ["prompt", "name", "description", "tools", "skills", "bundledSkills", "phases"];
  const isRegistered = definitionValue !== undefined;
  if (isRegistered && inlineOnlyFields.some((field) => Object.hasOwn(record, field))) {
    throw new TypeError("Registered Agent configuration cannot include inline-only fields");
  }
  const resourceView = normalizeResourceView(config.resourceView);
  validateMaxAttempts(config.maxAttempts);
  const generation = config.generation === undefined
    ? undefined
    : validateAgentGenerationOptions(config.generation);
  const model = normalizeAgentModel(record.model);
  const contexts = normalizeContextCandidates(config.contexts, "Context candidate");
  const additionalContexts = normalizeContextCandidates(config.additionalContexts, "Additional Context candidate");
  const common = {
    ...config,
    model,
    resourceView,
    ...(contexts === undefined ? {} : { contexts }),
    ...(additionalContexts === undefined ? {} : { additionalContexts }),
    ...(generation === undefined ? {} : { generation }),
  };
  if (isRegistered) {
    const definition = normalizeRegisteredDefinition(definitionValue);
    return { ...common, definition } as RegisteredAgentConfiguration;
  }
  const inline = normalizeInlineAgentFields(config);
  return { ...common, ...inline } as InlineAgentConfiguration;
}

export function assertAgentConfiguration(config: AgentConfiguration | ConfigurationSnapshot): void {
  validateAgentConfiguration(config);
}

function normalizeContextCandidates(
  value: readonly ContextCandidate[] | undefined,
  field: string,
): readonly ContextCandidate[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new TypeError(`${field} must be an array`);
  return value.map((context, index) => {
    if (!isRecord(context) || typeof context.name !== "string" || context.name.trim() === "") {
      throw new TypeError(`${field} ${index} name must be non-empty`);
    }
    assertJsonValue(context.value, `${field} "${context.name}" value`);
    return { name: context.name.trim(), value: JSON.parse(canonicalJson(context.value)) as JsonValue };
  });
}

function normalizeAgentModel(value: unknown): ModelConfig | ModelRef {
  if (typeof value === "string") {
    const model = parseModelRef(value.trim());
    if (!model || model.provider.trim() === "" || model.id.trim() === "") {
      throw new TypeError("config.model must be a valid ModelRef string or ModelConfig object");
    }
    return { provider: model.provider.trim(), id: model.id.trim() };
  }
  if (!isRecord(value)
    || typeof value.provider !== "string"
    || value.provider.trim() === ""
    || typeof value.id !== "string"
    || value.id.trim() === "") {
    throw new TypeError("config.model must be a valid ModelRef string or ModelConfig object");
  }

  const provider = value.provider.trim();
  const id = value.id.trim();
  const hasProtocol = Object.hasOwn(value, "protocol");
  const hasBaseUrl = Object.hasOwn(value, "baseUrl");
  if (hasProtocol !== hasBaseUrl) {
    throw new TypeError("config.model must be a valid ModelRef string or ModelConfig object");
  }
  if (!hasProtocol) return { ...value, provider, id } as ModelRef;
  if (
    typeof value.protocol !== "string" ||
    value.protocol.trim() === "" ||
    typeof value.baseUrl !== "string" ||
    value.baseUrl.trim() === ""
  ) {
    throw new TypeError("config.model must be a valid ModelRef string or ModelConfig object");
  }
  return {
    ...value,
    provider,
    id,
    protocol: value.protocol.trim(),
    baseUrl: value.baseUrl.trim(),
  } as ModelConfig;
}

function normalizeRegisteredDefinition(value: unknown): RegisteredAgentConfiguration["definition"] {
  if (typeof value === "string") {
    const name = value.trim();
    if (name === "") throw new TypeError("config.definition must be non-empty");
    return { name };
  }
  if (!isRecord(value) || typeof value.name !== "string" || value.name.trim() === "") {
    throw new TypeError("config.definition.name must be non-empty");
  }
  return {
    name: value.name.trim(),
    ...(value.layer === undefined ? {} : { layer: normalizeDefinitionLayer(value.layer) }),
  };
}

function normalizeDefinitionLayer(value: unknown): DefinitionLayer {
  if (!isRecord(value)) throw new TypeError("config.definition.layer must be an object");
  const layer: {
    description?: string;
    prompt?: string;
    model?: ModelRef;
    tools?: readonly string[];
    skills?: readonly string[];
    phases?: PhaseRegistrySelection;
  } = {};
  for (const field of ["description", "prompt"] as const) {
    const item = value[field];
    if (item !== undefined) {
      if (typeof item !== "string" || item.trim() === "") {
        throw new TypeError(`config.definition.layer.${field} must be non-empty`);
      }
      layer[field] = item.trim();
    }
  }
  if (value.model !== undefined) {
    if (!isRecord(value.model)
      || typeof value.model.provider !== "string"
      || value.model.provider.trim() === ""
      || typeof value.model.id !== "string"
      || value.model.id.trim() === "") {
      throw new TypeError("config.definition.layer.model must be a valid model reference");
    }
    layer.model = { provider: value.model.provider.trim(), id: value.model.id.trim() };
  }
  for (const field of ["tools", "skills"] as const) {
    const selection = value[field];
    if (selection === undefined) continue;
    if (!Array.isArray(selection) || !selection.every((item) => typeof item === "string")) {
      throw new TypeError(`config.definition.layer.${field} must be an array of strings`);
    }
    const normalized = normalizeSelectionEntries(selection, field === "tools" ? "Tool" : "Skill");
    layer[field] = normalized.map(({ name, remove }) => remove ? `-${name}` : name);
  }
  if (value.phases !== undefined) {
    if (!isRecord(value.phases) || !Array.isArray(value.phases.phaseIds)) {
      throw new TypeError("config.definition.layer.phases must include phaseIds");
    }
    if (value.phases.entryPhaseId !== null
      && (typeof value.phases.entryPhaseId !== "string" || value.phases.entryPhaseId.trim() === "")) {
      throw new TypeError("config.definition.layer.phases.entryPhaseId must be non-empty or null");
    }
    const phaseIds = normalizeSelectionEntries(value.phases.phaseIds, "Phase")
      .map(({ name, remove }) => remove ? `-${name}` : name);
    layer.phases = {
      entryPhaseId: value.phases.entryPhaseId === null ? null : value.phases.entryPhaseId.trim(),
      phaseIds,
    };
  }
  return layer;
}

export function validateAgentGenerationOptions(generation: unknown): NonNullable<AgentConfiguration["generation"]> {
  if (!isRecord(generation) || Array.isArray(generation)) throw new TypeError("config.generation must be an object");
  const picked = validateModelGenerationOptions(generation, "config.generation", {
    rejectUnknown: true,
    extraKeys: ["providerOptions"],
  });
  if (generation.providerOptions !== undefined
    && (!isRecord(generation.providerOptions) || !isJsonValue(generation.providerOptions))) {
    throw new TypeError("config.generation.providerOptions must be a JSON object");
  }
  return {
    ...picked,
    ...(generation.providerOptions === undefined
      ? {}
      : { providerOptions: generation.providerOptions as JsonObject }),
  };
}

export function assertToolExecutionResult(value: unknown): asserts value is ToolResult {
  if (!isToolResult(value)) throw new TypeError("Tool result must be JSON-safe and contain no Runtime identity");
}
export function projectToolDefinition(tool: Tool): LlmToolDefinition {
  if (typeof tool.name !== "string" || tool.name.length === 0 || typeof tool.description !== "string") throw new TypeError("Tool definition is invalid");
  assertJsonValue(tool.parameters, "tool.parameters");
  if (!isRecord(tool.parameters)) throw new TypeError("tool.parameters must be a JSON object");
  return {
    name: tool.name,
    description: tool.description,
    parameters: JSON.parse(canonicalJson(tool.parameters)) as JsonObject,
    ...(tool._meta !== undefined ? { _meta: tool._meta } : {}),
  };
}
