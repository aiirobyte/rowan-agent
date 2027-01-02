import type { ToolCallPhase, Tool, ToolInvocationContext } from "../runtime/contracts";
import type {
  LlmToolCall,
  RunInteractionRequest,
  StreamBlock,
  ToolCallOptions,
  ToolResult,
} from "@mori-ai/models";
import type {
  AgentId,
  AssistantContent,
  AssistantMessage,
  JsonObject,
  JsonValue,
  Message,
  Outcome,
  RunId,
  ToolCallId,
  ToolMessage,
  ToolMessageContent,
  ToolResultRecord,
} from "../runtime-events";
import type { Skill } from "../protocol/agent";
import type { AgentContext } from "./types";
import { createMessage } from "./messages";
import { createId, createTimestamp, combineSignals } from "../utils";
import type { ConfiguredPhase, ExecutionState, LoopConfig, InputRequestPrompt, MessageDeltaNotification, PhaseRuntimeRegistry } from "./types";
import { DEFAULT_MAX_ATTEMPTS, validateMaxAttempts } from "./types";

// Execution types (loop-level)
import type {
  InternalModelLoopOptions,
  PhaseMessageManager,
  PhaseToolExecutionManager,
  ModelInvokeOutput,
  PhaseExecution,
} from "./execution";
import { invokeModel, type ModelInvokerInput } from "./stream-collector";
import type { PhaseOutput, PhaseContext, PhaseRunHandler, PhaseStatus } from "../harness/phases/types";

// Phase system types
import type { PhaseDefinition } from "../harness/phases";
import { createRunInteractionDriver, type RunInteractionDriver } from "../harness/phases/interactions";
import { readPhaseContent } from "../harness/phases";
import { preparePhasePayload } from "../harness/phases";
import { mergeSkills, selectResources } from "../harness/resource-selection";

import { executeRuntimeToolCall, createRouteTool, extractRouteCall, PhaseRouteTool } from "../harness/tools";
import type { RouteToolArgs } from "../harness/tools";
import { buildModelRequest } from "../harness/context/prompt-builder";
import { LoopGuard } from "./errors";
import { createOutcome, type LoopOutcome } from "./outcomes";
import { snapshotMessages } from "./state";
import { buildPhaseDirectiveMessage } from "../harness/context/resource-formatter";
import {
  runInternalModelLoop,
  STOP_PHASE_ID,
  hasRouteCatalog,
  isAutoInvocablePhase,
} from "../harness/phases/core-phases";

const ENTRY_LOOP_PHASE_ID = "<entry-loop>";

// ============================================================================
// Phase State Utilities
// ============================================================================

/** Execute phase run and handle void/empty-message by auto-assembling PhaseOutput. */
function resolvePhaseOutput(result: PhaseOutput | void): PhaseOutput {
  return result ?? { message: "Phase completed.", route: "stop" };
}

/** Remove a phase's context message from the conversation by id. */
function removePhaseMessage(messages: Message[], msgId: string | undefined): void {
  if (!msgId) return;
  const idx = messages.findIndex(m => m.id === msgId);
  if (idx !== -1) messages.splice(idx, 1);
}

function findLatestUserInputMessage(messages: Message[]): Extract<Message, { role: "user" }> | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    const kind = message.metadata?.kind;
    if (message.role === "user"
      && kind !== "phase_prompt"
      && kind !== "phase_input"
      && kind !== "host_context") {
      return message;
    }
  }
  return undefined;
}

function moveMessageBefore(messages: Message[], messageId: string, targetId: string): void {
  const messageIndex = messages.findIndex((message) => message.id === messageId);
  const targetIndex = messages.findIndex((message) => message.id === targetId);
  if (messageIndex === -1 || targetIndex === -1 || messageIndex < targetIndex) return;
  const [message] = messages.splice(messageIndex, 1);
  if (message) messages.splice(targetIndex, 0, message);
}

/** Normalize payload: parse JSON strings to objects for consistent downstream handling. */
function normalizePayload(payload: unknown): unknown {
  if (typeof payload === 'string') {
    try {
      return JSON.parse(payload);
    } catch {
      // Keep as string if not valid JSON
    }
  }
  return payload;
}

/** Apply the first decision target's fields to the output. */
function applyFirstDecision(route: RouteToolArgs, output: PhaseOutput): void {
  const first = route.decision[0];
  if (!first) return;
  output.route = first.phase;
  if (first.reason) output.routeReason = first.reason;
  if (first.payload !== undefined) output.payload = normalizePayload(first.payload);
}

type ResolvedRouteDecision = RouteToolArgs & {
  /** Number of targets in the original decision before invalid targets were filtered. */
  requestedCount: number;
};

/** Normalize model route targets without ever turning malformed input into stop. */
function resolveRouteDecision(
  route: RouteToolArgs | undefined,
  registry: PhaseRuntimeRegistry,
  state: ExecutionState,
): ResolvedRouteDecision | undefined {
  if (!route || route.decision.length === 0) return undefined;

  const requestedCount = route.decision.length;
  const previousPhaseId = state.metrics.phaseTransitions.at(-1)?.from;
  const decision = route.decision.map((candidate) => ({
    ...candidate,
    phase: candidate.phase === "previous" ? previousPhaseId ?? "stop" : candidate.phase,
  }));
  const hasStop = decision.some(({ phase }) => phase === "stop");
  if (hasStop) {
    // stop is terminal and must be the only original target, even if another
    // target would later be filtered as invalid; the loop may run the
    // built-in Stop Phase before completing when the reply is empty.
    if (requestedCount !== 1) return undefined;
    return { ...route, decision, requestedCount };
  }

  const validDecision = decision.flatMap((candidate) => {
    if (candidate.phase === ENTRY_LOOP_PHASE_ID) return [];
    const target = registry.phases.get(candidate.phase);
    if (!target) return [];
    try {
      const payload = preparePhasePayload(target.input, normalizePayload(candidate.payload));
      return [{
        ...candidate,
        ...(payload === undefined ? {} : { payload }),
      }];
    } catch {
      return [];
    }
  });
  if (validDecision.length === 0) return undefined;
  return { ...route, decision: validDecision, requestedCount: validDecision.length };
}

function resolveModelRouteDecision(
  toolCalls: PhaseOutput["toolCalls"],
  registry: PhaseRuntimeRegistry,
  state: ExecutionState,
): ResolvedRouteDecision | undefined {
  return resolveRouteDecision(toolCalls ? extractRouteCall(toolCalls) : undefined, registry, state);
}

function resolveHookRouteDecision(
  output: PhaseOutput,
  registry: PhaseRuntimeRegistry,
  state: ExecutionState,
): ResolvedRouteDecision | undefined {
  if (output.route === undefined || output.route === "continue") return undefined;
  return resolveRouteDecision({
    decision: [{
      phase: output.route,
      ...(output.routeReason ? { reason: output.routeReason } : {}),
      ...(output.payload === undefined ? {} : { payload: output.payload }),
    }],
  }, registry, state);
}

function resolvePhaseTarget(target: string, state: ExecutionState): string {
  return target === "previous"
    ? state.metrics.phaseTransitions.at(-1)?.from ?? "stop"
    : target;
}

/** Inject phase content as a user context message.
 *
 * The message is added directly to the transcript so it is model-visible but
 * does not pretend to be the result of a provider tool call. The optional
 * mirror receives the same message object for phase-local request snapshots.
 */
function injectPhaseContent(
  phase: ConfiguredPhase,
  output: { instruction?: string; payload?: unknown; results: Array<{ name: string; output?: unknown }> },
  messages: Message[],
  mirror?: Message[],
): string | undefined {
  try {
    const phaseContent = phase.filePath
      ? readPhaseContent(phase)
      : (phase.content ?? phase.description ?? "");
    const content = buildPhaseDirectiveMessage(
      { name: phase.name, content: phaseContent },
      output,
    );
    const message = createMessage("user", content, {
      kind: "phase_prompt",
      phase: phase.name,
    });
    messages.push(message);
    if (mirror && mirror !== messages) mirror.push(message);
    return message.id;
  } catch {
    return undefined;
  }
}

/**
 * Build instance IDs for parallel targets.
 * Unique phases get plain id; duplicates get #1, #2, ...
 * e.g. ["research", "analyze", "research"] → ["research#1", "analyze", "research#2"]
 */
function buildInstanceIds(phases: string[]): string[] {
  const counts = new Map<string, number>();
  for (const p of phases) {
    counts.set(p, (counts.get(p) ?? 0) + 1);
  }
  const hasDupes = [...counts.values()].some(c => c > 1);
  if (!hasDupes) return phases;

  const idx = new Map<string, number>();
  return phases.map(p => {
    const n = (idx.get(p) ?? 0) + 1;
    idx.set(p, n);
    return `${p}#${n}`;
  });
}

