import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addTokenUsage } from "@mori-ai/models";
import type { LlmTokenUsage, ModelRef, ScopeRef, StreamFn } from "@mori-ai/models";
import type {
  AgentId,
  AssistantMessage,
  ConfigToken,
  ContextCandidate,
  EventCursor,
  EventId,
  ExecutionId,
  JsonObject,
  JsonValue,
  Message,
  MessageId,
  RunEvent,
  RunFailure,
  RunId,
  ToolCallId,
} from "../runtime-events";
import {
  assertMetadata,
  assertStartOptions,
  normalizeContextCandidates,
  normalizeScopeRef,
  normalizeUserInput,
  providerOptionsFromUserInput,
  thinkingLevelFromUserInput,
  type AgentConfig,
  type AgentRecord,
  type AgentRun,
  type AgentRuntimeOptions,
  type ContextCompactionRecord,
  type EntryPhaseSpec,
  type EphemeralRunOptions,
  type ExecutionToken,
  type OwnedStore,
  type PreparedTurn,
  type ResolvedAgentContext,
  type ResourceGrantEntry,
  type RunBoundary,
  type RunClaim,
  type RunRecord,
  type RunSnapshot,
  type Tool as DurableTool,
  type UserInput,
} from "./contracts";
import {
  parseAgentConfig,
  resolveConfigurationSnapshot,
  resolveTurnContexts,
  type AgentGenerationOptions,
  type ConfigurationSnapshot,
} from "./configuration-snapshot";
import {
  configurationDigest,
  configurationView,
  prefixContextConfiguration,
} from "./turn-configuration";
import {
  assembleRegisteredExtensions,
  projectSnapshotContext,
  type ExtensionAssembly,
} from "./extensions";
import { PhaseBindingError } from "./phase-bindings";
import type { RuntimeBootstrapRegistry } from "./extension-lifetime";
import { executeOnce, resolveExecutionMode, type OneShotExecutionInput, type OneShotExecutionResult } from "./execution";
import { interruptAssistantMessage, isParallelPhaseOutput, PARALLEL_PHASE_METADATA_KEY } from "./model-context";
import { COMPACT_PHASE_ID } from "../harness/phases/core-phases";
import { preparePhasePayload } from "../harness/phases/input";
import type { PhaseStatus } from "../harness/phases/types";
import type { PhaseRuntimeRegistry } from "../loop/types";
import { RunInteractionBoundary, RunInteractionCancelledError } from "../harness/phases/interactions";
import type { RunInteractionRequest } from "../harness/phases/interactions";
import type { DelegateOptions, DelegateResult } from "../loop/execution";
import type {
  AgentContext,
  AgentRuntimePort,
  MessageDeltaNotification,
  ModelRetryNotification,
  ThinkingDeltaNotification,
  ToolBatchRunner,
  ToolCallDeltaNotification,
  ToolRunnerInput,
} from "../loop/types";
import { RuntimeError } from "./errors";
import { resolveCatalogModelStream } from "./model-stream";
import { createMergedToolCall, DurableToolExecutor, toolCallArgs, type ExecutionToolConfig } from "./durable-tool-executor";
import { hasUserInput } from "./durable-store";
import type { TransientRunEvent, TransientRunEventHub } from "./transient-run-events";
import { createId, createTimestamp, deferred, withAbort } from "../utils";

const DEFAULT_POLL_MS = 25;
const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_AGENT_ID_LENGTH = 128;
const MAX_CLAIM_RETRIES = 4;
const OWNERSHIP_OR_STATE_CONFLICT = new Set(["run_state_conflict", "runtime_ownership_lost", "run_not_found"]);

export type ActiveExecution = Readonly<{
  controller: AbortController;
  executionId: ExecutionId;
  onRevision(revision: number): void;
  reservedToolCalls: Set<ToolCallId>;
  startedToolCalls: Set<ToolCallId>;
  providerToolCalls: Map<string, ToolCallId>;
}>;

export type ResolvedModelStream = Readonly<{ model: ModelRef; stream: StreamFn; contextWindow?: number }>;

export type TurnPreparationResult =
  | Readonly<{ kind: "ready"; turn: PreparedTurn; resolvedModelStream?: ResolvedModelStream }>
  | Readonly<{ kind: "deferred"; retryAfterMs?: number }>
  | Readonly<{ kind: "unavailable"; reason: string }>
  | Readonly<{ kind: "stale" }>;

export type DurableRunExecutorHost = Readonly<{
  owned: OwnedStore;
  resources: RuntimeBootstrapRegistry;
  executions: Map<RunId, ActiveExecution>;
  cancellationRequested: Set<RunId>;
  cancellationReasons: Map<RunId, string>;
  startedRuns: Set<string>;
  transientEvents: TransientRunEventHub;
  autoCompactionRuns: Set<RunId>;
  retryDelayMs?: number;
  isClosed(): boolean;
  requireAgent(agentId: AgentId): Promise<AgentRecord>;
  prepareTurnFor(input: Readonly<{
    agent: AgentRecord;
    runId: RunId;
    scope: ScopeRef;
    pinnedConfigToken?: ConfigToken;
    inputTurnContexts?: readonly ContextCandidate[];
    needsContextConfig: boolean;
    resolveModelStream: boolean;
    allowDeferred: boolean;
    signal: AbortSignal;
  }>): Promise<TurnPreparationResult>;
  registerPreparationController(runId: RunId, controller: AbortController): () => void;
  archiveDirFor(agentId: AgentId): string | undefined;
  cancelLiveInteractions(runId: RunId, reason: string): void;
  handleRunEnd(runId: RunId, agentId: AgentId, outcome: unknown): Promise<void>;
  liveInteract(
    runId: RunId,
    request: RunInteractionRequest,
    signal: AbortSignal,
    execution: ExecutionToken,
    expectedRevision: number,
    onRevision: (revision: number) => void,
  ): Promise<JsonValue>;
  delegate(parentAgentId: AgentId, options: DelegateOptions & { idempotencyKey: string }): Promise<DelegateResult>;
  start(
    agentId: AgentId,
    input: UserInput,
    options: { idempotencyKey: string; metadata?: JsonObject },
  ): Promise<AgentRun>;
  pump(): Promise<void>;
  failQueued(run: RunRecord, message: string): Promise<void>;
  tools: DurableToolExecutor;
}>;

export type EphemeralRunHost = Readonly<{
  resources: RuntimeBootstrapRegistry;
  defaultModel?: ModelRef;
  resolveModelStream?: AgentRuntimeOptions["resolveModelStream"];
  grantsFor(input: Readonly<{ agentId: AgentId; agentMetadata?: JsonObject; scope: ScopeRef }>): readonly ResourceGrantEntry[];
  resolveStreamsForSnapshot(input: Readonly<{
    snapshot: ConfigurationSnapshot;
    agentId: AgentId;
    agentMetadata?: JsonObject;
    runId: RunId;
    scope: ScopeRef;
    ephemeral: boolean;
    pinned: boolean;
    allowDeferred: boolean;
    signal: AbortSignal;
  }>): Promise<
    | { kind: "available"; snapshot: ConfigurationSnapshot; model: ModelRef; stream: StreamFn; contextWindow?: number }
    | { kind: "deferred"; retryAfterMs?: number }
    | { kind: "unavailable"; reason: string }
  >;
  assertOpen(): void;
  isClosed(): boolean;
  registerController(controller: AbortController): () => void;
  registerTask(task: Promise<void>): () => void;
}>;

type ExecutionMode = "single" | "phase";

type ResolvedTurnPlan = Readonly<{
  snapshot: ConfigurationSnapshot;
  mode: ExecutionMode;
  assembly: ExtensionAssembly;
  phaseRegistry?: PhaseRuntimeRegistry;
  model: ModelRef;
  stream: StreamFn;
  contextWindow?: number;
  generation?: AgentGenerationOptions;
  initialPhasePayload?: JsonValue;
  entryPhases?: readonly EntryPhaseSpec[];
}>;

type ExecuteTurnLifecycle = Omit<
  OneShotExecutionInput,
  "mode" | "canonicalMessages" | "context" | "model" | "generation" | "stream" | "beforeToolCall" | "afterToolCall" | "beforePhase" | "afterPhase" | "beforePrompt" | "initialPhasePayload" | "entryPhases"
> & Readonly<{
  context: AgentContext;
  afterPhase?: OneShotExecutionInput["afterPhase"];
}>;

