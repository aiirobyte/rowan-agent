import type {
  AfterToolCall,
  BeforeToolCall,
  EntryPhaseSpec,
  ExecutionCheckpoint,
  ExecutionCheckpointMetrics,
  ExecutionCheckpointState,
} from "./contracts";
import type { Message, Outcome } from "../runtime-events";
import type { AgentContext } from "../loop/types";
import type { ModelRef, StreamFn } from "@mori-ai/models";
import type { AgentGenerationOptions } from "./configuration-snapshot";
import { snapshotMessages } from "../loop/state";
import { startPhaseLoop, startSingleLoop } from "../loop/runners";
import type {
  AfterPhaseHook,
  LoopConfig,
  AgentRuntimePort,
  BeforePhaseHook,
  BeforePromptHook,
  ExecutionState,
  MessageDeltaNotification,
  ModelRetryNotification,
  ThinkingDeltaNotification,
  ToolCallDeltaNotification,
} from "../loop/types";
import { hasRouteCatalog } from "../harness/phases/core-phases";
import { RunInteractionBoundary, type RunInteraction, type RunInteractionState } from "../harness/phases/interactions";
import type { PhaseExecutionIdentity, PhaseStatus } from "../harness/phases/types";
import type { PhaseRuntimeRegistry } from "../loop/types";
import type { ModelTranscript } from "../protocol/turn";
import type { JsonValue } from "../runtime-events";
import { assertJsonValue, canonicalJson, isJsonValue } from "./json";
import { createId } from "../utils";

export const EXECUTION_CHECKPOINT_CODEC = "rowan.agent.execution";
export const EXECUTION_CHECKPOINT_VERSION = 1 as const;

export type ExecutionInputRequest = Readonly<{
  phase: string;
  prompt: string;
  requestedAt: string;
}>;

export type ExecutionModelContext = Readonly<{
  systemPrompt: string;
  tools: AgentContext["tools"];
  skills: AgentContext["skills"];
  phases?: PhaseRuntimeRegistry;
  prefix?: AgentContext["prefix"];
}>;

export type OneShotExecutionInput = Readonly<{
  /** Execution mode: direct single loop (no Phase registry) vs phase machine. */
  mode?: "single" | "phase";
  /** Immutable messages supplied by the durable Run projection. */
  canonicalMessages: readonly Message[];
  /** Initial host payload, applied to the entry Phase only on the first attempt. */
  initialPhasePayload?: JsonValue;
  entryPhases?: readonly EntryPhaseSpec[];
  /** Execution-local capabilities and prompts; messages are supplied separately. */
  context: ExecutionModelContext;
  /** Durable identity exposed to Phase callbacks. */
  execution: PhaseExecutionIdentity;
  model: ModelRef;
  generation?: AgentGenerationOptions;
  stream: StreamFn;
  checkpoint?: ExecutionCheckpoint;
  interactionAnswers?: Readonly<Record<string, JsonValue>>;
  maxAttempts?: number;
  signal?: AbortSignal;
  beforeToolCall?: BeforeToolCall;
  afterToolCall?: AfterToolCall;
  beforePhase?: BeforePhaseHook;
  afterPhase?: AfterPhaseHook;
  beforePrompt?: BeforePromptHook;
  onMessage?: (message: Message) => Promise<void>;
  onParallelPhaseOutput?: LoopConfig["onParallelPhaseOutput"];
  onToolReport?: LoopConfig["onToolReport"];
  onMessageDelta?: (event: MessageDeltaNotification) => void;
  onThinkingDelta?: (event: ThinkingDeltaNotification) => void;
  onToolCallDelta?: (event: ToolCallDeltaNotification) => void;
  onModelRetry?: (event: ModelRetryNotification) => void;
  retryDelayMs?: number;
  onOutcome?: (outcome: Outcome) => Promise<void>;
  onModelTranscript?: (transcript: ModelTranscript, meta: { phase: string; model: ModelRef }) => Promise<void>;
  onPhaseEntered?: (phaseId: string) => void | Promise<void>;
  onPhaseStatus?: (phaseId: string, status: PhaseStatus) => void | Promise<void>;
  runtime?: AgentRuntimePort;
  onContext?: (context: AgentContext) => void;
}>;

export type OneShotExecutionResult =
  | Readonly<{
      type: "input_required";
      interactions: readonly RunInteraction[];
      checkpoint: ExecutionCheckpoint;
      messages: readonly Message[];
    }>
  | Readonly<{
      type: "completed";
      outcome: Outcome;
      messages: readonly Message[];
    }>
  | Readonly<{
      type: "failed";
      error: unknown;
      messages: readonly Message[];
      checkpoint?: ExecutionCheckpoint;
    }>;