// ============================================================================
// Result Creation
// ============================================================================

type LoopResult = {
  messages: Message[];
  outcome: Outcome;
  metrics: import("./types").LoopMetrics;
};

function createRunResult(
  config: LoopConfig,
  state: ExecutionState,
  outcome: Outcome,
): LoopResult {
  return {
    messages: snapshotMessages(config.context.messages),
    outcome,
    metrics: state.metrics,
  };
}

// ============================================================================
// Run Completion
// ============================================================================

async function completeRun(
  config: LoopConfig,
  state: ExecutionState,
  outcome: LoopOutcome,
): Promise<LoopResult> {
  if (outcome.display) {
    const messages = createMessageManager(config.context, config.execution, config.onMessage, config.onMessageDelta);
    const messageId = messages.start("assistant", outcome.message, { outcomeId: outcome.id });
    await messages.end(messageId);
  }

  // Finalize metrics
  state.metrics.endedAt = createTimestamp();
  state.metrics.durationMs = Date.now() - state.metrics.startedAtMs;

  await config.onOutcome?.(outcome);

  return createRunResult(config, state, outcome);
}

function isControlPhaseRun(metadata?: Readonly<Record<string, unknown>>): boolean {
  const rowan = metadata?.rowan;
  return typeof rowan === "object"
    && rowan !== null
    && (rowan as { kind?: unknown }).kind === "phase";
}

function createTerminalOutcome(
  config: LoopConfig,
  phase: ConfiguredPhase,
  output: PhaseOutput,
  transcript: readonly Message[],
): LoopOutcome {
  const outcome = phaseHandler(phase)
    ? createOutcome.phase(output, transcript)
    : createOutcome.default(output, transcript);
  const hiddenEntryOutcome = isEntryLoopPhase(phase) && outcome.message === `${phase.name} phase completed.`
    ? { ...outcome, message: "Run completed." }
    : outcome;
  return isControlPhaseRun(config.execution.runMetadata)
    ? { ...hiddenEntryOutcome, display: false }
    : hiddenEntryOutcome;
}

function shouldRunStopPhase(phase: ConfiguredPhase, output: PhaseOutput): boolean {
  if (phaseHandler(phase)) return false;
  return typeof output.message !== "string" || output.message.trim().length === 0;
}

/** Programmatic handler bound to a Phase, or undefined for a model-driven Phase. */
function phaseHandler(phase: PhaseDefinition): PhaseRunHandler | undefined {
  const executor = (phase as Partial<ConfiguredPhase>).executor;
  return executor?.kind === "handler" ? executor.run : undefined;
}

// ============================================================================
// Tools Factory
// ============================================================================

function buildToolsWithRouting(
  selectedTools: readonly Tool[],
  availablePhases: Pick<PhaseDefinition, 'name' | 'description' | 'tools' | 'bundledSkills' | 'input' | 'isolated' | 'disableAutoInvocation' | 'promptGuidelines'>[],
) {
  // The Runtime Resource Registry keeps Rowan's reserved route Tool in the
  // implicit core source. Routing, however, is phase-registry-specific: build
  // a fresh schema for the visible phases and avoid exposing the empty core
  // placeholder or registering two Tools with the same name.
  const tools = selectedTools.filter((tool) => tool.name !== PhaseRouteTool);
  const autoInvocablePhases = availablePhases.filter(isAutoInvocablePhase);
  if (hasRouteCatalog(availablePhases)) {
    tools.push(createRouteTool(autoInvocablePhases, {
      hasStopPhase: availablePhases.some(({ name }) => name === STOP_PHASE_ID),
    }));
  }
  return tools;
}

function createMessageManager(
  context: AgentContext,
  identity?: { agentId: string; runId: string },
  onMessage?: (message: Message) => Promise<void>,
  onMessageDelta?: (event: MessageDeltaNotification) => void,
): PhaseMessageManager {
  const activeMessages = new Map<string, { message: AssistantMessage | ToolMessage; emitted: boolean }>();
  const agentId = (identity?.agentId ?? "") as AgentId;
  const runId = (identity?.runId ?? "") as RunId;
  let nextSequence = context.messages.reduce(
    (max, message) => Math.max(max, message.sequenceWithinRun + 1),
    context.messages.length,
  );
  const emitStart = (active: { message: AssistantMessage | ToolMessage; emitted: boolean }) => {
    if (active.emitted) return;
    active.emitted = true;
  };
  return {
    visible: () => [...context.messages],
    reserve(role, metadata) {
      const msgIdentity = { agentId, runId, sequenceWithinRun: nextSequence };
      const msg = role === "assistant"
        ? createMessage("assistant", "", metadata, msgIdentity)
        : createMessage("tool", [{ type: "tool_result", toolCallId: "" as ToolCallId, result: { ok: true, content: null } }], metadata, msgIdentity);
      activeMessages.set(msg.id, { message: msg, emitted: false });
      return msg.id;
    },
    start(role, content, metadata) {
      const messageId = this.reserve(role, metadata);
      const active = activeMessages.get(messageId)!;
      (active.message as { content: AssistantContent | ToolMessageContent }).content = content;
      emitStart(active);
      return messageId;
    },
    async update(messageId, delta) {
      const active = activeMessages.get(messageId);
      if (!active || active.message.role !== "assistant") return;
      emitStart(active);
      const offset = typeof active.message.content === "string"
        ? active.message.content.length
        : active.message.content.reduce(
          (length, part) => length + (part.type === "text" ? part.text.length : 0),
          0,
        );
      active.message = {
        ...active.message,
        content: typeof active.message.content === "string"
          ? active.message.content + delta
          : [...active.message.content, { type: "text" as const, text: delta }],
      };
      onMessageDelta?.({ messageId, offset, text: delta });
    },
    replaceContent(messageId, content) {
      const active = activeMessages.get(messageId);
      if (!active || active.message.role !== "assistant") return;
      active.message = { ...active.message, content };
    },
    async end(messageId, meta?: { model?: import("@mori-ai/models").ModelRef; usage?: import("@mori-ai/models").LlmTokenUsage }) {
      const active = activeMessages.get(messageId);
      if (!active) return;
      let finalized = active.message;
      if (finalized.role === "assistant" && (meta?.model || meta?.usage)) {
        finalized = {
          ...finalized,
          ...(meta?.model ? { model: meta.model } : {}),
          ...(meta?.usage ? { usage: meta.usage } : {}),
        };
      }
      if (!active.emitted && (finalized.content === "" || finalized.content.length === 0)) {
        activeMessages.delete(messageId);
        return;
      }
      emitStart(active);
      activeMessages.delete(messageId);
      finalized = {
        ...finalized,
        sequenceWithinRun: Math.max(
          nextSequence,
          context.messages.reduce((max, message) => Math.max(max, message.sequenceWithinRun + 1), 0),
        ),
      };
      nextSequence = finalized.sequenceWithinRun + 1;
      context.messages.push(finalized);
      await onMessage?.(finalized);
    },
    discard(messageId) {
      activeMessages.delete(messageId);
    },
  };
}

function createToolExecutionManager(): PhaseToolExecutionManager {
  return {
    async start() {},
    async end() {},
  };
}

function createToolResultContent(result: ToolResultRecord): ToolMessageContent {
  return [
    {
      type: "tool_result",
      toolCallId: result.toolCallId,
      providerToolCallId: result.toolCallId,
      result: result.ok
        ? { ok: true, content: JSON.stringify(result) }
        : { ok: false, content: JSON.stringify(result), error: result.error ?? "Tool execution failed." },
    },
  ];
}

function createRouteToolResultContent(
  toolCall: LlmToolCall,
  error?: string,
  executionContext?: {
    completedPhases?: readonly string[];
    phaseTransitions?: readonly { from: string; to: string }[];
  },
): ToolMessageContent {
  const result: Record<string, unknown> = error
    ? { ok: false, error }
    : { ok: true };
  if (!error && executionContext) {
    const { completedPhases, phaseTransitions } = executionContext;
    if (completedPhases && completedPhases.length > 0) {
      result.completed_phases = completedPhases;
    }
    if (phaseTransitions && phaseTransitions.length > 0) {
      result.route_history = phaseTransitions.map(({ from, to }) => `${from} → ${to}`);
    }
  }
  return [
    {
      type: "tool_result",
      toolCallId: toolCall.id as ToolCallId,
      providerToolCallId: toolCall.id,
      result: error
        ? { ok: false, content: JSON.stringify(result), error }
        : { ok: true, content: JSON.stringify(result) },
    },
  ];
}