type RunTurnLifecycle = Readonly<{
  buildContext(): Promise<AgentContext> | AgentContext;
  beforeExecute?(): Promise<void> | void;
  turnOptions(context: AgentContext): Omit<ExecuteTurnLifecycle, "context">;
  abortSignal?: AbortSignal;
  abortOnSignal?: boolean;
  recoverFromFailure?(
    result: Extract<OneShotExecutionResult, { type: "failed" }>,
    context: AgentContext,
    rerun: (nextContext: AgentContext) => Promise<OneShotExecutionResult>,
  ): Promise<Readonly<{ result: OneShotExecutionResult; context: AgentContext }>>;
  beforeSettle?(result: OneShotExecutionResult): Promise<void>;
  isCancelled(): boolean;
  settleCancelled(result: OneShotExecutionResult, context: AgentContext): Promise<void> | void;
  settleInputRequired(result: Extract<OneShotExecutionResult, { type: "input_required" }>, context: AgentContext): Promise<void> | void;
  settleCompleted(result: Extract<OneShotExecutionResult, { type: "completed" }>, context: AgentContext): Promise<void> | void;
  settleFailed(result: Extract<OneShotExecutionResult, { type: "failed" }>, context: AgentContext): Promise<void> | void;
  settleError(error: unknown): Promise<void> | void;
  cleanup?(): Promise<void> | void;
}>;

function ephemeralArchiveDir(runId: RunId): string {
  return join(tmpdir(), "rowan-tool-results", "ephemeral", runId);
}

function assertEphemeralAgentId(agentId: unknown): asserts agentId is AgentId {
  if (
    typeof agentId !== "string"
    || agentId.length === 0
    || agentId.length > MAX_AGENT_ID_LENGTH
    || agentId.includes("/")
    || agentId.includes("\\")
    || agentId.includes("..")
    || agentId.includes("\0")
  ) {
    throw new TypeError(
      `agentId must be a non-empty string of at most ${MAX_AGENT_ID_LENGTH} characters without "/", "\\", "..", or NUL bytes`,
    );
  }
}