export class ExecutionCheckpointError extends Error {
  readonly code = "checkpoint_incompatible" as const;

  constructor(message: string) {
    super(message);
    this.name = "ExecutionCheckpointError";
  }
}

class InputRequiredBoundary extends Error {
  constructor(
    readonly state: ExecutionState,
    readonly request: ExecutionInputRequest,
  ) {
    super("Execution requires input.");
    this.name = "InputRequiredBoundary";
  }
}

export function encodeExecutionCheckpoint(
  state: ExecutionState,
  mode: "single" | "phase" = "phase",
): ExecutionCheckpoint {
  if (state.status !== "suspended") {
    throw new ExecutionCheckpointError("Only a suspended execution can be checkpointed.");
  }
  const metrics = {
    iterations: state.metrics.iterations,
    phaseTransitions: state.metrics.phaseTransitions.map((transition) => ({ ...transition })),
    compactionCount: state.metrics.compactionCount,
    retryCount: state.metrics.retryCount,
    startedAt: state.metrics.startedAt,
    startedAtMs: state.metrics.startedAtMs,
    ...(state.metrics.endedAt !== undefined ? { endedAt: state.metrics.endedAt } : {}),
    ...(state.metrics.durationMs !== undefined ? { durationMs: state.metrics.durationMs } : {}),
  };
  const continuation = state.continuation
    ? {
        isContinuing: state.continuation.isContinuing,
        previousResults: state.continuation.previousResults.map((result) => ({
          name: result.name,
          ...(result.output !== undefined ? { output: result.output } : {}),
        })),
        ...(state.continuation.previousPayload !== undefined ? { previousPayload: state.continuation.previousPayload } : {}),
        ...(state.continuation.pendingInstruction !== undefined ? { pendingInstruction: state.continuation.pendingInstruction } : {}),
        ...(state.continuation.previousPhaseMessageId !== undefined ? { previousPhaseMessageId: state.continuation.previousPhaseMessageId } : {}),
      }
    : undefined;
  const checkpointState = {
    ...(state.currentPhase ? { currentPhase: state.currentPhase } : {}),
    attempt: state.attempt,
    metrics,
    ...(continuation ? { continuation } : {}),
    ...(state.runInteractions === undefined ? {} : { interactions: state.runInteractions }),
    ...(state.initialPhasePayload === undefined ? {} : { initialPhasePayload: state.initialPhasePayload }),
    ...(state.entryPhases === undefined ? {} : { entryPhases: state.entryPhases }),
  } as unknown as ExecutionCheckpointState;
  assertJsonValue(checkpointState, "execution checkpoint");
  return {
    codec: EXECUTION_CHECKPOINT_CODEC,
    version: EXECUTION_CHECKPOINT_VERSION,
    mode,
    state: JSON.parse(canonicalJson(checkpointState)) as ExecutionCheckpointState,
  };
}

export function decodeExecutionCheckpoint(checkpoint: ExecutionCheckpoint): ExecutionState {
  if (
    checkpoint.codec !== EXECUTION_CHECKPOINT_CODEC
    || checkpoint.version !== EXECUTION_CHECKPOINT_VERSION
    || (checkpoint.mode !== "single" && checkpoint.mode !== "phase")
  ) {
    throw new ExecutionCheckpointError(
      `Unsupported execution checkpoint ${String((checkpoint as { codec?: unknown }).codec)}@${String((checkpoint as { version?: unknown }).version)}.`,
    );
  }
  if (!isCheckpointState(checkpoint.state)) {
    throw new ExecutionCheckpointError("Execution checkpoint state is invalid.");
  }
  const restoredInteractions = checkpoint.state.interactions;
  return {
    currentPhase: checkpoint.state.currentPhase ?? "",
    attempt: checkpoint.state.attempt,
    metrics: {
      ...checkpoint.state.metrics,
      phaseTransitions: checkpoint.state.metrics.phaseTransitions.map((transition) => ({ ...transition })),
    },
    status: "suspended",
    ...(checkpoint.state.initialPhasePayload === undefined ? {} : { initialPhasePayload: checkpoint.state.initialPhasePayload }),
    ...(checkpoint.state.entryPhases === undefined ? {} : { entryPhases: checkpoint.state.entryPhases }),
    ...(checkpoint.state.continuation ? {
      continuation: {
        ...checkpoint.state.continuation,
        previousResults: checkpoint.state.continuation.previousResults.map((result) => ({ ...result })),
      },
    } : {}),
    ...(restoredInteractions ? {
      runInteractions: {
        requests: restoredInteractions.requests.map((request) => ({ ...request })),
        answers: { ...restoredInteractions.answers },
        ...(restoredInteractions.checkpoint === undefined
          ? {}
          : { checkpoint: restoredInteractions.checkpoint }),
      },
    } : {}),
  };
}