async function drainSteeredMessages(ctx: PhaseRuntime): Promise<number> {
  if (!ctx.config.runtime?.drainSteering) return 0;
  const steered = await ctx.config.runtime.drainSteering();
  if (steered.length === 0) return 0;
  for (const message of steered) ctx.config.context.messages.push(message);
  return steered.length;
}

async function executePhaseWithModel(ctx: PhaseRuntime): Promise<PhaseOutput> {
  const routing = ctx.routing ?? true;
  let output: PhaseOutput = {
    message: "",
    phase: ctx.phase.name,
    toolCalls: [],
  };

  while (true) {
    let executableToolCalls: readonly LlmToolCall[];
    let roundContentBlocks: readonly StreamBlock[] | undefined;
    let collected: ModelInvokeOutput | undefined;
    const checkpoint = ctx.execution.interaction.checkpoint();
    if (checkpoint && typeof checkpoint === "object" && (checkpoint as any).kind === "tool_call_suspension") {
      const toolSuspension = checkpoint as {
        kind: "tool_call_suspension";
        toolCalls: readonly LlmToolCall[];
        pendingIndex: number;
        interactionId?: string;
        completedResults: readonly ToolResultRecord[];
      };
      executableToolCalls = modelToolCalls(toolSuspension.toolCalls, routing);
      output = {
        message: "",
        phase: ctx.phase.name,
        toolCalls: [...toolSuspension.toolCalls],
      };
    } else {
      await drainSteeredMessages(ctx);
      // Pass PhaseContext with fresh messages to invokeModel
      const roundContext: PhaseContext = {
        ...ctx.context,
        messages: ctx.messageManager.visible(),
      };
      collected = await ctx.execution.invokeModel(roundContext);

      output = {
        message: collected.text,
        phase: ctx.phase.name,
        // A route decision sharing a model response with an ordinary Tool is
        // rejected for this round. Keep ordinary calls visible so they can run,
        // but do not let the route escape the error/re-decision boundary.
        toolCalls: routing
          && collected.toolCalls.some((candidate) => candidate.name === PhaseRouteTool)
          && collected.toolCalls.some((candidate) => candidate.name !== PhaseRouteTool)
          ? collected.toolCalls.filter((candidate) => candidate.name !== PhaseRouteTool)
          : collected.toolCalls,
      };

      if (routing) {
        for (const toolCall of collected.toolCalls) {
          if (toolCall.name !== PhaseRouteTool) continue;
          const hasOrdinaryTools = collected.toolCalls.some((candidate) => candidate.name !== PhaseRouteTool);
          const messageId = ctx.messageManager.start(
            "tool",
            createRouteToolResultContent(
              toolCall,
              hasOrdinaryTools
                ? "Route must be called separately after ordinary tools finish; this route decision was ignored."
                : undefined,
              !hasOrdinaryTools
                ? { completedPhases: ctx.completedPhases, phaseTransitions: ctx.state.metrics.phaseTransitions }
                : undefined,
            ),
            {
              phase: ctx.phase.name,
            },
          );
          await ctx.messageManager.end(messageId);
        }
      }

      executableToolCalls = modelToolCalls(collected.toolCalls, routing);
      roundContentBlocks = collected.contentBlocks;
      if (executableToolCalls.length === 0) {
        if ((await drainSteeredMessages(ctx)) > 0) continue;
        return output;
      }
    }

    const roundContext: PhaseContext = {
      ...ctx.context,
      messages: ctx.messageManager.visible(),
    };
    const currentModel = ctx.phase.model ?? ctx.config.model;
    const results = await ctx.execution.executeTools(
      roundContext,
      executableToolCalls,
      roundContentBlocks,
      { model: currentModel, usage: collected?.usage },
    );
    for (const result of results) {
      const messageId = ctx.messageManager.start("tool", createToolResultContent(result), {
        phase: ctx.phase.name,
      });
      await ctx.messageManager.end(messageId);
    }
    ctx.progressed = true;
  }
}

function modelToolCalls(
  toolCalls: readonly LlmToolCall[],
  routing: boolean,
): readonly LlmToolCall[] {
  // An unknown name still runs, so the model gets "not available" back instead
  // of a silent end of turn. The reserved route Tool is only intercepted while
  // routing is active; in Single Loop it follows the unknown-Tool path.
  return routing
    ? toolCalls.filter(({ name }) => name !== PhaseRouteTool)
    : toolCalls;
}

async function runTurn<T>(
  fn: () => Promise<T>,
): Promise<T> {
  return fn();
}

// ============================================================================
// Unified Phase Loop
// ============================================================================

export async function startPhaseLoop(
  config: LoopConfig,
  state: ExecutionState,
): Promise<LoopResult> {
  const selected = config.context.phases ?? { phases: new Map(), entryPhaseId: null };
  const hasEntryPhase = Boolean(selected.entryPhaseId && selected.phases.has(selected.entryPhaseId));
  const entryPhaseId = hasEntryPhase ? selected.entryPhaseId! : ENTRY_LOOP_PHASE_ID;
  const currentPhaseWillRun = state.currentPhase === ENTRY_LOOP_PHASE_ID
    ? !hasEntryPhase
    : selected.phases.has(state.currentPhase);
  if (state.status === "suspended" && !currentPhaseWillRun) {
    state.currentPhase = entryPhaseId;
    state.attempt = 0;
    state.status = "running";
    delete state.continuation;
  }
  if (hasEntryPhase) {
    return runPhaseLoop(config, state, selected);
  }
  const entryLoop = createEntryLoopPhase();
  const phasesWithEntryLoop = new Map(selected.phases);
  phasesWithEntryLoop.set(entryLoop.name, entryLoop);
  return runPhaseLoop(config, state, {
    phases: phasesWithEntryLoop,
    entryPhaseId: entryLoop.name,
  });
}

function createEntryLoopPhase(): ConfiguredPhase {
  return {
    name: ENTRY_LOOP_PHASE_ID,
    executor: { kind: "model" },
    description: "Internal entry Loop with no Phase configuration.",
    filePath: "",
    baseDir: "",
    content: "",
    bundledSkills: [],
    disableAutoInvocation: true,
    disableImplicitInvocation: true,
  };
}

type PhaseCatalog = Pick<PhaseDefinition, 'name' | 'description' | 'tools' | 'bundledSkills' | 'input' | 'isolated' | 'disableAutoInvocation' | 'promptGuidelines'>[];

function phaseCatalog(registry: PhaseRuntimeRegistry): PhaseCatalog {
  return [...registry.phases.values()].map((phase) => ({
    name: phase.name,
    description: phase.description,
    tools: phase.tools,
    bundledSkills: phase.bundledSkills,
    input: phase.input,
    isolated: phase.isolated,
    disableAutoInvocation: phase.disableAutoInvocation,
    promptGuidelines: phase.promptGuidelines,
  }));
}

function promptResources(
  config: LoopConfig,
  phase: ConfiguredPhase,
): Readonly<{ tools: Tool[]; skills: Skill[]; promptGuidelines?: readonly string[] }> | undefined {
  const prefix = config.context.prefix;
  if (!prefix) return undefined;
  const prefixRegistry = prefix.phases ?? { phases: new Map(), entryPhaseId: null };
  const prefixPhase = prefix.phases?.phases.get(phase.name);
  const promptTools = buildToolsWithRouting(prefix.tools, phaseCatalog(prefixRegistry));
  return {
    tools: selectPhaseTools(promptTools, prefixPhase?.tools ?? phase.tools),
    skills: mergeSkills(prefix.skills, prefixPhase?.bundledSkills ?? phase.bundledSkills),
    ...(prefixPhase?.promptGuidelines ?? phase.promptGuidelines
      ? { promptGuidelines: prefixPhase?.promptGuidelines ?? phase.promptGuidelines }
      : {}),
  };
}

function isEntryLoopPhase(phase: Pick<PhaseDefinition, "name">): boolean {
  return phase.name === ENTRY_LOOP_PHASE_ID;
}

// ============================================================================
// Unified Phase Execution
// ============================================================================