export function abortError(message = "Operation aborted."): Error {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

function abortReason(signal?: AbortSignal): unknown {
  return signal?.reason !== undefined ? signal.reason : abortError("Ephemeral run aborted.");
}

function errorMessage(error: unknown, fallback = "Execution failed."): string {
  return error instanceof Error ? error.message : String(error ?? fallback);
}

function failureOutcome(message: string, status: "failed" | "cancelled"): Readonly<Record<string, unknown>> {
  return { id: createId("out"), status, message };
}

export function normalizePhaseRegistry(registry: PhaseRuntimeRegistry | undefined): PhaseRuntimeRegistry {
  for (const [name] of registry?.phases ?? []) {
    if (name === "continue" || name === "previous") {
      throw new TypeError(`Configured Phase name "${name}" is reserved by Rowan routing controls.`);
    }
  }
  return {
    phases: new Map(registry?.phases ?? []),
    entryPhaseId: registry?.entryPhaseId ?? null,
  };
}

function removedTool(tool: DurableTool): DurableTool {
  return {
    ...tool,
    execute: async () => ({
      ok: false,
      content: null,
      error: `Tool "${tool.name}" was removed.`,
    }),
  };
}

function combineTurnTools(prefixTools: readonly DurableTool[], turnTools: readonly DurableTool[]): DurableTool[] {
  const turnByName = new Map(turnTools.map((tool) => [tool.name, tool]));
  const prefixNames = new Set(prefixTools.map(({ name }) => name));
  return [
    ...prefixTools.map((tool) => turnByName.get(tool.name) ?? removedTool(tool)),
    ...turnTools.filter(({ name }) => !prefixNames.has(name)),
  ];
}

function resolveTurnGeneration(
  generation: AgentGenerationOptions | undefined,
  input: UserInput,
): AgentGenerationOptions | undefined {
  const thinkingLevel = thinkingLevelFromUserInput(input);
  const providerOptions = providerOptionsFromUserInput(input);
  if (thinkingLevel === undefined && providerOptions === undefined) return generation;
  return {
    ...generation,
    ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
    ...(providerOptions === undefined
      ? {}
      : { providerOptions: { ...generation?.providerOptions, ...providerOptions } }),
  };
}

function buildExecutionModelContext(input: {
  assembly: ExtensionAssembly;
  mode: ExecutionMode;
  phaseRegistry?: PhaseRuntimeRegistry;
  messages: readonly Message[];
  prefix?: ResolvedAgentContext;
  controlPhase?: string;
  phaseId?: string;
}): { context: AgentContext; tools: readonly DurableTool[] } {
  const prefixContext = input.prefix ?? input.assembly.context;
  const combinedTools = input.prefix
    ? combineTurnTools(prefixContext.tools, input.assembly.context.tools)
    : [...input.assembly.context.tools];
  const executionContext: AgentContext = {
    systemPrompt: prefixContext.systemPrompt,
    messages: input.messages.filter((message) => !isParallelPhaseOutput(message)),
    tools: combinedTools,
    skills: [...input.assembly.context.skills],
  };
  if (input.mode === "phase" && input.phaseRegistry) {
    const targetPhase = input.phaseId ?? input.controlPhase;
    executionContext.phases = targetPhase !== undefined
      ? { ...input.phaseRegistry, entryPhaseId: targetPhase }
      : input.phaseRegistry;
  }
  if (input.prefix) {
    executionContext.prefix = {
      systemPrompt: prefixContext.systemPrompt,
      tools: [...prefixContext.tools],
      skills: [...prefixContext.skills],
      ...(input.prefix.phases ? { phases: normalizePhaseRegistry(input.prefix.phases) } : {}),
    };
  }
  return { context: executionContext, tools: combinedTools };
}

function createTransientEventHandlers(
  runId: RunId,
  executionId: ExecutionId,
  emit: (event: TransientRunEvent) => void,
  shouldEmit: () => boolean,
  options?: Readonly<{
    shouldEmitPhaseStatus?: () => boolean;
    onToolReportRecord?: (event: Parameters<NonNullable<OneShotExecutionInput["onToolReport"]>>[0]) => void;
  }>,
): Pick<
  OneShotExecutionInput,
  "onMessageDelta" | "onThinkingDelta" | "onToolCallDelta" | "onModelRetry" | "onPhaseStatus" | "onToolReport"
> {
  return {
    onMessageDelta: (event: MessageDeltaNotification) => {
      if (!shouldEmit()) return;
      emit({ kind: "message_delta", durability: "transient", runId, executionId, messageId: event.messageId as MessageId, offset: event.offset, text: event.text });
    },
    onThinkingDelta: (event: ThinkingDeltaNotification) => {
      if (!shouldEmit()) return;
      emit({ kind: "thinking_delta", durability: "transient", runId, executionId, messageId: event.messageId as MessageId, blockIndex: event.blockIndex, offset: event.offset, text: event.text });
    },
    onToolCallDelta: (event: ToolCallDeltaNotification) => {
      if (!shouldEmit()) return;
      emit({ kind: "tool_call_delta", durability: "transient", runId, executionId, messageId: event.messageId as MessageId, providerToolCallId: event.providerToolCallId, toolName: event.toolName, arguments: event.arguments, args: event.args });
    },
    onModelRetry: (event: ModelRetryNotification) => {
      if (!shouldEmit()) return;
      emit({ kind: "model_retry", durability: "transient", runId, executionId, attempt: event.attempt, maxRetries: event.maxRetries, delayMs: event.delayMs, error: event.error });
    },
    onPhaseStatus: (phaseId: string, status: PhaseStatus) => {
      if (!(options?.shouldEmitPhaseStatus ? options.shouldEmitPhaseStatus() : shouldEmit())) return;
      emit({ kind: "phase_status", durability: "transient", runId, executionId, phaseId, status });
    },
    onToolReport: (event) => {
      if (!shouldEmit()) return;
      emit({
        kind: "tool_state_changed",
        durability: "transient",
        runId: event.runId ?? runId,
        executionId,
        transition: { from: null, to: event.update.status ?? "in_progress" },
        toolCall: event.update,
        external: true,
        ...(event.contentIndex === undefined ? {} : { contentIndex: event.contentIndex }),
      });
      options?.onToolReportRecord?.(event);
    },
  };
}

async function emitRunStartEvent(
  extensionRunner: RuntimeBootstrapRegistry["extensionRunner"],
  runId: RunId,
  agentId: AgentId,
  input: unknown,
  metadata: Readonly<Record<string, unknown>> | undefined,
): Promise<void> {
  const turn: JsonObject = typeof input === "object" && input !== null && !Array.isArray(input)
    ? input as JsonObject
    : {};
  await extensionRunner.emitRunStart({
    runId,
    agentId,
    metadata: metadata ?? {},
    turn,
  });
}

async function prepareTurn(input: Readonly<{
  snapshot: ConfigurationSnapshot;
  extensionRunner: RuntimeBootstrapRegistry["extensionRunner"];
  userInput: UserInput;
  cwd?: string;
  toolArchiveDir?: string;
  scope?: ScopeRef;
  agentId?: AgentId;
  phaseBindings?: import("./phase-bindings").PhaseBindingRegistry;
  resolveTool?: import("./extensions").ExtensionAssemblyOptions["resolveTool"];
  signal?: AbortSignal;
  assembly?: ExtensionAssembly;
  resolvedModelStream?: ResolvedModelStream;
  controlPhase?: string;
  phaseId?: string;
  initialPhasePayload?: JsonValue;
  entryPhases?: readonly EntryPhaseSpec[];
}>): Promise<ResolvedTurnPlan> {
  const assembly = input.assembly ?? await assembleRegisteredExtensions(input.snapshot, input.extensionRunner, {
    ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
    ...(input.toolArchiveDir === undefined ? {} : { toolArchiveDir: input.toolArchiveDir }),
    ...(input.scope === undefined ? {} : { scope: input.scope }),
    ...(input.agentId === undefined ? {} : { agentId: input.agentId }),
    ...(input.phaseBindings === undefined ? {} : { phaseBindings: input.phaseBindings }),
    ...(input.resolveTool === undefined ? {} : { resolveTool: input.resolveTool }),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  });
  const mode = resolveExecutionMode({
    phases: assembly.context.phases,
    controlPhase: input.controlPhase,
    phaseId: input.phaseId,
    entryPhases: input.entryPhases,
  });
  const phaseRegistry = mode === "phase" ? normalizePhaseRegistry(assembly.context.phases) : undefined;
  let initialPhasePayload = input.initialPhasePayload;
  if (initialPhasePayload !== undefined && phaseRegistry) {
    const entryPhaseId = input.phaseId ?? input.controlPhase ?? phaseRegistry.entryPhaseId;
    const phase = entryPhaseId ? assembly.context.phases?.phases.get(entryPhaseId) : undefined;
    initialPhasePayload = preparePhasePayload(phase?.input, initialPhasePayload);
  }
  const resolved = input.resolvedModelStream ?? await resolveCatalogModelStream(input.snapshot.model);
  const generation = resolveTurnGeneration(input.snapshot.generation, input.userInput);
  return {
    snapshot: input.snapshot,
    mode,
    assembly,
    ...(phaseRegistry === undefined ? {} : { phaseRegistry }),
    model: resolved.model,
    stream: resolved.stream,
    ...(resolved.contextWindow === undefined ? {} : { contextWindow: resolved.contextWindow }),
    ...(generation === undefined ? {} : { generation }),
    ...(initialPhasePayload === undefined ? {} : { initialPhasePayload }),
    ...(input.entryPhases === undefined ? {} : { entryPhases: input.entryPhases }),
  };
}

async function executeTurn(
  plan: ResolvedTurnPlan,
  lifecycle: ExecuteTurnLifecycle,
): Promise<OneShotExecutionResult> {
  const { context: fullContext, afterPhase, ...executionInput } = lifecycle;
  const resolvedAfterPhase = afterPhase ?? plan.assembly.afterPhase;
  const { messages: canonicalMessages, ...context } = fullContext;
  return executeOnce({
    ...executionInput,
    mode: plan.mode,
    canonicalMessages,
    context,
    onContext: plan.assembly.setContext,
    model: plan.model,
    stream: plan.stream,
    ...(plan.generation === undefined ? {} : { generation: plan.generation }),
    ...(plan.initialPhasePayload === undefined ? {} : { initialPhasePayload: plan.initialPhasePayload }),
    ...(plan.entryPhases === undefined ? {} : { entryPhases: plan.entryPhases }),
    ...(plan.assembly.beforeToolCall === undefined ? {} : { beforeToolCall: plan.assembly.beforeToolCall }),
    ...(plan.assembly.afterToolCall === undefined ? {} : { afterToolCall: plan.assembly.afterToolCall }),
    ...(plan.assembly.beforePhase === undefined ? {} : { beforePhase: plan.assembly.beforePhase }),
    ...(resolvedAfterPhase === undefined ? {} : { afterPhase: resolvedAfterPhase }),
    ...(plan.assembly.beforePrompt === undefined ? {} : { beforePrompt: plan.assembly.beforePrompt }),
  });
}

async function runTurn(plan: ResolvedTurnPlan, lifecycle: RunTurnLifecycle): Promise<void> {
  try {
    let context = await lifecycle.buildContext();
    await lifecycle.beforeExecute?.();
    const invoke = async (targetContext: AgentContext): Promise<OneShotExecutionResult> => {
      const promise = executeTurn(plan, { context: targetContext, ...lifecycle.turnOptions(targetContext) });
      if (!lifecycle.abortOnSignal || !lifecycle.abortSignal) return promise;
      void promise.catch(() => undefined);
      return withAbort(promise, lifecycle.abortSignal);
    };
    let result = await invoke(context);
    if (result.type === "failed" && lifecycle.recoverFromFailure) {
      const recovered = await lifecycle.recoverFromFailure(result, context, invoke);
      result = recovered.result;
      context = recovered.context;
    }
    if (lifecycle.abortOnSignal && lifecycle.abortSignal?.aborted) {
      throw lifecycle.abortSignal.reason ?? abortReason();
    }
    await lifecycle.beforeSettle?.(result);
    if (lifecycle.isCancelled()) {
      await lifecycle.settleCancelled(result, context);
      return;
    }
    if (result.type === "input_required") {
      await lifecycle.settleInputRequired(result, context);
      return;
    }
    if (result.type === "completed") {
      await lifecycle.settleCompleted(result, context);
      return;
    }
    await lifecycle.settleFailed(result, context);
  } catch (error) {
    await lifecycle.settleError(error);
  } finally {
    await lifecycle.cleanup?.();
  }
}

export function computeRunUsage(messages: readonly Message[]): LlmTokenUsage | undefined {
  let usage: LlmTokenUsage | undefined;
  for (const message of messages) {
    if (message.role === "assistant" && message.usage !== undefined) {
      usage = addTokenUsage(usage, message.usage);
    }
  }
  return usage;
}

function countToolUses(message: Message): number {
  if (message.role !== "assistant" || !Array.isArray(message.content)) return 0;
  return message.content.filter((part) => part.type === "tool_use").length;
}

function rowanPhaseMetadata(run: RunRecord): Record<string, unknown> | undefined {
  const rowan = run.metadata?.rowan;
  if (typeof rowan !== "object" || rowan === null || (rowan as { kind?: unknown }).kind !== "phase") return undefined;
  return rowan as Record<string, unknown>;
}

export function controlRunPhase(run: RunRecord): string | undefined {
  const phase = rowanPhaseMetadata(run)?.phase;
  return typeof phase === "string" && phase.length > 0 ? phase : undefined;
}

function controlRunPayload(run: RunRecord): JsonValue | undefined {
  return rowanPhaseMetadata(run)?.payload as JsonValue | undefined;
}

export function isYieldingControlPhaseRun(run: RunRecord): boolean {
  return rowanPhaseMetadata(run)?.yieldToInput === true;
}

export function isCompactControlRun(run: RunRecord): boolean {
  return controlRunPhase(run) === COMPACT_PHASE_ID;
}

export async function resolveContextWindowForModel(model: ModelRef): Promise<number> {
  const resolved = await resolveCatalogModelStream(model).catch(() => undefined);
  return resolved?.contextWindow ?? 128_000;
}

function estimateRunInputTokens(input: UserInput): number {
  const content = typeof input === "string" ? input : input.content;
  const text = typeof content === "string"
    ? content
    : content.map((part) => part.type === "text" ? part.text : part.data).join("\n");
  return Math.ceil(text.length / 4) + 20;
}

function isContextOverflowError(error: unknown): boolean {
  const message = error instanceof Error
    ? `${error.name} ${error.message}`
    : typeof error === "string"
      ? error
      : (() => {
          try { return JSON.stringify(error); } catch { return String(error); }
        })();
  return /context(?:\s|_|-)?(?:length|window|limit|overflow|exceed)|(?:maximum|max).{0,24}tokens|too many tokens|prompt.{0,24}(?:too large|exceed|limit)/i.test(message);
}

function compactSummary(payload: unknown): string | undefined {
  if (typeof payload !== "object" || payload === null || !("summary" in payload)) return undefined;
  const summary = (payload as { summary?: unknown }).summary;
  return typeof summary === "string" && summary.trim().length > 0 ? summary : undefined;
}

function compactOutputInstructions(payload: unknown): string | undefined {
  if (typeof payload !== "object" || payload === null || !("instructions" in payload)) return undefined;
  const instructions = (payload as { instructions?: unknown }).instructions;
  return typeof instructions === "string" && instructions.trim().length > 0 ? instructions.trim() : undefined;
}

function isCompactionOutcome(payload: unknown): boolean {
  return typeof payload === "object" && payload !== null && (payload as { kind?: unknown }).kind === "context_compaction";
}

function promptMessage(run: RunRecord, prompt: string, sequence: number): AssistantMessage {
  return { id: createId("msg") as MessageId, agentId: run.agentId, runId: run.id, role: "assistant", content: prompt, sequenceWithinRun: sequence, createdAt: new Date().toISOString() };
}

function latestAssistant(messages: readonly Message[], historyLength: number, interrupted = false): AssistantMessage | undefined {
  const message = [...messages.slice(historyLength)].reverse().find(
    (candidate): candidate is AssistantMessage => candidate.role === "assistant",
  );
  if (!message) return undefined;
  return interrupted ? interruptAssistantMessage(message) : message;
}

function hasVisibleAssistantText(message: AssistantMessage): boolean {
  return typeof message.content === "string"
    ? message.content.length > 0
    : message.content.some((part) => part.type === "text" && part.text.length > 0);
}

async function prefixContextFor(
  host: DurableRunExecutorHost,
  input: Readonly<{ messages: readonly Message[]; agentId: AgentId; turnToken: ConfigToken }>,
): Promise<ResolvedAgentContext | undefined> {
  const prefix = prefixContextConfiguration(input.messages);
  if (prefix === undefined || prefix.token === input.turnToken) return undefined;
  const snapshot = await host.owned.getSnapshot(input.agentId, prefix.token);
  return snapshot ? projectSnapshotContext(snapshot) : undefined;
}

async function cancelQueuedBeforeClaim(host: DurableRunExecutorHost, run: RunRecord): Promise<void> {
  await host.owned.cancelRun({
    runId: run.id,
    expectedRevision: run.revision,
    reason: host.cancellationReasons.get(run.id) ?? "Agent run stopped.",
  }).catch((error) => {
    if (!(error instanceof RuntimeError) || !OWNERSHIP_OR_STATE_CONFLICT.has(error.code)) throw error;
  });
}

export async function startEphemeralRun(
  host: EphemeralRunHost,
  config: AgentConfig,
  input: UserInput,
  options: EphemeralRunOptions = {},
): Promise<AgentRun> {
  host.assertOpen();
  if (
    options.timeoutMs !== undefined
    && (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0 || options.timeoutMs > MAX_TIMEOUT_MS)
  ) {
    throw new RangeError(`timeoutMs must be a positive finite number no greater than ${MAX_TIMEOUT_MS}`);
  }
  assertStartOptions(options);
  if (options.agentId !== undefined) assertEphemeralAgentId(options.agentId);
  if (options.metadata !== undefined) assertMetadata(options.metadata, "metadata");
  if (options.signal?.aborted) throw abortReason(options.signal);
  if (options.signal != null && typeof options.signal.addEventListener !== "function") {
    throw new TypeError("options.signal must be an AbortSignal");
  }

  const parsedConfig = parseAgentConfig(config);
  const normalizedInput = normalizeUserInput(input);
  const scope: ScopeRef = options.scope === undefined ? [] : normalizeScopeRef(options.scope, "options.scope");
  const inputTurnContexts = normalizeContextCandidates(options.turnContexts, "options.turnContexts");
  const agentId = options.agentId ?? (createId("agent") as AgentId);
  const runId = createId("run") as RunId;
  const executionId = createId("exec") as ExecutionId;
  const grants = host.grantsFor({
    agentId,
    ...(options.metadata === undefined ? {} : { agentMetadata: options.metadata }),
    scope,
  });
  const initialSnapshot = resolveConfigurationSnapshot(host.resources, parsedConfig, {
    grants,
    defaultModel: host.defaultModel,
  }).snapshot;
  const effectiveTurnContexts = resolveTurnContexts(
    initialSnapshot.contexts,
    parsedConfig.turnContexts,
    inputTurnContexts,
  );
  const createdAt = createTimestamp();
  let updatedAt = createdAt;
  let revision = 1;
  let eventSequence = 0;
  let terminalBoundary: RunBoundary | undefined;
  let terminalEmitted = false;
  let toolCallCount = 0;
  let lastOutput: AssistantMessage | undefined;

  const messages: Message[] = [];
  const emittedMessageIds = new Set<string>();
  const eventLog: RunEvent[] = [];
  const waiters = new Set<() => void>();
  const doneDeferred = deferred<RunBoundary>();
  const controller = new AbortController();
  let lastCursor = `ephemeral:${runId}:0` as EventCursor;

  const notifyWaiters = (): void => {
    for (const wake of [...waiters]) {
      waiters.delete(wake);
      wake();
    }
  };
  const pushEvent = (event: RunEvent): void => {
    eventLog.push(event);
    notifyWaiters();
  };
  const emitDurableLike = (payload: Record<string, unknown>): void => {
    const cursor = `ephemeral:${runId}:${++eventSequence}` as EventCursor;
    lastCursor = cursor;
    pushEvent({
      id: createId("evt") as EventId,
      schemaVersion: 1,
      cursor,
      durability: "durable",
      agentId,
      runId,
      runRevision: revision,
      ...(options.metadata === undefined ? {} : { metadata: options.metadata }),
      createdAt: createTimestamp(),
      ...payload,
    } as unknown as RunEvent);
  };
  const commitMessage = (message: Message): void => {
    if (emittedMessageIds.has(message.id)) return;
    emittedMessageIds.add(message.id);
    messages.push(message);
    if (message.role === "assistant") {
      lastOutput = message;
      toolCallCount += countToolUses(message);
    }
    emitDurableLike({ kind: "message_committed", message });
  };
  const buildSnapshot = (): RunSnapshot => {
    const base = {
      runId,
      agentId,
      agentSequence: 0,
      revision,
      input: normalizedInput,
      scope,
      ...(options.metadata === undefined ? {} : { metadata: options.metadata }),
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(options.phasePayload === undefined ? {} : { phasePayload: options.phasePayload }),
      ...(options.entryPhases === undefined ? {} : { entryPhases: options.entryPhases }),
      messageCount: messages.length,
      toolCallCount,
      createdAt,
      updatedAt,
      cursor: lastCursor,
    };
    if (terminalBoundary?.type === "completed") {
      return { ...base, state: "completed", outcome: terminalBoundary.outcome, ...(terminalBoundary.output === undefined ? {} : { output: terminalBoundary.output }) };
    }
    if (terminalBoundary?.type === "failed") return { ...base, state: "failed", failure: terminalBoundary.failure };
    if (terminalBoundary?.type === "cancelled") {
      return { ...base, state: "cancelled", ...(terminalBoundary.reason === undefined ? {} : { reason: terminalBoundary.reason }) };
    }
    return { ...base, state: "running" };
  };

  if (hasUserInput(normalizedInput)) {
    const inputObject = typeof normalizedInput === "string" ? { content: normalizedInput } : normalizedInput;
    commitMessage({
      id: createId("msg") as MessageId,
      agentId,
      runId,
      role: "user",
      content: inputObject.content,
      ...(inputObject.metadata ? { metadata: inputObject.metadata } : {}),
      ...(effectiveTurnContexts.length > 0 ? { contexts: effectiveTurnContexts } : {}),
      sequenceWithinRun: 0,
      createdAt,
    });
  }
  const initialHistory = [...messages];
  emitDurableLike({ kind: "run_state_changed", from: null, to: "running" });

  let callerCancelled = false;
  let cancelReason: string | undefined;
  let timeoutError: Error | undefined;
  let started = false;
  let endOutcome: unknown;
  let archiveDir: string | undefined;
  let finalBoundary: RunBoundary | undefined;
  let ephemeralAssembly: ExtensionAssembly | undefined;

  const setFailed = (failure: RunFailure): void => {
    endOutcome = failureOutcome(failure.message, "failed");
    finalBoundary = { type: "failed", failure };
  };

  const onCallerAbort = () => {
    if (!controller.signal.aborted) controller.abort(abortReason(options.signal));
  };
  const callerAbortListenerAttached = options.signal != null;
  if (callerAbortListenerAttached) options.signal!.addEventListener("abort", onCallerAbort, { once: true });
  const cleanupController = host.registerController(controller);
  const timer = options.timeoutMs === undefined ? undefined : setTimeout(() => {
    if (controller.signal.aborted) return;
    timeoutError = new Error(`Ephemeral run timed out after ${options.timeoutMs}ms.`);
    timeoutError.name = "TimeoutError";
    controller.abort(timeoutError);
  }, options.timeoutMs);

  const transientHandlers = createTransientEventHandlers(
    runId,
    executionId,
    (event) => pushEvent(event as unknown as RunEvent),
    () => !controller.signal.aborted,
  );

  const cleanupAndSettle = async (): Promise<void> => {
    if (timer !== undefined) clearTimeout(timer);
    if (callerAbortListenerAttached) options.signal?.removeEventListener?.("abort", onCallerAbort);
    cleanupController();
    if (started) {
      await host.resources.extensionRunner.emitRunEnd({ runId, agentId, outcome: endOutcome }).catch(() => undefined);
    }
    await ephemeralAssembly?.dispose().catch(() => undefined);
    host.resources.extensionRunner.dropRunState(runId);
    if (archiveDir) await rm(archiveDir, { recursive: true, force: true }).catch(() => undefined);

    const settled: RunBoundary = finalBoundary ?? {
      type: "failed",
      failure: { code: "execution_failed", message: "Ephemeral run ended unexpectedly." },
    };
    revision += 1;
    updatedAt = createTimestamp();
    terminalBoundary = settled;
    if (settled.type === "completed") {
      emitDurableLike({ kind: "run_state_changed", from: "running", to: "completed", outcome: settled.outcome, ...(settled.output === undefined ? {} : { output: settled.output }) });
    } else if (settled.type === "failed") {
      emitDurableLike({ kind: "run_state_changed", from: "running", to: "failed", failure: settled.failure });
    } else if (settled.type === "cancelled") {
      emitDurableLike({ kind: "run_state_changed", from: "running", to: "cancelled", ...(settled.reason === undefined ? {} : { reason: settled.reason }) });
    }
    terminalEmitted = true;
    notifyWaiters();
    doneDeferred.resolve(settled);
  };

  const settleError = (error: unknown): void => {
    const msg = errorMessage(error);
    if (timeoutError !== undefined && options.timeoutMs !== undefined) {
      setFailed({ code: "timeout", message: timeoutError.message, timeoutMs: options.timeoutMs });
    } else if (callerCancelled || controller.signal.aborted) {
      const reason = cancelReason ?? (controller.signal.reason instanceof Error ? controller.signal.reason.message : msg);
      endOutcome = failureOutcome(reason, "cancelled");
      finalBoundary = { type: "cancelled", reason };
    } else if (error instanceof RuntimeError && error.code === "configuration_unavailable") {
      const message = typeof error.details?.reason === "string" && error.details.reason.length > 0 ? error.details.reason : error.message;
      setFailed({ code: "configuration_unavailable", message });
    } else {
      setFailed({
        code: "execution_failed",
        message: msg,
        ...(error instanceof PhaseBindingError ? { details: { code: error.code } } : {}),
      });
    }
  };

  const runBackground = async (): Promise<void> => {
    let plan: ResolvedTurnPlan;
    try {
      if (host.isClosed()) throw new RuntimeError("runtime_closed", null);
      archiveDir = ephemeralArchiveDir(runId);
      const modelRes = await host.resolveStreamsForSnapshot({
        snapshot: initialSnapshot,
        agentId,
        ...(options.metadata === undefined ? {} : { agentMetadata: options.metadata }),
        runId,
        scope,
        ephemeral: true,
        pinned: false,
        allowDeferred: false,
        signal: controller.signal,
      });
      if (modelRes.kind === "unavailable") {
        throw new RuntimeError("configuration_unavailable", { agentId, runId, retryable: false, reason: modelRes.reason });
      }
      if (modelRes.kind === "deferred") {
        throw new RuntimeError("configuration_unavailable", {
          agentId,
          runId,
          retryable: true,
          reason: `Model stream resolution deferred${modelRes.retryAfterMs === undefined ? "" : ` for ${modelRes.retryAfterMs}ms`}.`,
        });
      }
      plan = await prepareTurn({
        snapshot: modelRes.snapshot,
        extensionRunner: host.resources.extensionRunner,
        userInput: normalizedInput,
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        toolArchiveDir: archiveDir,
        agentId,
        scope,
        phaseBindings: host.resources.phaseBindings,
        resolveTool: (ref, origin) => host.resources.resolveToolBinding(ref, origin),
        signal: controller.signal,
        resolvedModelStream: {
          model: modelRes.model,
          stream: modelRes.stream,
          ...(modelRes.contextWindow === undefined ? {} : { contextWindow: modelRes.contextWindow }),
        },
        ...(options.phasePayload === undefined ? {} : { initialPhasePayload: options.phasePayload }),
        ...(options.entryPhases === undefined ? {} : { entryPhases: options.entryPhases }),
      });
      ephemeralAssembly = plan.assembly;
    } catch (error) {
      settleError(error);
      await cleanupAndSettle();
      return;
    }

    await runTurn(plan, {
      buildContext: () => buildExecutionModelContext({
        assembly: plan.assembly,
        mode: plan.mode,
        ...(plan.phaseRegistry === undefined ? {} : { phaseRegistry: plan.phaseRegistry }),
        messages: initialHistory,
      }).context,
      beforeExecute: async () => {
        if (controller.signal.aborted) throw controller.signal.reason ?? abortReason();
        if (host.isClosed()) throw new RuntimeError("runtime_closed", null);
        await emitRunStartEvent(host.resources.extensionRunner, runId, agentId, input, options.metadata);
        started = true;
      },
      turnOptions: () => ({
        execution: {
          agentId,
          runId,
          executionId,
          input: typeof normalizedInput === "string" ? normalizedInput : normalizedInput.content,
          ...(options.metadata === undefined ? {} : { runMetadata: options.metadata }),
          scope,
          ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        },
        ...(plan.snapshot.maxAttempts === undefined ? {} : { maxAttempts: plan.snapshot.maxAttempts }),
        signal: controller.signal,
        onMessage: async (message) => { commitMessage(message); },
        ...transientHandlers,
      }),
      abortSignal: controller.signal,
      abortOnSignal: true,
      isCancelled: () => controller.signal.aborted,
      settleCancelled: () => { throw controller.signal.reason ?? abortReason(); },
      settleInputRequired: () => setFailed({ code: "execution_failed", message: "Ephemeral run cannot suspend for input_required; use a durable Run instead." }),
      settleCompleted: (result) => {
        for (const message of result.messages.slice(initialHistory.length)) commitMessage(message);
        const usage = computeRunUsage(messages);
        endOutcome = result.outcome;
        finalBoundary = {
          type: "completed",
          outcome: result.outcome,
          ...(lastOutput === undefined ? {} : { output: lastOutput }),
          ...(usage === undefined ? {} : { usage }),
        };
      },
      settleFailed: (result) => settleError(result.error),
      settleError,
      cleanup: cleanupAndSettle,
    });
  };

  const backgroundTask = runBackground();
  const cleanupTask = host.registerTask(backgroundTask);
  void backgroundTask.finally(cleanupTask);

  const waitForChange = (signal?: AbortSignal): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      if (signal?.aborted) { reject(abortError()); return; }
      const wake = () => { signal?.removeEventListener("abort", onAbort); resolve(); };
      const onAbort = () => { waiters.delete(wake); reject(abortError()); };
      waiters.add(wake);
      signal?.addEventListener("abort", onAbort, { once: true });
    });

  return {
    id: runId,
    async snapshot(): Promise<RunSnapshot> { return structuredClone(buildSnapshot()); },
    async messages(): Promise<readonly Message[]> { return structuredClone(messages); },
    async *observe(observeOptions?: { after?: EventCursor; signal?: AbortSignal }): AsyncIterable<RunEvent> {
      if (observeOptions?.after !== undefined) {
        throw new TypeError("Ephemeral runs do not support durable observe cursors (options.after).");
      }
      let index = 0;
      while (true) {
        if (index < eventLog.length) { yield structuredClone(eventLog[index++]!); continue; }
        if (terminalEmitted) return;
        if (observeOptions?.signal?.aborted) throw abortError();
        await waitForChange(observeOptions?.signal);
      }
    },
    async wait(waitOptions?: { signal?: AbortSignal }): Promise<RunBoundary> {
      if (waitOptions?.signal?.aborted) throw abortError();
      return structuredClone(waitOptions?.signal ? await withAbort(doneDeferred.promise, waitOptions.signal) : await doneDeferred.promise);
    },
    async respondInteraction(interactionInput: { interactionId: string; input?: JsonValue; cancel?: boolean; metadata?: JsonObject; turnContexts?: readonly ContextCandidate[] }): Promise<void> {
      throw new RuntimeError("input_request_conflict", { runId, interactionId: interactionInput.interactionId, reason: "not_found" });
    },
    async cancel(reason?: string): Promise<RunBoundary> {
      if (terminalEmitted && terminalBoundary) return structuredClone(terminalBoundary);
      callerCancelled = true;
      cancelReason = reason ?? "Agent run stopped.";
      if (!controller.signal.aborted) controller.abort(abortError(cancelReason));
      return structuredClone(await doneDeferred.promise);
    },
  };
}