export function resolveExecutionMode(input: Readonly<{
  phases?: PhaseRuntimeRegistry;
  controlPhase?: string;
  phaseId?: string;
  entryPhases?: readonly EntryPhaseSpec[];
}>): "single" | "phase" {
  if (input.controlPhase !== undefined || input.phaseId !== undefined) return "phase";
  if (input.entryPhases && input.entryPhases.length > 0) return "phase";
  if (input.phases) {
    const entryPhaseId = input.phases.entryPhaseId;
    if (entryPhaseId && input.phases.phases.has(entryPhaseId)) return "phase";
    if (hasRouteCatalog(input.phases.phases.values())) return "phase";
  }
  return "single";
}

export async function executeOnce(input: OneShotExecutionInput): Promise<OneShotExecutionResult> {
  let restored: ExecutionState | undefined;
  const messages = snapshotMessages([...input.canonicalMessages]);
  try {
    restored = input.checkpoint ? decodeExecutionCheckpoint(input.checkpoint) : undefined;
  } catch (error) {
    return { type: "failed", error, messages };
  }

  const context: AgentContext = {
    systemPrompt: input.context.systemPrompt,
    messages,
    tools: [...input.context.tools],
    skills: [...input.context.skills],
    ...(input.context.phases ? { phases: input.context.phases } : {}),
    ...(input.context.prefix ? { prefix: input.context.prefix } : {}),
  };
  input.onContext?.(context);
  const state: ExecutionState = restored ?? {
    currentPhase: "",
    attempt: 0,
    status: "running",
    metrics: createMetrics(),
    ...(input.initialPhasePayload === undefined ? {} : { initialPhasePayload: input.initialPhasePayload }),
    ...(input.entryPhases === undefined ? {} : { entryPhases: input.entryPhases }),
  };
  if (input.interactionAnswers) {
    const existing = state.runInteractions;
    state.runInteractions = {
      requests: existing?.requests ?? [],
      answers: {
        ...(existing?.answers ?? {}),
        ...input.interactionAnswers,
      },
      ...(existing?.checkpoint === undefined
        ? {}
        : { checkpoint: existing.checkpoint }),
    };
  }
  const mode = input.mode ?? resolveExecutionMode({
    ...(input.context.phases ? { phases: input.context.phases } : {}),
    ...(input.entryPhases ? { entryPhases: input.entryPhases } : {}),
  });
  const config = {
    context,
    execution: input.execution,
    model: input.model,
    ...(input.generation === undefined ? {} : { generation: input.generation }),
    stream: input.stream,
    maxAttempts: input.maxAttempts,
    signal: input.signal,
    beforeToolCall: input.beforeToolCall,
    afterToolCall: input.afterToolCall,
    beforePhase: input.beforePhase,
    afterPhase: input.afterPhase,
    beforePrompt: input.beforePrompt,
    onMessage: input.onMessage,
    onParallelPhaseOutput: input.onParallelPhaseOutput,
    onMessageDelta: input.onMessageDelta,
    onThinkingDelta: input.onThinkingDelta,
    onToolCallDelta: input.onToolCallDelta,
    onModelRetry: input.onModelRetry,
    retryDelayMs: input.retryDelayMs,
    onOutcome: input.onOutcome,
    onModelTranscript: input.onModelTranscript,
    onPhaseEntered: input.onPhaseEntered,
    onPhaseStatus: input.onPhaseStatus,
    onToolReport: input.onToolReport,
    runtime: input.runtime,
    waitForInput: async (nextState: ExecutionState | undefined, request: { phase: string; prompt: string; requestedAt: string } | undefined) => {
      if (!nextState || !request) throw new Error("Input boundary did not include execution state.");
      throw new InputRequiredBoundary(nextState, request);
    },
  };

  try {
    const result = mode === "single"
      ? await startSingleLoop(config, state)
      : await startPhaseLoop(config, state);
    return {
      type: "completed",
      outcome: result.outcome,
      messages: snapshotMessages(context.messages),
    };
  } catch (error) {
    if (error instanceof InputRequiredBoundary) {
      const interaction: RunInteraction = {
        id: createId("input"),
        kind: "user_input",
        phase: error.request.phase,
        prompt: error.request.prompt,
        turnBoundary: true,
        status: "pending",
        createdAt: error.request.requestedAt,
      };
      return {
        type: "input_required",
        interactions: [interaction],
        checkpoint: encodeExecutionCheckpoint(error.state, mode),
        messages: snapshotMessages(context.messages),
      };
    }
    if (error instanceof RunInteractionBoundary) {
      return {
        type: "input_required",
        interactions: error.interactions,
        checkpoint: encodeExecutionCheckpoint(error.state, mode),
        messages: snapshotMessages(context.messages),
      };
    }
    return {
      type: "failed",
      error,
      messages: snapshotMessages(context.messages),
      ...(restored ? { checkpoint: input.checkpoint } : {}),
    };
  }
}