async function runPhaseLoop(
  config: LoopConfig,
  state: ExecutionState,
  registry: PhaseRuntimeRegistry,
): Promise<LoopResult> {
  const maxAttempts = validateMaxAttempts(config.maxAttempts) ?? DEFAULT_MAX_ATTEMPTS;
  const resumingSuspendedRun = state.status === "suspended" && Boolean(state.currentPhase);
  let currentPhaseId = resumingSuspendedRun ? state.currentPhase : registry.entryPhaseId!;
  let isContinuing = resumingSuspendedRun
    ? state.continuation?.isContinuing ?? true
    : false;
  if (resumingSuspendedRun) {
    state.status = "running";
    delete state.entryPhases;
    // Resuming means a person answered (a permission, a question): a fresh window.
    state.attempt = 0;
  }
  let previousPayload: unknown = resumingSuspendedRun
    ? (state.continuation && Object.hasOwn(state.continuation, "previousPayload")
      ? state.continuation.previousPayload
      : state.initialPhasePayload)
    : state.initialPhasePayload;
  let previousPhaseMsgId: string | undefined = resumingSuspendedRun
    ? state.continuation?.previousPhaseMessageId
    : undefined;
  let previousPhaseInputMsgId: string | undefined;
  let previousResults: Array<{ name: string; output?: unknown }> = resumingSuspendedRun
    ? state.continuation?.previousResults?.map((result) => ({ ...result })) ?? []
    : [];
  let pendingInstruction: string | undefined = resumingSuspendedRun
    ? state.continuation?.pendingInstruction
    : undefined;

  // Track completed phases for route tool context.
  const completedPhases: string[] = [];

  // Build available phases list for route tool from the explicit registry.
  const availablePhases = phaseCatalog(registry);
  const routing = hasRouteCatalog(availablePhases);

  // Execute targets concurrently — each gets its own PhaseContext (isolated=true
  // → fresh, otherwise a fork of current messages). Results are stashed as
  // previousResults for the next phase entry injection (<prev_phase_outputs>).
  const dispatchParallel = async (
    targets: ReadonlyArray<{ phase: string; payload?: unknown }>,
    instruction: string | undefined,
    fromPhaseId: string,
  ): Promise<void> => {
    const contextSnapshot = snapshotMessages(config.context.messages);
    const parallelTasks = new Map<string, { promise: Promise<ParallelResult>; phaseId: string }>();
    // Unique phases get plain id, duplicates get #1, #2, ...
    const instanceIds = buildInstanceIds(targets.map((t) => t.phase));
    const groupId = createId("phase-group");
    for (let i = 0; i < targets.length; i++) {
      const target = targets[i]!;
      const pt = registry.phases.get(target.phase);
      if (!pt) continue;
      const instanceId = instanceIds[i]!;
      const promise = executeParallelPhase(
        config,
        state,
        registry,
        pt,
        target.payload !== undefined ? normalizePayload(target.payload) : undefined,
        instruction,
        pt.isolated ? [] : contextSnapshot,
        availablePhases,
        instanceId,
        groupId,
        i,
        targets.length,
        fromPhaseId,
      );
      parallelTasks.set(instanceId, { promise, phaseId: target.phase });
    }
    const successfulResults = await waitForBackgroundTasks(parallelTasks);
    previousResults = successfulResults.map((r) => ({
      name: r.instanceId,
      output: {
        message: r.content,
        ...(r.payload !== undefined ? { payload: r.payload } : {}),
      },
    }));
    // Record completed parallel phases for route tool context.
    for (const r of successfulResults) {
      completedPhases.push(r.phaseId);
    }
    // The instruction belongs to the direct fan-out targets. Do not carry
    // it across the implicit join into the next serial Phase.
    pendingInstruction = undefined;
  };

  // Host-requested entry fan-out: several entry Phases run concurrently at
  // Run start and join at the registry entry Phase.
  if (!resumingSuspendedRun && state.entryPhases && state.entryPhases.length > 0) {
    const entryPhases = state.entryPhases;
    delete state.entryPhases;
    for (const entry of entryPhases) {
      if (!registry.phases.has(entry.phase)) throw new Error(`Phase "${entry.phase}" not found`);
    }
    if (entryPhases.length === 1) {
      currentPhaseId = entryPhases[0]!.phase;
      previousPayload = entryPhases[0]!.payload;
    } else {
      if (LoopGuard.checkAbort(config.signal).stopReason !== "none") {
        return completeRun(config, state, createOutcome.aborted());
      }
      await dispatchParallel(entryPhases, undefined, registry.entryPhaseId!);
      currentPhaseId = registry.entryPhaseId!;
      previousPayload = undefined;
    }
  }

  type InputWaitResult =
    | { type: "continued" }
    | { type: "completed"; result: LoopResult };

  const awaitInput = async (
    prompt: string,
    resumeAsContinuing: boolean,
  ): Promise<InputWaitResult | undefined> => {
    if (!config.waitForInput) return undefined;

    const preAbort = LoopGuard.checkAbort(config.signal);
    if (preAbort.stopReason !== "none") {
      removePhaseMessage(config.context.messages, previousPhaseMsgId);
      removePhaseMessage(config.context.messages, previousPhaseInputMsgId);
      previousPhaseMsgId = undefined;
      previousPhaseInputMsgId = undefined;
      return {
        type: "completed",
        result: await completeRun(config, state, createOutcome.aborted()),
      };
    }

    const requestedAt = createTimestamp();
    const inputRequest: InputRequestPrompt = {
      phase: currentPhaseId,
      prompt,
      requestedAt,
    };
    state.currentPhase = currentPhaseId;
    state.status = "suspended";
    // A user boundary resets the autonomous execution burst. The checkpoint
    // therefore resumes with a fresh maxAttempts window.
    state.attempt = 0;
    state.continuation = {
      isContinuing: resumeAsContinuing,
      previousPayload,
      previousResults: previousResults.map((result) => ({ ...result })),
      pendingInstruction,
      previousPhaseMessageId: previousPhaseMsgId,
    };

    const userMessages = await config.waitForInput(state, inputRequest);
    state.status = "running";
    const abortResult = LoopGuard.checkAbort(config.signal);
    if (abortResult.stopReason !== "none") {
      removePhaseMessage(config.context.messages, previousPhaseMsgId);
      removePhaseMessage(config.context.messages, previousPhaseInputMsgId);
      previousPhaseMsgId = undefined;
      previousPhaseInputMsgId = undefined;
      return {
        type: "completed",
        result: await completeRun(config, state, createOutcome.aborted()),
      };
    }
    for (const message of userMessages) {
      config.context.messages.push(message);
    }
    return { type: "continued" };
  };

  while (currentPhaseId) {
    const abortResult = LoopGuard.checkAbort(config.signal);
    if (abortResult.stopReason !== "none") {
      removePhaseMessage(config.context.messages, previousPhaseMsgId);
      removePhaseMessage(config.context.messages, previousPhaseInputMsgId);
      previousPhaseMsgId = undefined;
      previousPhaseInputMsgId = undefined;
      return completeRun(config, state, createOutcome.aborted());
    }

    if (state.attempt >= maxAttempts) {
      const input = await awaitInput(
        `The autonomous Phase execution limit (${maxAttempts}) was reached. Provide input to continue.`,
        false,
      );
      if (input?.type === "completed") return input.result;
      if (input?.type === "continued") {
        isContinuing = false;
        continue;
      }
      throw new Error("Phase execution reached maxAttempts but waitForInput is unavailable.");
    }

    state.attempt++;
    state.metrics.iterations++;

    const entryLoop = currentPhaseId === ENTRY_LOOP_PHASE_ID;
    if (!entryLoop) await config.onPhaseEntered?.(currentPhaseId);
    const phase = registry.phases.get(currentPhaseId);
    if (!phase) {
      throw new Error(`Phase "${currentPhaseId}" not found`);
    }

    if (previousPayload !== undefined || phase.input !== undefined) {
      previousPayload = preparePhasePayload(phase.input, previousPayload);
    }

    state.currentPhase = currentPhaseId;

    const allTools = buildToolsWithRouting(config.context.tools, availablePhases);

    const messageManager = createMessageManager(config.context, config.execution, config.onMessage, config.onMessageDelta);
    const toolExecutionManager = createToolExecutionManager();

    const execution = createPhaseExecution(config, state, phase, messageManager, toolExecutionManager, registry);

    // Build PhaseContext for this phase
    // phase-filtered tools/skills; route tool always included
    const phaseTools = selectPhaseTools(allTools, phase.tools);
    const phaseSkills = mergeSkills(config.context.skills, phase.bundledSkills);
    const prompt = promptResources(config, phase);

    let phaseContext: PhaseContext = {
      systemPrompt: config.context.systemPrompt,
      messages: messageManager.visible(),
      tools: phaseTools,
      skills: phaseSkills,
      ...(prompt ? { prompt: { tools: prompt.tools, skills: prompt.skills } } : {}),
      ...(prompt
        ? (prompt.promptGuidelines ? { promptGuidelines: prompt.promptGuidelines } : {})
        : (phase.promptGuidelines ? { promptGuidelines: phase.promptGuidelines } : {})),
      invocation: {
        mode: "serial",
        instanceId: currentPhaseId,
      },
      execution: config.execution,
      state: {
        current: currentPhaseId,
        available: Array.from(registry.phases.keys()),
        iterations: state.metrics.iterations,
        payload: previousPayload,
      },
    };

    const enteringNewPhase = !isContinuing;
    isContinuing = false;

    // beforePhase hook
    if (config.beforePhase && !entryLoop) {
      const extBefore = await config.beforePhase(currentPhaseId, phaseContext);
      if (extBefore.abort) {
        removePhaseMessage(config.context.messages, previousPhaseMsgId);
        removePhaseMessage(config.context.messages, previousPhaseInputMsgId);
        previousPhaseMsgId = undefined;
        previousPhaseInputMsgId = undefined;
        return completeRun(config, state, extBefore.abort);
      }
      if (extBefore.skip) {
        removePhaseMessage(config.context.messages, previousPhaseMsgId);
        removePhaseMessage(config.context.messages, previousPhaseInputMsgId);
        previousPhaseMsgId = undefined;
        previousPhaseInputMsgId = undefined;
        if (extBefore.skip.route === "stop") {
          return completeRun(config, state, {
            id: createId("out") as import("../runtime-events").OutcomeId,
            message: extBefore.skip.message || "Skipped.",
          });
        }
        currentPhaseId = extBefore.skip.route;
        continue;
      }
      if (extBefore.input) {
        phaseContext = extBefore.input;
      }
    }

    // Inject phase content as user context when entering a new phase. A
    // A Run resumed from durable state has no ephemeral Phase
    // message in its restored transcript, so it also needs one on its first
    // resumed iteration.
    const phaseMessageIsPresent = previousPhaseMsgId !== undefined
      && config.context.messages.some((message) => message.id === previousPhaseMsgId);
    if (!entryLoop && (enteringNewPhase || !phaseMessageIsPresent)) {
      // Keep the active Phase prompt across waitForInput continuations, but
      // replace it when routing to a different Phase or restoring a missing
      // ephemeral prompt.
      removePhaseMessage(config.context.messages, previousPhaseMsgId);
      removePhaseMessage(phaseContext.messages, previousPhaseMsgId);
      removePhaseMessage(config.context.messages, previousPhaseInputMsgId);
      removePhaseMessage(phaseContext.messages, previousPhaseInputMsgId);
      previousPhaseMsgId = undefined;
      previousPhaseInputMsgId = undefined;
      const latestUserInputMessage = findLatestUserInputMessage(config.context.messages);
      const lastMessageBeforePhase = config.context.messages.at(-1);
      previousPhaseMsgId = injectPhaseContent(
        phase,
        { results: previousResults, instruction: pendingInstruction, payload: previousPayload },
        config.context.messages,
        phaseContext.messages,
      );
      if (previousPhaseMsgId) {
        if (
          lastMessageBeforePhase?.role === "user"
          || (lastMessageBeforePhase?.role === "interaction" && lastMessageBeforePhase.toolCallId === undefined)
        ) {
          moveMessageBefore(config.context.messages, previousPhaseMsgId, lastMessageBeforePhase.id);
          moveMessageBefore(phaseContext.messages, previousPhaseMsgId, lastMessageBeforePhase.id);
        } else if (latestUserInputMessage) {
          const phaseInputMessage = createMessage("user", latestUserInputMessage.content, {
            kind: "phase_input",
            phase: phase.name,
          });
          config.context.messages.push(phaseInputMessage);
          phaseContext.messages.push(phaseInputMessage);
          previousPhaseInputMsgId = phaseInputMessage.id;
        }
      }
      previousResults = [];
      pendingInstruction = undefined;
    }

    // Execute phase
    const runtime: PhaseRuntime = {
      phase,
      config,
      state,
      execution,
      messageManager,
      registry,
      context: phaseContext,
      completedPhases,
      routing,
    };
    let output = await executePhase(runtime);
    // maxAttempts bounds consecutive executions that ran no Tool (routing in circles),
    // never a Run that keeps doing work.
    if (runtime.progressed) state.attempt = 0;
    delete state.initialPhasePayload;
    delete state.entryPhases;

    // Extract and normalize a model route. Invalid targets are filtered, but
    // an explicit stop mixed with any other original target invalidates the
    // whole decision.
    let modelRouteDecision = resolveModelRouteDecision(output.toolCalls, registry, state);
    let routeDecision = modelRouteDecision;
    if (routeDecision) applyFirstDecision(routeDecision, output);

    // afterPhase hook
    if (config.afterPhase && !entryLoop) {
      const extAfter = await config.afterPhase(currentPhaseId, output);
      if (extAfter.abort) {
        removePhaseMessage(config.context.messages, previousPhaseMsgId);
        removePhaseMessage(config.context.messages, previousPhaseInputMsgId);
        previousPhaseMsgId = undefined;
        previousPhaseInputMsgId = undefined;
        return completeRun(config, state, extAfter.abort);
      }
      if (extAfter.retry && phaseHandler(phase)) {
        output = await executePhase(runtime);
        modelRouteDecision = resolveModelRouteDecision(output.toolCalls, registry, state);
        routeDecision = modelRouteDecision;
        if (routeDecision) applyFirstDecision(routeDecision, output);
      }
      if (extAfter.output) {
        const hookHasRoute = extAfter.output.route !== undefined;
        output = extAfter.output;
        if (hookHasRoute) {
          // A Hook route is authoritative and cancels a model fan-out. The
          // special programmatic continue sentinel remains handled below.
          routeDecision = resolveHookRouteDecision(output, registry, state);
          if (routeDecision) applyFirstDecision(routeDecision, output);
        } else if (phaseHandler(phase)) {
          // Programmatic Phase output omission retains its historical stop
          // fallback, including when an after hook replaces the output.
          output = { ...output, route: "stop" };
          routeDecision = undefined;
        } else {
          // An after hook may change the message without taking routing
          // authority; preserve the model decision and its first-target data.
          routeDecision = modelRouteDecision;
          if (routeDecision) applyFirstDecision(routeDecision, output);
        }
      }
    }

    // A Phase's returned status is its final lifecycle update. Both returned
    // statuses and explicit reportStatus calls are already normalized.
    if (output.status) {
      await execution.reportStatus(output.status);
    }

    if (!routing) {
      removePhaseMessage(config.context.messages, previousPhaseMsgId);
      removePhaseMessage(config.context.messages, previousPhaseInputMsgId);
      return completeRun(config, state, createTerminalOutcome(config, phase, output, config.context.messages));
    }

    // Record this phase as completed for route tool context (skip continue
    // iterations which re-execute the same phase without leaving it).
    if (!entryLoop && output.route !== "continue") {
      completedPhases.push(currentPhaseId);
    }

    if (phase.name === STOP_PHASE_ID) {
      removePhaseMessage(config.context.messages, previousPhaseMsgId);
      removePhaseMessage(config.context.messages, previousPhaseInputMsgId);
      previousPhaseMsgId = undefined;
      previousPhaseInputMsgId = undefined;
      return completeRun(config, state, createTerminalOutcome(config, phase, output, config.context.messages));
    }

    if (phaseHandler(phase)) {
      // Programmatic phases retain their existing implicit stop behavior.
      if (output.route === undefined && !routeDecision) output = { ...output, route: "stop" };
    } else if (!phase.target && output.route === undefined && !routeDecision) {
      const input = await awaitInput(output.message ?? `${output.phase ?? "Phase"} completed.`, true);
      if (input?.type === "completed") return input.result;
      if (input?.type === "continued") {
        isContinuing = true;
        continue;
      }
      removePhaseMessage(config.context.messages, previousPhaseMsgId);
      removePhaseMessage(config.context.messages, previousPhaseInputMsgId);
      previousPhaseMsgId = undefined;
      previousPhaseInputMsgId = undefined;
      return completeRun(config, state, createTerminalOutcome(config, phase, output, config.context.messages));
    }

    // Handle "continue" — re-execute current phase
    if (output.route === "continue") {
      isContinuing = true;
      continue;
    }

    // Parallel dispatch: when route tool returns multiple targets, execute all concurrently.
    if (routeDecision && routeDecision.requestedCount > 1) {
      await dispatchParallel(routeDecision.decision, routeDecision.instruction, currentPhaseId);

      // Determine entry phase: original phase's target > registry entry.
      // In parallel mode, the original phase's target field determines where to go after
      // all parallel phases complete. If "stop", enter the built-in Stop
      // Phase only when the current model response has no user-facing text.
      const entryPhaseId = phase.target
        ? resolvePhaseTarget(phase.target, state)
        : registry.entryPhaseId!;
      if (entryPhaseId === "stop") {
        if (!registry.phases.has(STOP_PHASE_ID) || !shouldRunStopPhase(phase, output)) {
          removePhaseMessage(config.context.messages, previousPhaseMsgId);
          removePhaseMessage(config.context.messages, previousPhaseInputMsgId);
          previousPhaseMsgId = undefined;
          previousPhaseInputMsgId = undefined;
          return completeRun(config, state, createTerminalOutcome(config, phase, output, config.context.messages));
        }
        currentPhaseId = STOP_PHASE_ID;
        previousPayload = undefined;
        continue;
      }
      currentPhaseId = entryPhaseId;
      previousPayload = undefined; // payloads stashed in previousResults instead
      continue;
    }

    // Resolve next phase: target > route > stop
    let nextRoute: string;
    if (phase.target) {
      nextRoute = resolvePhaseTarget(phase.target, state);
    } else if (output.route) {
      nextRoute = resolvePhaseTarget(output.route, state);
    } else {
      nextRoute = "stop";
    }

    // Give a model-driven phase without a reply one final model pass for the
    // user-facing conclusion; existing replies and programmatic phases end as-is.
    if (nextRoute === "stop") {
      if (!registry.phases.has(STOP_PHASE_ID) || !shouldRunStopPhase(phase, output)) {
        removePhaseMessage(config.context.messages, previousPhaseMsgId);
        removePhaseMessage(config.context.messages, previousPhaseInputMsgId);
        previousPhaseMsgId = undefined;
        previousPhaseInputMsgId = undefined;
        return completeRun(config, state, createTerminalOutcome(config, phase, output, config.context.messages));
      }
      currentPhaseId = STOP_PHASE_ID;
      previousPayload = output.payload;
      previousResults = [];
      pendingInstruction = phase.target ? undefined : routeDecision?.instruction;
      continue;
    }

    // Validate route target exists
    const targetPhaseId = nextRoute;
    if (!registry.phases.has(targetPhaseId)) {
      removePhaseMessage(config.context.messages, previousPhaseMsgId);
      removePhaseMessage(config.context.messages, previousPhaseInputMsgId);
      previousPhaseMsgId = undefined;
      previousPhaseInputMsgId = undefined;
      return completeRun(config, state, createOutcome.phaseNotFound(output));
    }

    if (!entryLoop) {
      state.metrics.phaseTransitions.push({
        from: currentPhaseId,
        to: targetPhaseId,
        ts: createTimestamp(),
      });
    }

    // Prepare the fresh invocation payload for the next phase.
    const targetPhase = registry.phases.get(targetPhaseId);
    const targetPayload = !phase.target && routeDecision
      ? routeDecision.decision[0]?.payload
      : output.payload;
    previousPayload = preparePhasePayload(targetPhase?.input, targetPayload);
    previousResults = [];
    pendingInstruction = phase.target ? undefined : routeDecision?.instruction;

    currentPhaseId = targetPhaseId;
  }

  throw new Error("Phase machine exited without a stop or abort transition.");
}