export async function executeDurableRun(host: DurableRunExecutorHost, run: RunRecord): Promise<void> {
  let claim: RunClaim | undefined;
  let currentAssembly: ExtensionAssembly | undefined;
  let executionRevision = run.revision;
  let toolQueue = Promise.resolve();
  const bumpRevision = (revision: number): void => {
    if (revision > executionRevision) executionRevision = revision;
  };
  const queueToolWork = <T>(work: () => Promise<T>): Promise<T> => {
    const task = toolQueue.then(work);
    toolQueue = task.then(() => undefined, () => undefined);
    return task;
  };
  const settleOuterError = async (error: unknown): Promise<void> => {
    if (!claim && error instanceof RuntimeError && OWNERSHIP_OR_STATE_CONFLICT.has(error.code)) return;
    if (!claim) {
      if (!host.isClosed()) {
        const message = error instanceof PhaseBindingError
          ? `${error.code}: ${error.message}`
          : error instanceof RuntimeError && error.code === "configuration_unavailable"
            ? error.details.reason
            : errorMessage(error);
        await host.failQueued(run, message);
      }
      return;
    }
    host.cancelLiveInteractions(run.id, errorMessage(error));
    await toolQueue;
    if (host.cancellationRequested.has(run.id)) {
      const reason = host.cancellationReasons.get(run.id) ?? "Agent run stopped.";
      await host.owned.cancelRun({ runId: run.id, expectedRevision: executionRevision, reason }).catch(() => undefined);
      await host.handleRunEnd(run.id, run.agentId, failureOutcome(reason, "cancelled"));
      return;
    }
    const failure: RunFailure = {
      code: "execution_failed",
      message: errorMessage(error),
      ...(error instanceof PhaseBindingError ? { details: { code: error.code } } : {}),
    };
    const committed = await host.owned.commitOutcome({
      runId: run.id,
      execution: claim.execution,
      expectedRevision: executionRevision,
      failure,
    }).catch(async (commitError) => {
      await host.owned.cancelRun({
        runId: run.id,
        reason: commitError instanceof Error ? commitError.message : "Run failure could not be committed.",
      }).catch(() => undefined);
      return undefined;
    });
    await host.handleRunEnd(run.id, run.agentId, { ...failureOutcome(failure.message, "failed"), error: committed?.failure ?? failure });
  };

  try {
    const controlPhase = controlRunPhase(run);
    const controlPayload = controlRunPayload(run);
    const needsContextConfig = (!controlPhase || hasUserInput(run.input)) && !run.checkpoint && !run.initialMessageId;

    let agent!: AgentRecord;
    let config!: ConfigurationSnapshot;
    let resolvedModelStream: ResolvedModelStream | undefined;
    let assembly!: ExtensionAssembly;
    let executionId!: ExecutionId;

    for (let attempt = 0; attempt < MAX_CLAIM_RETRIES; attempt += 1) {
      agent = await host.requireAgent(run.agentId);
      const preparationController = new AbortController();
      const unregisterPreparation = host.registerPreparationController(run.id, preparationController);
      if (host.isClosed() || host.cancellationRequested.has(run.id)) preparationController.abort();

      let prepared: TurnPreparationResult;
      try {
        prepared = await host.prepareTurnFor({
          agent,
          runId: run.id,
          scope: run.scope,
          ...(run.pinnedConfigToken === undefined ? {} : { pinnedConfigToken: run.pinnedConfigToken }),
          ...(run.turnContexts === undefined ? {} : { inputTurnContexts: run.turnContexts }),
          needsContextConfig,
          resolveModelStream: true,
          allowDeferred: true,
          signal: preparationController.signal,
        });
      } catch (error) {
        if (host.isClosed() || host.cancellationRequested.has(run.id)) {
          if (host.cancellationRequested.has(run.id) && !host.isClosed()) await cancelQueuedBeforeClaim(host, run);
          return;
        }
        throw error;
      } finally {
        unregisterPreparation();
      }

      if (host.isClosed() || host.cancellationRequested.has(run.id)) {
        if (host.cancellationRequested.has(run.id) && !host.isClosed()) await cancelQueuedBeforeClaim(host, run);
        return;
      }
      if (prepared.kind === "stale") continue;
      if (prepared.kind === "deferred") {
        setTimeout(() => void host.pump(), Math.min(MAX_TIMEOUT_MS, Math.max(0, prepared.retryAfterMs ?? DEFAULT_POLL_MS)));
        return;
      }
      if (prepared.kind === "unavailable") {
        await host.failQueued(run, prepared.reason);
        return;
      }

      config = prepared.turn.snapshot;
      resolvedModelStream = prepared.resolvedModelStream;

      if (!controlPhase && config.resources.phases.entries.some((snap) => snap.definition.name === COMPACT_PHASE_ID) && !host.autoCompactionRuns.has(run.id)) {
        const contextWindow = resolvedModelStream?.contextWindow ?? await resolveContextWindowForModel(config.model);
        const status = await host.owned.contextStatus(run.agentId, contextWindow);
        if (status.thresholdTokens > 0 && status.tokens + estimateRunInputTokens(run.input) >= status.thresholdTokens) {
          host.autoCompactionRuns.add(run.id);
          await host.owned.createRun({
            agentId: run.agentId,
            input: "",
            scope: run.scope,
            ...(run.cwd === undefined ? {} : { cwd: run.cwd }),
            metadata: { rowan: { kind: "phase", phase: "compact", payload: { trigger: "auto", sourceRunId: String(run.id) } } },
            idempotencyKey: `auto-compact:${run.id}`,
          });
          return;
        }
      }

      const archiveDir = host.archiveDirFor(run.agentId);
      assembly = await assembleRegisteredExtensions(config, host.resources.extensionRunner, {
        ...(run.cwd === undefined ? {} : { cwd: run.cwd }),
        ...(archiveDir === undefined ? {} : { toolArchiveDir: archiveDir }),
        scope: run.scope,
        agentId: run.agentId,
        phaseBindings: host.resources.phaseBindings,
        resolveTool: (ref, origin) => host.resources.resolveToolBinding(ref, origin),
      });
      currentAssembly = assembly;
      executionId = createId("exec") as ExecutionId;

      try {
        claim = await host.owned.claimRun({
          runId: run.id,
          expectedRevision: run.revision,
          executionId,
          turn: prepared.turn,
        });
        break;
      } catch (error) {
        await assembly.dispose().catch(() => undefined);
        currentAssembly = undefined;
        if (error instanceof RuntimeError && error.code === "run_state_conflict" && attempt + 1 < MAX_CLAIM_RETRIES) {
          const latestRun = (await host.owned.listRuns({ agentId: run.agentId })).find(({ id }) => id === run.id);
          if (latestRun && latestRun.state === "queued" && latestRun.revision === run.revision) {
            continue;
          }
        }
        throw error;
      }
    }

    if (!claim) {
      await host.failQueued(run, "Turn preparation repeatedly raced with concurrent state changes.");
      return;
    }

    const disposeAssembly = () => assembly.dispose().catch(() => undefined);
    executionRevision = claim.run.revision;
    const activeClaim = claim;
    const turnToken = activeClaim.run.pinnedConfigToken!;
    const turnView = configurationView(config);
    const controller = new AbortController();
    host.executions.set(run.id, {
      controller,
      executionId,
      onRevision: bumpRevision,
      reservedToolCalls: new Set(),
      startedToolCalls: new Set(),
      providerToolCalls: new Map(),
    });
    if (host.cancellationRequested.has(run.id)) controller.abort();
    if (!host.startedRuns.has(run.id)) {
      host.startedRuns.add(run.id);
      await emitRunStartEvent(host.resources.extensionRunner, run.id, run.agentId, run.input, run.metadata);
    }

    const plan = await prepareTurn({
      snapshot: config,
      extensionRunner: host.resources.extensionRunner,
      userInput: run.input,
      ...(run.cwd === undefined ? {} : { cwd: run.cwd }),
      assembly,
      ...(resolvedModelStream === undefined ? {} : { resolvedModelStream }),
      ...(controlPhase === undefined ? {} : { controlPhase }),
      ...(activeClaim.run.phasePayload !== undefined || controlPayload !== undefined
        ? { initialPhasePayload: activeClaim.run.phasePayload ?? controlPayload }
        : {}),
      ...(activeClaim.run.entryPhases === undefined ? {} : { entryPhases: activeClaim.run.entryPhases }),
    });
    const { model, phaseRegistry } = plan;
    if (controlPhase && !phaseRegistry?.phases.has(controlPhase)) {
      await disposeAssembly();
      const failure: RunFailure = { code: "execution_failed", message: `Phase "${controlPhase}" not found in Configuration Snapshot.` };
      const committed = await host.owned.commitOutcome({ runId: run.id, execution: activeClaim.execution, expectedRevision: executionRevision, failure });
      host.transientEvents.clear(run.id, activeClaim.execution.executionId);
      await host.handleRunEnd(run.id, run.agentId, { ...failureOutcome(failure.message, "failed"), error: committed.failure ?? failure });
      return;
    }

    const turnDigest = configurationDigest(turnView);
    const isActiveExecution = () => host.executions.get(run.id)?.executionId === activeClaim.execution.executionId;
    const canPublish = () => !host.isClosed() && !controller.signal.aborted && isActiveExecution();
    let executionTools: ExecutionToolConfig = {
      tools: assembly.context.tools,
      beforeToolCall: assembly.beforeToolCall,
      afterToolCall: assembly.afterToolCall,
    };
    const buildExecutionContext = async (messages: readonly Message[], phaseId?: string): Promise<AgentContext> => {
      const prefix = await prefixContextFor(host, {
        messages,
        agentId: run.agentId,
        turnToken,
      });
      const built = buildExecutionModelContext({
        assembly,
        mode: plan.mode,
        ...(phaseRegistry === undefined ? {} : { phaseRegistry }),
        messages,
        ...(prefix === undefined ? {} : { prefix }),
        ...(controlPhase === undefined ? {} : { controlPhase }),
        ...(phaseId === undefined ? {} : { phaseId }),
      });
      executionTools = { tools: built.tools, beforeToolCall: assembly.beforeToolCall, afterToolCall: assembly.afterToolCall };
      return built.context;
    };
    let phaseVisit = (await host.owned.listEvents()).filter((event) => event.runId === run.id && event.kind === "phase_entered").length;

    const transientHandlers = createTransientEventHandlers(
      run.id,
      activeClaim.execution.executionId,
      (event) => host.transientEvents.publish(event),
      canPublish,
      {
        shouldEmitPhaseStatus: isActiveExecution,
        onToolReportRecord: (event) => void queueToolWork(async () => {
          if (!canPublish()) return;
          const recorded = await host.owned.recordToolCall({
            runId: run.id,
            execution: activeClaim.execution,
            update: event.update,
            external: true,
            ...(event.contentIndex === undefined ? {} : { contentIndex: event.contentIndex }),
          });
          executionRevision = recorded.runRevision;
        }),
      },
    );

    const runBatch = async (
      input: Readonly<{
        toolCalls: Parameters<ToolBatchRunner>[0]["toolCalls"];
        contentBlocks: Parameters<ToolBatchRunner>[0]["contentBlocks"];
        driver: Parameters<ToolBatchRunner>[0]["driver"];
        options: Parameters<ToolBatchRunner>[0]["options"];
        model?: ModelRef;
        usage?: Parameters<ToolBatchRunner>[0]["usage"];
        phase?: Parameters<ToolBatchRunner>[0]["phase"];
        providerInitiated?: boolean;
        interactionIds?: string[];
      }>,
    ) => {
      const execution = await host.tools.executeToolBatch({
        run,
        agentMetadata: agent.metadata,
        execution: activeClaim.execution,
        expectedRevision: executionRevision,
        toolConfig: executionTools,
        toolCalls: input.toolCalls,
        contentBlocks: input.contentBlocks,
        signal: controller.signal,
        driver: input.driver,
        options: input.options,
        ...(input.providerInitiated ? { providerInitiated: true, interactionIds: input.interactionIds } : {}),
        model: input.model ?? model,
        usage: input.usage,
        phase: input.phase,
        onRevision: (rev) => { executionRevision = rev; },
      });
      executionRevision = execution.revision;
      return execution.results;
    };

    const failToolCall = async (toolCallId: ToolCallId, name: string, error: string): Promise<void> => {
      const committed = await host.owned.commitToolResult({
        runId: run.id,
        execution: activeClaim.execution,
        expectedRevision: executionRevision,
        toolCallId,
        state: "failed",
        result: { ok: false, content: null, error },
        title: name,
        kind: "other",
      });
      executionRevision = committed.run.revision;
    };

    const runtimePort: AgentRuntimePort = {
      interact: (request) => host.liveInteract(run.id, request, controller.signal, activeClaim.execution, executionRevision, bumpRevision),
      delegate: (options) => host.delegate(run.agentId, options),
      tools: ({ toolCall, contentBlocks, driver, options, providerInitiated, model: callModel, usage: callUsage, phase: callPhase }: ToolRunnerInput) =>
        queueToolWork(async () => {
          if (!providerInitiated) {
            return (await runBatch({ toolCalls: [toolCall], contentBlocks, driver, options, model: callModel, usage: callUsage, phase: callPhase }))[0]!;
          }
          const interactionIds: string[] = [];
          try {
            while (true) {
              try {
                return (await runBatch({ toolCalls: [toolCall], contentBlocks, driver, options, model: callModel, usage: callUsage, phase: callPhase, providerInitiated: true, interactionIds }))[0]!;
              } catch (error) {
                if (error instanceof RunInteractionBoundary) {
                  try {
                    for (const interaction of error.interactions) {
                      interactionIds.push(interaction.id);
                      const answer = await host.liveInteract(run.id, interaction, controller.signal, activeClaim.execution, executionRevision, bumpRevision);
                      driver?.answer?.(interaction.id, answer);
                    }
                    driver?.clearCheckpoint();
                    continue;
                  } catch (waitError) {
                    const active = host.executions.get(run.id);
                    const toolCallId = active?.providerToolCalls.get(toolCall.id) ?? (error.interactions[0]?.toolCallId as ToolCallId);
                    const isCancel = waitError instanceof RunInteractionCancelledError;
                    const reason = isCancel ? waitError.message : "Tool execution aborted.";
                    if (toolCallId) {
                      await failToolCall(toolCallId, toolCall.name, reason);
                      if (options?.onUpdate) {
                        try {
                          options.onUpdate(createMergedToolCall(toolCallId, "failed", { rawInput: toolCallArgs(toolCall) }, toolCall.name, "other"));
                        } catch (err) {
                          console.warn("Error in tool call onUpdate callback:", err);
                        }
                      }
                    }
                    if (!controller.signal.aborted && isCancel) return { ok: false as const, content: null, error: reason };
                    throw waitError;
                  }
                }
                const active = host.executions.get(run.id);
                const toolCallId = active?.providerToolCalls.get(toolCall.id);
                if (toolCallId && (active?.reservedToolCalls.has(toolCallId) || active?.startedToolCalls.has(toolCallId))) {
                  await failToolCall(toolCallId, toolCall.name, error instanceof Error ? error.message : "Tool execution failed.").catch(() => undefined);
                }
                throw error;
              }
            }
          } finally {
            driver?.clearCheckpoint();
            for (const id of interactionIds) driver?.clearAnswer?.(id);
            host.executions.get(run.id)?.providerToolCalls.delete(toolCall.id);
          }
        }),
      toolsBatch: ({ toolCalls, contentBlocks, driver, options, model: batchModel, usage: batchUsage, phase: batchPhase }: Parameters<ToolBatchRunner>[0]) =>
        queueToolWork(() => runBatch({ toolCalls, contentBlocks, driver, options, model: batchModel, usage: batchUsage, phase: batchPhase })),
    };

    const commitOutcomeAndEnd = async (
      failure: RunFailure | undefined,
      outcome: Parameters<OwnedStore["commitOutcome"]>[0]["outcome"] | undefined,
      output: AssistantMessage | undefined,
      preserveTransient = false,
    ): Promise<void> => {
      const committed = await host.owned.commitOutcome({
        runId: run.id,
        execution: activeClaim.execution,
        expectedRevision: executionRevision,
        ...(failure === undefined ? {} : { failure }),
        ...(outcome === undefined ? {} : { outcome }),
        ...(output === undefined ? {} : { output }),
      });
      host.transientEvents.clear(run.id, activeClaim.execution.executionId, preserveTransient);
      await host.handleRunEnd(
        run.id,
        run.agentId,
        failure ? { ...failureOutcome(failure.message, "failed"), error: committed.failure ?? failure } : outcome,
      );
    };

    await runTurn(plan, {
      buildContext: async () => buildExecutionContext(await host.owned.contextMessages(run.agentId)),
      turnOptions: () => ({
        execution: {
          agentId: run.agentId,
          runId: run.id,
          executionId: activeClaim.execution.executionId,
          input: typeof run.input === "string" ? run.input : run.input.content,
          ...(agent.metadata === undefined ? {} : { agentMetadata: agent.metadata }),
          ...(run.metadata === undefined ? {} : { runMetadata: run.metadata }),
          scope: run.scope,
          ...(run.cwd === undefined ? {} : { cwd: run.cwd }),
        },
        maxAttempts: config.maxAttempts,
        checkpoint: activeClaim.run.checkpoint,
        interactionAnswers: activeClaim.run.interactionAnswers,
        signal: controller.signal,
        retryDelayMs: host.retryDelayMs,
        onContext: assembly.setContext,
        runtime: runtimePort,
        afterPhase: async (phaseId, output) => {
          const extAfter = assembly.afterPhase ? await assembly.afterPhase(phaseId, output) : {};
          const effectiveOutput = extAfter.output ?? output;
          if (!extAfter.abort && (phaseId === COMPACT_PHASE_ID || isCompactionOutcome(effectiveOutput.payload))
            && isActiveExecution() && !host.cancellationRequested.has(run.id) && !controller.signal.aborted) {
            const summary = compactSummary(effectiveOutput.payload);
            if (summary) {
              const covered = activeClaim.history.at(-1);
              const instructions = compactOutputInstructions(effectiveOutput.payload);
              const record: ContextCompactionRecord = {
                id: createId("compact"),
                agentId: run.agentId,
                summary,
                ...(covered ? { coveredThrough: { messageId: covered.id, sequence: covered.sequenceWithinRun } } : {}),
                ...(instructions ? { instructions } : {}),
                configuration: { token: turnToken, digest: turnDigest },
                createdAt: new Date().toISOString(),
              };
              await host.owned.commitContextCompaction(record);
            }
          }
          return extAfter;
        },
        onPhaseEntered: async (phaseId) => {
          if (!isActiveExecution()) return;
          const entered = await host.owned.commitPhaseEntered({
            runId: run.id,
            execution: activeClaim.execution,
            expectedRevision: executionRevision,
            phaseId,
            visit: ++phaseVisit,
          });
          executionRevision = entered.revision;
        },
        onParallelPhaseOutput: (message, invocation) => queueToolWork(async () => {
          if (!canPublish()) return;
          const committed = await host.owned.commitPhaseOutput({
            runId: run.id,
            execution: activeClaim.execution,
            expectedRevision: executionRevision,
            message: {
              ...(message as AssistantMessage),
              metadata: {
                ...message.metadata,
                [PARALLEL_PHASE_METADATA_KEY]: {
                  groupId: invocation.groupId,
                  instanceId: invocation.instanceId,
                  index: invocation.index,
                  count: invocation.count,
                },
              },
            },
          });
          executionRevision = committed.revision;
        }),
        ...transientHandlers,
      }),
      recoverFromFailure: async (result, context, rerun) => {
        if (controlPhase || !config.resources.phases.entries.some((snap) => snap.definition.name === COMPACT_PHASE_ID) || !isContextOverflowError(result.error)) {
          return { result, context };
        }
        const compactContext = await buildExecutionContext(await host.owned.contextMessages(run.agentId), COMPACT_PHASE_ID);
        const compactResult = await rerun(compactContext);
        if (compactResult.type !== "completed" || !compactSummary(compactResult.outcome.payload)) {
          return { result, context };
        }
        const nextContext = await buildExecutionContext(await host.owned.contextMessages(run.agentId));
        return { result: await rerun(nextContext), context: nextContext };
      },
      beforeSettle: async (result) => {
        if (result.type !== "input_required") {
          host.cancelLiveInteractions(run.id, result.type === "failed" ? errorMessage(result.error, "Model execution failed.") : "Run ended.");
        }
        await toolQueue;
        await disposeAssembly();
      },
      isCancelled: () => host.cancellationRequested.has(run.id) || controller.signal.aborted,
      settleCancelled: async (result, context) => {
        const output = latestAssistant(result.messages, context.messages.length, true);
        const reason = host.cancellationReasons.get(run.id) ?? "Agent run stopped.";
        await host.owned.cancelRun({
          runId: run.id,
          expectedRevision: executionRevision,
          reason,
          ...(output && hasVisibleAssistantText(output) ? { output } : {}),
        });
        host.transientEvents.clear(run.id, activeClaim.execution.executionId);
        await host.handleRunEnd(run.id, run.agentId, failureOutcome(reason, "cancelled"));
      },
      settleInputRequired: async (result, context) => {
        const cp = result.checkpoint.state.interactions?.checkpoint;
        const cpObj = cp && typeof cp === "object" && !Array.isArray(cp) ? cp as Record<string, JsonValue> : undefined;
        let pendingToolCallIds = Array.isArray(cpObj?.toolCallIds) ? cpObj.toolCallIds as ToolCallId[] : [];
        if (pendingToolCallIds.length === 0 && result.interactions.length > 0 && result.interactions.every(({ toolCallId }) => toolCallId !== undefined)) {
          pendingToolCallIds = result.interactions.map(({ toolCallId }) => toolCallId as ToolCallId);
        }
        const isToolCallInteraction = result.interactions?.some((i) => i.toolCallId !== undefined);
        const output = isToolCallInteraction ? undefined : latestAssistant(result.messages, context.messages.length);
        const prompt = isToolCallInteraction
          ? undefined
          : (output ?? (result.interactions[0]?.prompt ? promptMessage(run, result.interactions[0].prompt, result.messages.length) : undefined));
        await host.owned.commitInputRequired({
          runId: run.id,
          execution: activeClaim.execution,
          expectedRevision: executionRevision,
          phase: result.interactions[0]?.phase ?? "default",
          ...(prompt ? { prompt } : {}),
          checkpoint: result.checkpoint,
          interactions: result.interactions,
          interactionAnswers: activeClaim.run.interactionAnswers,
          ...(pendingToolCallIds.length === 0 ? {} : { pendingToolCallIds }),
        });
        host.transientEvents.clear(run.id, activeClaim.execution.executionId);
      },
      settleCompleted: (result, context) =>
        commitOutcomeAndEnd(undefined, result.outcome, latestAssistant(result.messages, context.messages.length), true),
      settleFailed: (result, context) =>
        commitOutcomeAndEnd(
          {
            code: "execution_failed",
            message: errorMessage(result.error, "Execution failed."),
            ...(result.error instanceof PhaseBindingError ? { details: { code: result.error.code } } : {}),
          },
          undefined,
          latestAssistant(result.messages, context.messages.length),
        ),
      settleError: settleOuterError,
    });
  } catch (error) {
    await currentAssembly?.dispose().catch(() => undefined);
    await settleOuterError(error);
  }
}