function createMetrics(): ExecutionState["metrics"] {
  return {
    iterations: 0,
    phaseTransitions: [],
    compactionCount: 0,
    retryCount: 0,
    startedAt: new Date().toISOString(),
    startedAtMs: Date.now(),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function isCheckpointState(value: unknown): value is ExecutionCheckpointState {
  if (!isRecord(value) || !Number.isInteger(value.attempt)) return false;
  if (value.currentPhase !== undefined && typeof value.currentPhase !== "string") return false;
  if (!isMetrics(value.metrics)) return false;
  if (value.initialPhasePayload !== undefined && !isJsonValue(value.initialPhasePayload)) return false;
  if (value.entryPhases !== undefined && !isEntryPhases(value.entryPhases)) return false;
  if (value.continuation !== undefined && !isContinuation(value.continuation)) return false;
  if (value.interactions !== undefined && !isRunInteractionState(value.interactions)) return false;
  return true;
}

function isEntryPhases(value: unknown): value is readonly EntryPhaseSpec[] {
  if (!Array.isArray(value) || value.length === 0) return false;
  return value.every((item) => isRecord(item)
    && typeof item.phase === "string"
    && item.phase.trim().length > 0
    && (item.payload === undefined || isJsonValue(item.payload)));
}

function isRunInteractionState(value: unknown): value is RunInteractionState {
  if (!isRecord(value) || !Array.isArray(value.requests) || !isRecord(value.answers)) return false;
  if (!Object.values(value.answers).every((answer) => isJsonValue(answer))) return false;
  if (value.checkpoint !== undefined && !isJsonValue(value.checkpoint)) return false;
  return value.requests.every((request) => isRecord(request)
    && typeof request.id === "string"
    && typeof request.phase === "string"
    && ["user_input", "permission", "elicitation", "confirmation"].includes(request.kind as string)
    && typeof request.prompt === "string"
    && typeof request.createdAt === "string"
    && ["pending", "answered", "replied", "cancelled"].includes(request.status as string)
    && (request.payload === undefined || isJsonValue(request.payload))
    && (request.result === undefined || isRecord(request.result))
    && (request.answer === undefined || isJsonValue(request.answer))
    && (request.reply === undefined || typeof request.reply === "string")
    && (request.answerMetadata === undefined || isRecord(request.answerMetadata)));
}

function isMetrics(value: unknown): value is ExecutionCheckpointMetrics {
  if (!isRecord(value)) return false;
  return Number.isInteger(value.iterations)
    && Array.isArray(value.phaseTransitions)
    && value.phaseTransitions.every((transition) => isRecord(transition)
      && typeof transition.from === "string"
      && typeof transition.to === "string"
      && typeof transition.ts === "string")
    && Number.isInteger(value.compactionCount)
    && Number.isInteger(value.retryCount)
    && typeof value.startedAt === "string"
    && Number.isFinite(value.startedAtMs)
    && (value.endedAt === undefined || typeof value.endedAt === "string")
    && (value.durationMs === undefined || Number.isFinite(value.durationMs));
}

function isContinuation(value: unknown): value is NonNullable<ExecutionState["continuation"]> {
  if (!isRecord(value) || typeof value.isContinuing !== "boolean" || !Array.isArray(value.previousResults)) return false;
  if (value.previousPayload !== undefined && !isJsonValue(value.previousPayload)) return false;
  return value.previousResults.every((result) => isRecord(result)
    && typeof result.name === "string"
    && (result.output === undefined || isJsonValue(result.output)))
    && (value.pendingInstruction === undefined || typeof value.pendingInstruction === "string")
    && (value.previousPhaseMessageId === undefined || typeof value.previousPhaseMessageId === "string");
}