// ============================================================================
// Retry Logic
// ============================================================================

const DEFAULT_MAX_RETRIES = 10;
const DEFAULT_RETRY_DELAY_MS = 5_000;

function isRetryableError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const message = error.message.toLowerCase();
  // Status codes must stand alone: a stack line like `:13503:32` is not a 503.
  if (/(?<![\d:])(429|500|502|503|504|529)(?!\d)/.test(message)) return true;
  if (message.includes("rate limit") || message.includes("overloaded")) return true;
  if (message.includes("server error") || message.includes("bad gateway")) return true;
  if (message.includes("service unavailable") || message.includes("gateway timeout")) return true;
  if (message.includes("econnreset") || message.includes("econnrefused")) return true;
  if (message.includes("socket connection was closed") || message.includes("socket hang up")) return true;
  if (message.includes("fetch failed") || message.includes("etimedout")) return true;
  if (message.includes("network") || message.includes("connection reset")) return true;
  // Check for invalid model schema or empty response errors (retryable)
  if ("code" in error) {
    const code = (error as { code: string }).code;
    if (code === "invalid_model_schema" || code === "empty_response") return true;
  }
  // Do NOT retry user-configured timeouts — those are intentional limits
  return false;
}

function sleepAbortable(delayMs: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function withRetry<T>(
  fn: () => Promise<T>,
  options: {
    maxRetries?: number;
    retryDelayMs?: number;
    signal?: AbortSignal;
    onRetry?: (attempt: number, error: unknown, delayMs: number, maxRetries: number) => void;
  } = {},
): Promise<T> {
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;

  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (attempt >= maxRetries || !isRetryableError(error)) {
        throw error;
      }
      if (options.signal?.aborted) {
        throw error;
      }
      const retryAttempt = attempt + 1;
      options.onRetry?.(retryAttempt, error, retryDelayMs, maxRetries);
      await sleepAbortable(retryDelayMs, options.signal);
      if (options.signal?.aborted) {
        throw lastError;
      }
    }
  }
  throw lastError;
}

// ============================================================================
// Phase Execution
// ============================================================================

/** Runtime state for phase execution. */
interface PhaseRuntime {
  phase: ConfiguredPhase;
  config: LoopConfig;
  state: ExecutionState;
  execution: PhaseExecution;
  messageManager: PhaseMessageManager;
  registry: PhaseRuntimeRegistry;
  context: PhaseContext;
  /** Phases that have completed execution in this Run, used for route tool context. */
  completedPhases?: readonly string[];
  /** Set once this execution runs a Tool: a Phase doing work is not a stuck one. */
  progressed?: boolean;
  /** Whether the Phase catalog is routable and the reserved route Tool is active. */
  routing?: boolean;
}

/** Execute phase code — run (PhaseContext) or LLM-driven. */
async function executePhase(ctx: PhaseRuntime): Promise<PhaseOutput> {
  const { phase, execution, context } = ctx;

  const run = phaseHandler(phase);
  if (run) {
    while (true) {
      const output = resolvePhaseOutput(await run(
        { ...context, messages: ctx.messageManager.visible() },
        execution,
      ));
      output.phase = phase.name;
      if (output.message === "Phase completed.") {
        output.message = `${phase.name} phase completed.`;
      }
      const steered = await drainSteeredMessages(ctx);
      const wouldStop = !ctx.routing || output.route === undefined || output.route === "stop" || phase.name === STOP_PHASE_ID;
      if (steered > 0 && wouldStop) continue;
      return output;
    }
  }

  // LLM-driven fallback
  return executePhaseWithModel(ctx);
}

function inertRunInteraction(signal?: AbortSignal): RunInteractionDriver {
  const controller = signal ? undefined : new AbortController();
  const state: ExecutionState = {
    currentPhase: "default",
    attempt: 0,
    status: "running" as const,
    metrics: { iterations: 0, phaseTransitions: [], compactionCount: 0, retryCount: 0, startedAt: new Date().toISOString(), startedAtMs: Date.now() },
  };
  const driver = createRunInteractionDriver(state, "default", signal ?? controller!.signal);
  return {
    ...driver,
    request: () => { throw new Error("Run interactions require an active interaction driver."); },
    suspend: () => { throw new Error("Run interactions require an active interaction driver."); },
  };
}

async function executeToolCall(input: {
  config: LoopConfig;
  tools: Tool[];
  toolCall: LlmToolCall;
  contentBlocks?: readonly StreamBlock[];
  driver?: RunInteractionDriver;
  options?: ToolCallOptions;
  providerInitiated?: boolean;
  phase?: ToolCallPhase;
}): Promise<ToolResultRecord> {
  let result: ToolResult;
  if (input.config.runtime?.tools) {
    result = await input.config.runtime.tools({
      config: input.config,
      toolCall: input.toolCall,
      contentBlocks: input.contentBlocks,
      driver: input.driver,
      options: input.options,
      ...(input.providerInitiated ? { providerInitiated: true } : {}),
      ...(input.phase !== undefined ? { phase: input.phase } : {}),
    });
  } else {
    const askHandler = input.config.runtime?.ask ?? input.config.interact;
    const toolInvocationContext: ToolInvocationContext = {
      agentId: input.config.execution.agentId as AgentId,
      runId: input.config.execution.runId as RunId,
      toolCallId: input.toolCall.id as ToolCallId,
      providerToolCallId: input.toolCall.id,
      reportProgress: () => {},
      interaction: input.driver ?? inertRunInteraction(input.config.signal),
      ...(askHandler === undefined ? {} : { ask: askHandler }),
      ...(input.phase !== undefined ? { phase: input.phase } : {}),
    };
    result = await executeRuntimeToolCall({
      tools: input.tools,
      toolCall: input.toolCall,
      toolContext: toolInvocationContext,
      beforeToolCall: input.config.beforeToolCall,
      afterToolCall: input.config.afterToolCall,
      signal: combineSignals(input.config.signal, input.options?.signal),
    });
  }

  // A managed Runtime gives the Tool a separate durable Call identity. Only
  // the provider Call identity may cross this model-facing execution seam.
  return {
    ...result,
    toolCallId: input.toolCall.id as ToolCallId,
    toolName: input.toolCall.name,
  };
}

async function executeToolCalls(input: {
  config: LoopConfig;
  tools: Tool[];
  toolCalls: readonly LlmToolCall[];
  contentBlocks?: readonly StreamBlock[];
  driver?: RunInteractionDriver;
  model?: import("@mori-ai/models").ModelRef;
  usage?: import("@mori-ai/models").LlmTokenUsage;
  phase?: ToolCallPhase;
}): Promise<readonly ToolResultRecord[]> {
  if (input.config.runtime?.toolsBatch) {
    const results = await input.config.runtime.toolsBatch({
      config: input.config,
      toolCalls: input.toolCalls,
      contentBlocks: input.contentBlocks,
      driver: input.driver,
      model: input.model,
      usage: input.usage,
      ...(input.phase !== undefined ? { phase: input.phase } : {}),
    });
    if (results.length !== input.toolCalls.length) throw new Error("Runtime returned an invalid Tool batch result");
    return results.map((result, index) => ({
      ...result,
      toolCallId: input.toolCalls[index]!.id as ToolCallId,
      toolName: input.toolCalls[index]!.name,
    }));
  }
  const results: ToolResultRecord[] = [];
  for (const toolCall of input.toolCalls) {
    results.push(await executeToolCall({ ...input, toolCall }));
  }
  return results;
}

// ============================================================================
// PhaseExecution Factory
// ============================================================================

function createPhaseExecution(
  config: LoopConfig,
  state: ExecutionState,
  phase: ConfiguredPhase,
  messageManager: PhaseMessageManager,
  toolExecutionManager: PhaseToolExecutionManager,
  registry: PhaseRuntimeRegistry,
): PhaseExecution {
  const phaseInfo: ToolCallPhase = Object.freeze({
    name: phase.name,
    ...(phase.metadata !== undefined ? { metadata: phase.metadata } : {}),
  });
  const interaction = createRunInteractionDriver(state, phase.name, config.signal);
  const executePhaseTool = async (
    phaseContext: AgentContext,
    toolCall: LlmToolCall,
    options?: ToolCallOptions,
    providerInitiated = false,
  ): Promise<ToolResultRecord> => {
    return runTurn(async () => {
      await toolExecutionManager.start(toolCall.id, toolCall.name, toolCall.arguments);
      const tools = phaseContext.tools.filter((tool) => tool.name !== PhaseRouteTool);
      const result = await executeToolCall({
        config: {
          ...config,
          context: {
            ...config.context,
            tools,
            skills: phaseContext.skills,
          },
        },
        tools,
        toolCall,
        driver: interaction,
        options,
        providerInitiated,
        phase: phaseInfo,
      });
      await toolExecutionManager.end(result.toolCallId, result.toolName, result, !result.ok);
      return result;
    });
  };
  // A Phase visit is a stretch of routing without a transition, so a Phase
  // re-executed after a resume derives the same keys, while a later visit and a
  // second call in the same execution each get their own.
  const visit = state.metrics.phaseTransitions.length;
  let delegations = 0;
  const askHandler = config.runtime?.ask ?? config.interact;
  const execution: PhaseExecution = {
    interaction,
    ...(askHandler === undefined ? {} : { ask: askHandler }),
    agents: {
      delegate(options) {
        if (!config.runtime?.delegate) throw new Error("Child Agents are not supported in this runtime.");
        const idempotencyKey = options.idempotencyKey
          ?? `delegate:${config.execution.runId}:${visit}:${phase.name}:${delegations++}`;
        return config.runtime.delegate({ ...options, idempotencyKey });
      },
    },
    messages: messageManager,
    async invokeModel(phaseContext: PhaseContext, options: { output?: "reply" | "internal" } = {}): Promise<ModelInvokeOutput> {
      // Allow extensions to transform PhaseContext before building request
      if (config.beforePrompt && !isEntryLoopPhase(phase)) {
        phaseContext = await config.beforePrompt(phase.name, phaseContext);
      }

      // Build LlmRequest — tools already phase-filtered in PhaseContext
      const request = buildModelRequest({
        systemPrompt: phaseContext.systemPrompt,
        messages: phaseContext.messages,
        tools: phaseContext.tools,
        skills: phaseContext.skills,
        ...(phaseContext.prompt ? { prompt: phaseContext.prompt } : {}),
        promptGuidelines: phaseContext.promptGuidelines,
        appendSystemPrompt: phaseContext.appendSystemPrompt,
      }, {
        model: phase.model ?? config.model,
        sessionId: config.execution.agentId,
        ...(config.generation === undefined ? {} : { generation: config.generation }),
      });

      // Ensure tools are available
      if (!request.tools) {
        if (phaseContext.tools.length > 0) {
          request.tools = phaseContext.tools.map((t) => ({
            name: t.name,
            description: t.description,
            parameters: t.parameters as JsonObject,
            ...(t._meta !== undefined ? { _meta: t._meta } : {}),
          }));
        }
      }

      const scope = config.execution.scope ?? [];
      const cwd = config.execution.cwd
        ?? config.context.cwd
        ?? "";
      const callContext: ModelInvokerInput["callContext"] = {
        signal: config.signal ?? new AbortController().signal,
        run: {
          id: config.execution.runId,
          agentId: config.execution.agentId,
          scope,
          cwd,
        },
        ...(options.output === "internal" ? { internal: true } : {}),
        interact: async (interactionReq: RunInteractionRequest) => {
          if (!askHandler) {
            throw new Error("Run interactions are not supported in this runtime.");
          }
          return askHandler(interactionReq);
        },
        tools: {
          list: () => {
            const tools = phaseContext.tools.filter((tool) => tool.name !== PhaseRouteTool);
            return tools.map((t) => ({
              name: t.name,
              description: t.description,
              parameters: (t.parameters ?? {}) as JsonObject,
              ...(t._meta !== undefined ? { _meta: t._meta } : {}),
            }));
          },
          call: async (name: string, args: JsonValue, options?: ToolCallOptions): Promise<ToolResult> => {
            const toolCallId = createId("call");
            const toolCall: LlmToolCall = {
              id: toolCallId,
              name,
              arguments: args,
            };
            const res = await executePhaseTool(phaseContext, toolCall, options, true);
            const { toolCallId: _id, toolName: _name, ...result } = res;
            return result;
          },
        },
      };

      const result = await runTurn(() =>
        withRetry(
          () => invokeModel({
            config,
            message: messageManager,
            request,
            phaseId: phase.name,
            output: options.output,
            onThinkingDelta: config.onThinkingDelta,
            onToolCallDelta: config.onToolCallDelta,
            callContext,
          }),
          {
            signal: config.signal,
            retryDelayMs: config.retryDelayMs,
            onRetry: (attempt, error, delayMs, maxRetries) => {
              state.metrics.retryCount++;
              config.onModelRetry?.({
                attempt,
                maxRetries,
                delayMs,
                error: error instanceof Error ? error.message : String(error),
              });
            },
          },
        ),
      );

      await config.onModelTranscript?.(result.transcript, { phase: phase.name, model: phase.model ?? config.model });
      return result;
    },

    async runInternalModelLoop(
      phaseContext: PhaseContext,
      options: InternalModelLoopOptions,
    ): Promise<ModelInvokeOutput> {
      return runInternalModelLoop(phaseContext, execution, phase.name, options);
    },

    async reportStatus(status: PhaseStatus) {
      await config.onPhaseStatus?.(phase.name, status);
    },


    async executeTools(
      phaseContext: AgentContext,
      toolCalls: readonly LlmToolCall[],
      contentBlocks?: readonly StreamBlock[],
      meta?: { model?: import("@mori-ai/models").ModelRef; usage?: import("@mori-ai/models").LlmTokenUsage },
    ): Promise<readonly ToolResultRecord[]> {
      return runTurn(async () => {
        const tools = phaseContext.tools.filter((tool) => tool.name !== PhaseRouteTool);
        for (const toolCall of toolCalls) {
          await toolExecutionManager.start(toolCall.id, toolCall.name, toolCall.arguments);
        }
        const results = await executeToolCalls({
          config: {
            ...config,
            context: {
              ...config.context,
              tools,
              skills: phaseContext.skills,
            },
          },
          tools,
          toolCalls,
          contentBlocks,
          driver: interaction,
          model: meta?.model,
          usage: meta?.usage,
          phase: phaseInfo,
        });
        for (const result of results) {
          await toolExecutionManager.end(result.toolCallId, result.toolName, result, !result.ok);
        }
        return results;
      });
    },
  };
  return execution;
}

// ============================================================================
// Parallel Phase Execution
// ============================================================================

/** The Phase's final assistant message when it is a plain, user-visible reply. */
function parallelPhaseReply(produced: readonly Message[]): AssistantMessage | undefined {
  const last = [...produced].reverse().find((message): message is AssistantMessage => message.role === "assistant");
  if (!last) return undefined;
  if (typeof last.content === "string") return last.content.trim() ? last : undefined;
  // A message that requested Tools is already committed with its Tool Calls.
  if (last.content.some((part) => part.type === "tool_use")) return undefined;
  return last.content.some((part) => part.type === "text" && part.text.trim()) ? last : undefined;
}

type ParallelResult = {
  instanceId: string;
  phaseId: string;
  payload: unknown;
  content: string;
};

async function executeParallelPhase(
  config: LoopConfig,
  state: ExecutionState,
  registry: PhaseRuntimeRegistry,
  phase: ConfiguredPhase,
  payload: unknown,
  instruction: string | undefined,
  context: Message[],
  availablePhases: Pick<PhaseDefinition, 'name' | 'description' | 'tools' | 'bundledSkills' | 'input' | 'isolated' | 'disableAutoInvocation' | 'promptGuidelines'>[],
  instanceId: string,
  groupId: string,
  index: number,
  count: number,
  sourcePhaseId: string,
): Promise<ParallelResult> {
  const messages = [...context];
  const effectivePayload = preparePhasePayload(phase.input, payload);

  const allTools = buildToolsWithRouting(config.context.tools, availablePhases);
  // Parallel workers are one-shot executions; they return a result to the
  // serial coordinator instead of routing or waiting for user input.
  const phaseTools = selectPhaseTools(allTools, phase.tools, false);
  const phaseSkills = mergeSkills(config.context.skills, phase.bundledSkills);
  const prompt = promptResources(config, phase);

  // Both isolated and forked phases use the host system prompt. Phase content
  // is always injected as a user context message below.
  const systemPrompt = config.context.systemPrompt;

  const phaseContext: PhaseContext = {
    systemPrompt,
    messages,
    tools: phaseTools,
    skills: phaseSkills,
    ...(prompt ? { prompt: { tools: prompt.tools, skills: prompt.skills } } : {}),
    ...(prompt
      ? (prompt.promptGuidelines ? { promptGuidelines: prompt.promptGuidelines } : {})
      : (phase.promptGuidelines ? { promptGuidelines: phase.promptGuidelines } : {})),
    invocation: {
      mode: "parallel",
      instanceId,
      groupId,
      index,
      count,
      sourcePhaseId,
    },
    execution: config.execution,
    state: {
      current: phase.name,
      available: Array.from(registry.phases.keys()),
      iterations: 0,
      payload: effectivePayload,
    },
  };

  const messageManager = createMessageManager({ messages } as AgentContext, config.execution, config.onMessage, config.onMessageDelta);

  // Inject phase content for both isolated and forked phases using the same
  // user-context representation as the serial path.
  const phaseMsgId = injectPhaseContent(
    phase,
    {
      instruction,
      payload: effectivePayload,
      results: [],
    },
    messages,
  );

  const toolExecutionManager = createToolExecutionManager();
  const execution = createPhaseExecution(config, state, phase, messageManager, toolExecutionManager, registry);

  const runtime: PhaseRuntime = {
    phase,
    config,
    state,
    execution,
    messageManager,
    registry,
    context: phaseContext,
    routing: hasRouteCatalog(availablePhases),
  };
  const phaseStart = messages.length;
  let output = await executePhase(runtime);

  // The forked context is discarded at the join, so hand the Phase's reply to
  // the host before it is gone.
  const reply = parallelPhaseReply(messages.slice(phaseStart));
  if (reply && config.onParallelPhaseOutput) {
    await config.onParallelPhaseOutput(reply, { mode: "parallel", instanceId, groupId, index, count, sourcePhaseId });
  }

  // Clean up injected phase message
  if (phaseMsgId) removePhaseMessage(messages, phaseMsgId);

  if (config.afterPhase) {
    const extAfter = await config.afterPhase(phase.name, output);
    if (extAfter?.output) output = extAfter.output;
  }

  if (output.status) {
    await execution.reportStatus(output.status);
  }

  // Extract payload from route tool call if present, fallback to output.payload
  const decision = output.toolCalls ? extractRouteCall(output.toolCalls) : undefined;
  const resultPayload = (decision?.decision[0]?.payload !== undefined
    ? normalizePayload(decision.decision[0].payload)
    : output.payload);

  return { instanceId, phaseId: phase.name, payload: resultPayload, content: output.message ?? `${phase.name} completed.` };
}

function selectPhaseTools(
  candidates: readonly Tool[],
  names: readonly string[] | undefined,
  includeRouting = true,
): Tool[] {
  const routing = includeRouting
    ? candidates.filter(({ name }) => name === PhaseRouteTool)
    : [];
  const selectable = candidates.filter(({ name }) => name !== PhaseRouteTool);
  const selected = selectResources({
    kind: "Tool",
    candidates: selectable,
    selection: names,
  });
  for (const warning of selected.warnings) console.warn(warning);
  return [...selected.selected, ...routing];
}

async function waitForBackgroundTasks(
  backgroundTasks: Map<string, { promise: Promise<ParallelResult>; phaseId: string }>,
): Promise<ParallelResult[]> {
  const entries = Array.from(backgroundTasks.entries());
  const results = await Promise.allSettled(entries.map(([, t]) => t.promise));
  const successful: ParallelResult[] = [];
  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    if (r.status === "fulfilled") {
      successful.push({ ...r.value, instanceId: entries[i][0] });
    }
  }
  backgroundTasks.clear();
  return successful;
}

export async function startSingleLoop(
  config: LoopConfig,
  state: ExecutionState,
): Promise<LoopResult> {
  const abortResult = LoopGuard.checkAbort(config.signal);
  if (abortResult.stopReason !== "none") {
    return completeRun(config, state, createOutcome.aborted());
  }
  state.currentPhase = ENTRY_LOOP_PHASE_ID;
  state.attempt = 1;
  state.metrics.iterations += 1;
  const entryLoop = createEntryLoopPhase();
  const tools = config.context.tools.filter((tool) => tool.name !== PhaseRouteTool);
  const messageManager = createMessageManager(config.context, config.execution, config.onMessage, config.onMessageDelta);
  const toolExecutionManager = createToolExecutionManager();
  const emptyRegistry: PhaseRuntimeRegistry = { phases: new Map(), entryPhaseId: null };
  const execution = createPhaseExecution(config, state, entryLoop, messageManager, toolExecutionManager, emptyRegistry);
  const phaseContext: PhaseContext = {
    systemPrompt: config.context.systemPrompt,
    messages: messageManager.visible(),
    tools,
    skills: [...config.context.skills],
    ...(config.context.prefix
      ? {
          prompt: {
            tools: config.context.prefix.tools.filter((tool) => tool.name !== PhaseRouteTool),
            skills: [...config.context.prefix.skills],
          },
        }
      : {}),
    invocation: {
      mode: "serial",
      instanceId: ENTRY_LOOP_PHASE_ID,
    },
    execution: config.execution,
    state: {
      current: ENTRY_LOOP_PHASE_ID,
      available: [],
      iterations: state.metrics.iterations,
    },
  };
  const output = await executePhaseWithModel({
    phase: entryLoop,
    config,
    state,
    execution,
    messageManager,
    registry: emptyRegistry,
    context: phaseContext,
    routing: false,
  });
  return completeRun(config, state, createTerminalOutcome(config, entryLoop, output, config.context.messages));
}

export { withRetry, DEFAULT_MAX_RETRIES, DEFAULT_RETRY_DELAY_MS };
