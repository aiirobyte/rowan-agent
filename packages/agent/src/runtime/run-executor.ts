import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addTokenUsage } from "@rowan-agent/models";
import type { LlmTokenUsage, ModelRef, ScopeRef, StreamFn, ToolResult } from "@rowan-agent/models";
import type { AgentMessage } from "../protocol/agent";
import type {
  AgentId,
  AssistantMessage,
  ConfigToken,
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
  ToolMessage,
  ToolResultBlock,
} from "../runtime-events";
import {
  assertMetadata,
  assertStartOptions,
  normalizeUserInput,
  providerOptionsFromUserInput,
  thinkingLevelFromUserInput,
  type AgentRecord,
  type AgentRun,
  type AgentRuntimeOptions,
  type ContextCompactionRecord,
  type EphemeralRunOptions,
  type ExecutionToken,
  type OwnedStore,
  type ResolvedAgentContext,
  type RunBoundary,
  type RunClaim,
  type RunRecord,
  type RunSnapshot,
  type Tool as DurableTool,
  type UserInput,
} from "./contracts";
import {
  isConfigurationSnapshot,
  resolveConfigurationSnapshot,
  type AgentConfiguration,
  type AgentGenerationOptions,
  type ConfigurationSnapshot,
} from "./configuration-snapshot";
import {
  configurationDigest,
  configurationView,
  decideContextConfiguration,
  prefixContextConfiguration,
  type ConfigurationView,
} from "./turn-configuration";
import { assembleRegisteredExtensions, type ExtensionAssembly } from "./extensions";
import type { RuntimeBootstrapRegistry } from "./extension-lifetime";
import type { ConfigCommandService } from "./config-commands";
import { executeOnce, type OneShotExecutionInput, type OneShotExecutionResult } from "./execution";
import { PARALLEL_PHASE_METADATA_KEY, projectAssistantMessage, projectModelContext } from "./model-context";
import { COMPACT_PHASE_ID } from "../harness/phases/core-phases";
import { preparePhasePayload } from "../harness/phases/input";
import type { PhaseRegistry } from "../harness/phases/types";
import { RunInteractionBoundary, RunInteractionCancelledError } from "../harness/phases/interactions";
import type { RunInteractionRequest } from "../harness/phases/interactions";
import type { DelegateOptions, DelegateResult } from "../loop/execution";
import type { AgentContext, AgentRuntimePort, ToolBatchRunner, ToolRunnerInput } from "../loop/types";
import { RuntimeError } from "./errors";
import { resolveSnapshotStream } from "./model-stream";
import { createMergedToolCall, DurableToolExecutor, toolCallArgs, type ExecutionToolConfig } from "./durable-tool-executor";
import { hasUserInput } from "./durable-store";
import type { TransientRunEventHub } from "./transient-run-events";
import { createId, createTimestamp, deferred, withAbort } from "../utils";

const DEFAULT_POLL_MS = 25;

export type ActiveExecution = Readonly<{
  controller: AbortController;
  executionId: ExecutionId;
  onRevision(revision: number): void;
  reservedToolCalls: Set<ToolCallId>;
  startedToolCalls: Set<ToolCallId>;
  providerToolCalls: Map<string, ToolCallId>;
}>;

export type DurableRunExecutorHost = Readonly<{
  owned: OwnedStore;
  resources: RuntimeBootstrapRegistry;
  commands: ConfigCommandService;
  executions: Map<RunId, ActiveExecution>;
  cancellationRequested: Set<RunId>;
  cancellationReasons: Map<RunId, string>;
  startedRuns: Set<string>;
  transientEvents: TransientRunEventHub;
  autoCompactionRuns: Set<RunId>;
  retryDelayMs?: number;
  isClosed(): boolean;
  requireAgent(agentId: AgentId): Promise<AgentRecord>;
  resolveConfig(config: AgentConfiguration | ConfigurationSnapshot): ConfigurationSnapshot;
  resolveModelStream?: AgentRuntimeOptions["resolveModelStream"];
  registerPreparationController(runId: RunId, controller: AbortController): () => void;
  configurationAssemblyFor(
    agent: AgentRecord,
    token: ConfigToken,
    scope: ScopeRef | undefined,
  ): Promise<Readonly<{ assembly: ExtensionAssembly; view: ConfigurationView }> | undefined>;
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
  resolveModelStream?: AgentRuntimeOptions["resolveModelStream"];
  assertOpen(): void;
  isClosed(): boolean;
  registerController(controller: AbortController): () => void;
  registerTask(task: Promise<void>): () => void;
}>;

type ExecutionAssembly = Readonly<{
  assembly: ExtensionAssembly;
  phaseRegistry: PhaseRegistry;
}>;

const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_AGENT_ID_LENGTH = 128;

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

export function normalizePhaseRegistry(registry: PhaseRegistry | undefined): PhaseRegistry {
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

function combineTurnTools(
  prefixTools: readonly DurableTool[],
  turnTools: readonly DurableTool[],
): DurableTool[] {
  const turnByName = new Map(turnTools.map((tool) => [tool.name, tool]));
  const prefixNames = new Set(prefixTools.map(({ name }) => name));
  return [
    ...prefixTools.map((tool) => turnByName.get(tool.name) ?? removedTool(tool)),
    ...turnTools.filter(({ name }) => !prefixNames.has(name)),
  ];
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

function assembleExecution(
  snapshot: ConfigurationSnapshot,
  extensionRunner: RuntimeBootstrapRegistry["extensionRunner"],
  options: Readonly<{ toolArchiveDir?: string; scope?: ScopeRef }> = {},
): ExecutionAssembly {
  const assembly = assembleRegisteredExtensions(snapshot, extensionRunner, {
    ...(options.toolArchiveDir === undefined ? {} : { toolArchiveDir: options.toolArchiveDir }),
    ...(options.scope === undefined ? {} : { scope: options.scope }),
  });
  return { assembly, phaseRegistry: normalizePhaseRegistry(assembly.context.phases) };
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
  phaseRegistry: PhaseRegistry;
  messages: readonly Message[];
  agentId: AgentId;
  runId: RunId;
  prefix?: ResolvedAgentContext;
  controlPhase?: string;
  phaseId?: string;
}): { context: AgentContext; tools: readonly DurableTool[] } {
  const prefixContext = input.prefix ?? input.assembly.context;
  const combinedTools = input.prefix
    ? combineTurnTools(prefixContext.tools, input.assembly.context.tools)
    : [...input.assembly.context.tools];
  const executionContext = projectModelContext({
    context: {
      ...input.assembly.context,
      systemPrompt: prefixContext.systemPrompt,
      tools: combinedTools,
      phases: input.phaseRegistry,
    },
    messages: input.messages,
    agentId: input.agentId,
    runId: input.runId,
  });
  if (input.prefix) {
    executionContext.prefix = {
      systemPrompt: prefixContext.systemPrompt,
      tools: [...prefixContext.tools],
      skills: [...prefixContext.skills],
      phases: normalizePhaseRegistry(prefixContext.phases),
    };
  }
  const targetPhase = input.phaseId ?? input.controlPhase;
  if (targetPhase !== undefined) {
    executionContext.phases = {
      ...executionContext.phases!,
      entryPhaseId: targetPhase,
    };
  }
  return { context: executionContext, tools: combinedTools };
}

type ExecuteConfiguredOnceInput = Omit<
  OneShotExecutionInput,
  "canonicalMessages" | "context" | "model" | "generation" | "stream" | "beforeToolCall" | "afterToolCall" | "beforePhase" | "afterPhase" | "beforePrompt"
> & Readonly<{
  snapshot: ConfigurationSnapshot;
  assembly: ExtensionAssembly;
  context: AgentContext;
  model: ModelRef;
  stream: StreamFn;
  input: UserInput;
  afterPhase?: OneShotExecutionInput["afterPhase"];
}>;

async function executeConfiguredOnce(input: ExecuteConfiguredOnceInput): Promise<OneShotExecutionResult> {
  const {
    snapshot,
    assembly,
    input: userInput,
    model,
    stream,
    afterPhase,
    ...executionInput
  } = input;
  const generation = resolveTurnGeneration(snapshot.generation, userInput);
  const resolvedAfterPhase = afterPhase ?? assembly.afterPhase;
  const { messages: canonicalMessages, ...context } = input.context;
  return executeOnce({
    ...executionInput,
    canonicalMessages,
    context,
    onContext: assembly.setContext,
    model,
    stream,
    ...(generation === undefined ? {} : { generation }),
    ...(assembly.beforeToolCall === undefined ? {} : { beforeToolCall: assembly.beforeToolCall }),
    ...(assembly.afterToolCall === undefined ? {} : { afterToolCall: assembly.afterToolCall }),
    ...(assembly.beforePhase === undefined ? {} : { beforePhase: assembly.beforePhase }),
    ...(resolvedAfterPhase === undefined ? {} : { afterPhase: resolvedAfterPhase }),
    ...(assembly.beforePrompt === undefined ? {} : { beforePrompt: assembly.beforePrompt }),
  });
}

function abortReason(signal?: AbortSignal): unknown {
  return signal?.reason !== undefined ? signal.reason : abortError("Ephemeral run aborted.");
}

function failureOutcome(message: string, status: "failed" | "cancelled"): Readonly<Record<string, unknown>> {
  return { id: createId("out"), status, message };
}

function projectEphemeralToolMessage(
  message: AgentMessage,
  agentId: AgentId,
  runId: RunId,
  sequenceWithinRun: number,
): ToolMessage {
  const blocks = Array.isArray(message.content) ? message.content : [];
  const content: ToolResultBlock[] = [];
  for (const part of blocks) {
    if (part.type !== "tool_result") continue;
    const providerToolCallId = typeof part.toolUseId === "string" ? part.toolUseId : "";
    const text = typeof part.content === "string" ? part.content : JSON.stringify(part.content) ?? "null";
    let result: ToolResult = part.isError
      ? { ok: false, content: text, error: text }
      : { ok: true, content: text };
    try {
      const parsed = JSON.parse(text) as {
        ok?: unknown;
        content?: unknown;
        error?: unknown;
        toolCallId?: unknown;
        toolName?: unknown;
      };
      if (
        parsed
        && typeof parsed === "object"
        && !Array.isArray(parsed)
        && parsed.toolCallId === providerToolCallId
        && typeof parsed.toolName === "string"
        && typeof parsed.ok === "boolean"
        && parsed.ok === !part.isError
        && "content" in parsed
      ) {
        result = parsed.ok
          ? { ok: true, content: parsed.content as JsonValue }
          : {
              ok: false,
              content: parsed.content as JsonValue,
              error: typeof parsed.error === "string" ? parsed.error : text,
            };
      }
    } catch {
      // Tool content is not required to be JSON.
    }
    content.push({
      type: "tool_result",
      toolCallId: providerToolCallId as ToolCallId,
      ...(providerToolCallId ? { providerToolCallId } : {}),
      result,
    });
  }
  if (content.length === 0) {
    content.push({
      type: "tool_result",
      toolCallId: "" as ToolCallId,
      result: { ok: false, content: null, error: "Missing tool result." },
    });
  }
  const [first, ...rest] = content;
  return {
    id: message.id as MessageId,
    agentId,
    runId,
    role: "tool",
    content: [first!, ...rest],
    ...(message.metadata ? { metadata: message.metadata as never } : {}),
    sequenceWithinRun,
    createdAt: message.createdAt,
  };
}

function projectEphemeralMessage(
  message: AgentMessage,
  agentId: AgentId,
  runId: RunId,
  sequenceWithinRun: number,
): Message | undefined {
  if (message.role === "assistant") {
    return projectAssistantMessage(message, agentId, runId, sequenceWithinRun);
  }
  if (message.role === "tool") {
    return projectEphemeralToolMessage(message, agentId, runId, sequenceWithinRun);
  }
  if (message.role === "user") {
    return {
      id: message.id as MessageId,
      agentId,
      runId,
      role: "user",
      content: message.content as never,
      ...(message.metadata ? { metadata: message.metadata as never } : {}),
      sequenceWithinRun,
      createdAt: message.createdAt,
    };
  }
  return undefined;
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

export async function startEphemeralRun(
  host: EphemeralRunHost,
  config: AgentConfiguration | ConfigurationSnapshot,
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
  if (options.metadata !== undefined) {
    assertMetadata(options.metadata, "metadata");
  }
  if (options.signal?.aborted) throw abortReason(options.signal);
  if (options.signal != null && typeof options.signal.addEventListener !== "function") {
    throw new TypeError("options.signal must be an AbortSignal");
  }

  const normalizedInput = normalizeUserInput(input);
  const snapshot = isConfigurationSnapshot(config) ? config : resolveConfigurationSnapshot(host.resources, config);
  const agentId = options.agentId ?? (createId("agent") as AgentId);
  const runId = createId("run") as RunId;
  const executionId = createId("exec") as ExecutionId;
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

  const nextCursor = (): EventCursor => `ephemeral:${runId}:${++eventSequence}` as EventCursor;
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

  const emitDurableLike = <T extends Record<string, unknown>>(payload: T): void => {
    const cursor = nextCursor();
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
      ...(options.metadata === undefined ? {} : { metadata: options.metadata }),
      ...(options.scope === undefined ? {} : { scope: options.scope }),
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
      return {
        ...base,
        state: "completed",
        outcome: terminalBoundary.outcome,
        ...(terminalBoundary.output === undefined ? {} : { output: terminalBoundary.output }),
      };
    }
    if (terminalBoundary?.type === "failed") {
      return { ...base, state: "failed", failure: terminalBoundary.failure };
    }
    if (terminalBoundary?.type === "cancelled") {
      return {
        ...base,
        state: "cancelled",
        ...(terminalBoundary.reason === undefined ? {} : { reason: terminalBoundary.reason }),
      };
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
      ...(snapshot.additionalContexts.length > 0 ? { contexts: snapshot.additionalContexts } : {}),
      sequenceWithinRun: 0,
      createdAt,
    });
  }
  const initialHistory = [...messages];

  emitDurableLike({ kind: "run_state_changed", from: null, to: "running" });

  let callerCancelled = false;
  let cancelReason: string | undefined;
  let timeoutError: Error | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cleanupController: (() => void) | undefined;
  let callerAbortListenerAttached = false;
  let started = false;
  let endOutcome: unknown;
  let archiveDir: string | undefined;

  const onCallerAbort = () => {
    if (!controller.signal.aborted) controller.abort(abortReason(options.signal));
  };

  if (options.signal != null) {
    options.signal.addEventListener("abort", onCallerAbort, { once: true });
    callerAbortListenerAttached = true;
  }
  cleanupController = host.registerController(controller);
  if (options.timeoutMs !== undefined) {
    timer = setTimeout(() => {
      if (controller.signal.aborted) return;
      timeoutError = new Error(`Ephemeral run timed out after ${options.timeoutMs}ms.`);
      timeoutError.name = "TimeoutError";
      controller.abort(timeoutError);
    }, options.timeoutMs);
  }

  const runBackground = async (): Promise<void> => {
    let finalBoundary: RunBoundary | undefined;
    try {
      if (host.isClosed()) throw new RuntimeError("runtime_closed", null);
      archiveDir = ephemeralArchiveDir(runId);
      let resolvedModelStream: Readonly<{ model: ModelRef; stream: StreamFn }> | undefined;
      if (!snapshot.stream && host.resolveModelStream) {
        const modelResolution = await host.resolveModelStream({
          agentId,
          ...(options.metadata === undefined ? {} : { agentMetadata: options.metadata }),
          runId,
          snapshot,
          ephemeral: true,
          signal: controller.signal,
        });
        if (modelResolution?.kind === "unavailable") {
          throw new RuntimeError("configuration_unavailable", {
            agentId,
            runId,
            retryable: false,
            reason: modelResolution.reason,
          });
        }
        if (modelResolution?.kind === "deferred") {
          throw new RuntimeError("configuration_unavailable", {
            agentId,
            runId,
            retryable: true,
            reason: `Model stream resolution deferred${modelResolution.retryAfterMs === undefined ? "" : ` for ${modelResolution.retryAfterMs}ms`}.`,
          });
        }
        if (modelResolution?.kind === "available") {
          resolvedModelStream = { model: modelResolution.model, stream: modelResolution.stream };
        }
      }
      const { assembly, phaseRegistry } = assembleExecution(snapshot, host.resources.extensionRunner, {
        toolArchiveDir: archiveDir,
        ...(options.scope === undefined ? {} : { scope: options.scope }),
      });
      let initialPhasePayload = options.phasePayload;
      if (initialPhasePayload !== undefined) {
        const entryPhaseId = phaseRegistry.entryPhaseId;
        const phase = entryPhaseId ? assembly.context.phases?.phases.get(entryPhaseId) : undefined;
        initialPhasePayload = preparePhasePayload(phase?.input, initialPhasePayload);
      }
      const { context } = buildExecutionModelContext({
        assembly,
        phaseRegistry,
        messages: initialHistory,
        agentId,
        runId,
      });
      const { model, stream } = resolvedModelStream ?? await resolveSnapshotStream(snapshot);
      if (controller.signal.aborted) throw controller.signal.reason ?? abortReason();
      if (host.isClosed()) throw new RuntimeError("runtime_closed", null);

      const turn = typeof input === "object" && input !== null && !Array.isArray(input)
        ? input as JsonObject
        : {};
      await host.resources.extensionRunner.emitRunStart({
        runId,
        agentId,
        metadata: (options.metadata ?? {}) as Readonly<Record<string, unknown>>,
        turn,
      });
      started = true;

      const executionPromise = executeConfiguredOnce({
        snapshot,
        assembly,
        model,
        stream,
        context,
        execution: {
          agentId,
          runId,
          executionId,
          input: typeof normalizedInput === "string" ? normalizedInput : normalizedInput.content,
          ...(options.metadata === undefined ? {} : { runMetadata: options.metadata }),
          ...(options.scope === undefined ? {} : { scope: options.scope }),
          ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        },
        input: normalizedInput,
        ...(snapshot.maxAttempts === undefined ? {} : { maxAttempts: snapshot.maxAttempts }),
        ...(initialPhasePayload === undefined ? {} : { initialPhasePayload }),
        ...(options.entryPhases === undefined ? {} : { entryPhases: options.entryPhases }),
        signal: controller.signal,
        onMessage: async (message) => {
          const projected = projectEphemeralMessage(message, agentId, runId, messages.length);
          if (projected) commitMessage(projected);
        },
        onMessageDelta: (event) => {
          if (controller.signal.aborted) return;
          pushEvent({
            kind: "message_delta",
            durability: "transient",
            runId,
            executionId,
            messageId: event.messageId as MessageId,
            offset: event.offset,
            text: event.text,
          });
        },
        onThinkingDelta: (event) => {
          if (controller.signal.aborted) return;
          pushEvent({
            kind: "thinking_delta",
            durability: "transient",
            runId,
            executionId,
            messageId: event.messageId as MessageId,
            blockIndex: event.blockIndex,
            offset: event.offset,
            text: event.text,
          });
        },
        onToolCallDelta: (event) => {
          if (controller.signal.aborted) return;
          pushEvent({
            kind: "tool_call_delta",
            durability: "transient",
            runId,
            executionId,
            messageId: event.messageId as MessageId,
            providerToolCallId: event.providerToolCallId,
            toolName: event.toolName,
            arguments: event.arguments,
            args: event.args,
          });
        },
        onModelRetry: (event) => {
          if (controller.signal.aborted) return;
          pushEvent({
            kind: "model_retry",
            durability: "transient",
            runId,
            executionId,
            attempt: event.attempt,
            maxRetries: event.maxRetries,
            delayMs: event.delayMs,
            error: event.error,
          });
        },
        onPhaseStatus: (phaseId, status) => {
          if (controller.signal.aborted) return;
          pushEvent({
            kind: "phase_status",
            durability: "transient",
            runId,
            executionId,
            phaseId,
            status,
          });
        },
        onToolReport: (event) => {
          if (controller.signal.aborted) return;
          pushEvent({
            kind: "tool_state_changed",
            durability: "transient",
            runId,
            executionId,
            transition: { from: null, to: event.update.status ?? "in_progress" },
            toolCall: event.update,
            external: true,
            ...(event.contentIndex === undefined ? {} : { contentIndex: event.contentIndex }),
          });
        },
      });
      void executionPromise.catch(() => undefined);
      const result = await withAbort(executionPromise, controller.signal);
      if (controller.signal.aborted) throw controller.signal.reason ?? abortReason();
      if (result.type === "input_required") {
        const message = "Ephemeral run cannot suspend for input_required; use a durable Run instead.";
        const failure: RunFailure = { code: "execution_failed", message };
        endOutcome = failureOutcome(message, "failed");
        finalBoundary = { type: "failed", failure };
        return;
      }
      if (result.type === "failed") {
        const error = result.error instanceof Error ? result.error : new Error(String(result.error));
        const failure: RunFailure = { code: "execution_failed", message: error.message };
        endOutcome = failureOutcome(error.message, "failed");
        finalBoundary = { type: "failed", failure };
        return;
      }
      for (const message of result.messages.slice(initialHistory.length)) {
        const projected = projectEphemeralMessage(message, agentId, runId, messages.length);
        if (projected) commitMessage(projected);
      }
      const usage = computeRunUsage(messages);
      endOutcome = result.outcome;
      finalBoundary = {
        type: "completed",
        outcome: result.outcome,
        ...(lastOutput === undefined ? {} : { output: lastOutput }),
        ...(usage === undefined ? {} : { usage }),
      };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      if (timeoutError !== undefined && options.timeoutMs !== undefined) {
        const failure: RunFailure = {
          code: "timeout",
          message: timeoutError.message,
          timeoutMs: options.timeoutMs,
        };
        endOutcome = failureOutcome(timeoutError.message, "failed");
        finalBoundary = { type: "failed", failure };
      } else if (callerCancelled || controller.signal.aborted) {
        const reason = cancelReason
          ?? (controller.signal.reason instanceof Error ? controller.signal.reason.message : errorMessage);
        endOutcome = failureOutcome(reason, "cancelled");
        finalBoundary = { type: "cancelled", reason };
      } else if (error instanceof RuntimeError && error.code === "configuration_unavailable") {
        const message = typeof error.details?.reason === "string" && error.details.reason.length > 0
          ? error.details.reason
          : error.message;
        const failure: RunFailure = { code: "configuration_unavailable", message };
        endOutcome = failureOutcome(message, "failed");
        finalBoundary = { type: "failed", failure };
      } else {
        const failure: RunFailure = { code: "execution_failed", message: errorMessage };
        endOutcome = failureOutcome(errorMessage, "failed");
        finalBoundary = { type: "failed", failure };
      }
    } finally {
      // Invariant: ALL cleanup MUST finish strictly BEFORE wait() resolves or observe() closes.
      if (timer !== undefined) clearTimeout(timer);
      if (callerAbortListenerAttached) options.signal?.removeEventListener?.("abort", onCallerAbort);
      cleanupController?.();
      if (started) {
        await host.resources.extensionRunner.emitRunEnd({ runId, agentId, outcome: endOutcome }).catch(() => undefined);
      }
      host.resources.extensionRunner.dropRunState(runId);
      if (archiveDir) {
        await rm(archiveDir, { recursive: true, force: true }).catch(() => undefined);
      }

      const settledBoundary: RunBoundary = finalBoundary ?? {
        type: "failed",
        failure: { code: "execution_failed", message: "Ephemeral run ended unexpectedly." },
      };
      revision += 1;
      updatedAt = createTimestamp();
      terminalBoundary = settledBoundary;
      if (settledBoundary.type === "completed") {
        emitDurableLike({
          kind: "run_state_changed",
          from: "running",
          to: "completed",
          outcome: settledBoundary.outcome,
          ...(settledBoundary.output === undefined ? {} : { output: settledBoundary.output }),
        });
      } else if (settledBoundary.type === "failed") {
        emitDurableLike({
          kind: "run_state_changed",
          from: "running",
          to: "failed",
          failure: settledBoundary.failure,
        });
      } else if (settledBoundary.type === "cancelled") {
        emitDurableLike({
          kind: "run_state_changed",
          from: "running",
          to: "cancelled",
          ...(settledBoundary.reason === undefined ? {} : { reason: settledBoundary.reason }),
        });
      }
      terminalEmitted = true;
      notifyWaiters();
      doneDeferred.resolve(settledBoundary);
    }
  };

  const backgroundTask = runBackground();
  const cleanupTask = host.registerTask(backgroundTask);
  void backgroundTask.finally(cleanupTask);

  const waitForChange = (signal?: AbortSignal): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(abortError());
        return;
      }
      const wake = () => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = () => {
        waiters.delete(wake);
        reject(abortError());
      };
      waiters.add(wake);
      signal?.addEventListener("abort", onAbort, { once: true });
    });

  return {
    id: runId,
    async snapshot(): Promise<RunSnapshot> {
      return structuredClone(buildSnapshot());
    },
    async messages(): Promise<readonly Message[]> {
      return structuredClone(messages);
    },
    async *observe(observeOptions?: { after?: EventCursor; signal?: AbortSignal }): AsyncIterable<RunEvent> {
      if (observeOptions?.after !== undefined) {
        throw new TypeError("Ephemeral runs do not support durable observe cursors (options.after).");
      }
      let index = 0;
      while (true) {
        if (index < eventLog.length) {
          yield structuredClone(eventLog[index++]!);
          continue;
        }
        if (terminalEmitted) return;
        if (observeOptions?.signal?.aborted) throw abortError();
        await waitForChange(observeOptions?.signal);
      }
    },
    async wait(waitOptions?: { signal?: AbortSignal }): Promise<RunBoundary> {
      if (waitOptions?.signal?.aborted) throw abortError();
      if (!waitOptions?.signal) return structuredClone(await doneDeferred.promise);
      return structuredClone(await withAbort(doneDeferred.promise, waitOptions.signal));
    },
    async respondInteraction(interactionInput: {
      interactionId: string;
      input?: JsonValue;
      cancel?: boolean;
      metadata?: JsonObject;
    }): Promise<void> {
      throw new RuntimeError("input_request_conflict", {
        runId,
        interactionId: interactionInput.interactionId,
        reason: "not_found",
      });
    },
    async cancel(reason?: string): Promise<RunBoundary> {
      if (terminalEmitted && terminalBoundary) return structuredClone(terminalBoundary);
      callerCancelled = true;
      cancelReason = reason ?? "Agent run stopped.";
      if (!controller.signal.aborted) {
        controller.abort(abortError(cancelReason));
      }
      return structuredClone(await doneDeferred.promise);
    },
  };
}

async function prefixAssemblyFor(
  host: DurableRunExecutorHost,
  input: Readonly<{
    messages: readonly Message[];
    agent: AgentRecord;
    turnToken: ConfigToken;
    scope: ScopeRef | undefined;
  }>,
): Promise<ExtensionAssembly | undefined> {
  const prefix = prefixContextConfiguration(input.messages);
  if (prefix === undefined || prefix.token === input.turnToken) return undefined;
  return (await host.configurationAssemblyFor(input.agent, prefix.token, input.scope))?.assembly;
}

export async function resolveContextWindowForConfig(config: ConfigurationSnapshot): Promise<number> {
  if ("contextWindow" in config.model && typeof config.model.contextWindow === "number") {
    return config.model.contextWindow;
  }
  return 128_000;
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
  return typeof instructions === "string" && instructions.trim().length > 0
    ? instructions.trim()
    : undefined;
}

function isCompactionOutcome(payload: unknown): boolean {
  return typeof payload === "object"
    && payload !== null
    && "kind" in payload
    && (payload as { kind?: unknown }).kind === "context_compaction";
}

export function controlRunPhase(run: RunRecord): string | undefined {
  const rowan = run.metadata?.rowan;
  if (typeof rowan !== "object" || rowan === null) return undefined;
  if ((rowan as { kind?: unknown }).kind !== "phase") return undefined;
  const phase = (rowan as { phase?: unknown }).phase;
  return typeof phase === "string" && phase.length > 0 ? phase : undefined;
}

function controlRunPayload(run: RunRecord): JsonValue | undefined {
  const rowan = run.metadata?.rowan;
  if (typeof rowan !== "object" || rowan === null) return undefined;
  if ((rowan as { kind?: unknown }).kind !== "phase") return undefined;
  return (rowan as { payload?: JsonValue }).payload;
}

export function isYieldingControlPhaseRun(run: RunRecord): boolean {
  const rowan = run.metadata?.rowan;
  return typeof rowan === "object"
    && rowan !== null
    && (rowan as { kind?: unknown }).kind === "phase"
    && (rowan as { yieldToInput?: unknown }).yieldToInput === true;
}

export function isCompactControlRun(run: RunRecord): boolean {
  return controlRunPhase(run) === COMPACT_PHASE_ID;
}

async function cancelQueuedBeforeClaim(host: DurableRunExecutorHost, run: RunRecord): Promise<void> {
  await host.owned.cancelRun({
    runId: run.id,
    expectedRevision: run.revision,
    reason: host.cancellationReasons.get(run.id) ?? "Agent run stopped.",
  }).catch((error) => {
    if (!(error instanceof RuntimeError) || !["run_state_conflict", "runtime_ownership_lost", "run_not_found"].includes(error.code)) {
      throw error;
    }
  });
}

function promptMessage(run: RunRecord, prompt: string, sequence: number): AssistantMessage {
  return { id: createId("msg") as MessageId, agentId: run.agentId, runId: run.id, role: "assistant", content: prompt, sequenceWithinRun: sequence, createdAt: new Date().toISOString() };
}

function latestAssistant(
  run: RunRecord,
  messages: readonly AgentMessage[],
  historyLength: number,
  interrupted = false,
): AssistantMessage | undefined {
  const message = [...messages.slice(historyLength)].reverse().find((candidate) => candidate.role === "assistant");
  if (!message) return undefined;
  return projectAssistantMessage(message, run.agentId, run.id, historyLength, { interrupted });
}

function hasVisibleAssistantText(message: AssistantMessage): boolean {
  return typeof message.content === "string"
    ? message.content.length > 0
    : message.content.some((part) => part.type === "text" && part.text.length > 0);
}

export async function executeDurableRun(
  host: DurableRunExecutorHost,
  run: RunRecord,
): Promise<void> {
  let claim: RunClaim | undefined;
  let executionRevision = run.revision;
  let toolQueue = Promise.resolve();
  try {
    const agent = await host.requireAgent(run.agentId);
    let token = run.pinnedConfigToken ?? agent.currentConfigToken;
    if (!token) {
      await host.failQueued(run, "Agent has no Config Token.");
      return;
    }
    let resolution;
    try {
      resolution = await host.commands.resolve({ agent, token });
    } catch (error) {
      await host.failQueued(run, error instanceof Error ? error.message : "Config Provider failed.");
      return;
    }
    if (resolution.kind === "deferred") {
      setTimeout(() => void host.pump(), Math.min(1_000, Math.max(0, resolution.retryAfterMs ?? DEFAULT_POLL_MS)));
      return;
    }
    if (resolution.kind === "unavailable") {
      await host.failQueued(run, resolution.reason);
      return;
    }
    let resolvedConfig = resolution.config;
    if (!isConfigurationSnapshot(resolvedConfig)) {
      try {
        const snapshot = host.resolveConfig(resolvedConfig);
        token = await host.commands.ensureSnapshotForDigest({
          agent,
          config: snapshot,
          operationId: `run-snapshot:${run.id}`,
        });
        resolvedConfig = snapshot;
      } catch (error) {
        await host.failQueued(run, error instanceof Error ? error.message : "Configuration Snapshot failed.");
        return;
      }
    }
    const config = host.resolveConfig(resolvedConfig);
    let resolvedModelStream: Readonly<{ model: ModelRef; stream: StreamFn }> | undefined;
    let resolvedContextWindow: number | undefined;
    if (!config.stream && host.resolveModelStream) {
      const preparationController = new AbortController();
      const unregisterPreparation = host.registerPreparationController(run.id, preparationController);
      if (host.isClosed() || host.cancellationRequested.has(run.id)) {
        preparationController.abort();
      }
      try {
        const modelResolution = await host.resolveModelStream({
          agentId: agent.id,
          ...(agent.metadata === undefined ? {} : { agentMetadata: agent.metadata }),
          runId: run.id,
          snapshot: config,
          ephemeral: false,
          signal: preparationController.signal,
        });
        if (host.isClosed() || host.cancellationRequested.has(run.id)) {
          if (host.cancellationRequested.has(run.id) && !host.isClosed()) {
            await cancelQueuedBeforeClaim(host, run);
          }
          return;
        }
        if (modelResolution?.kind === "unavailable") {
          await host.failQueued(run, modelResolution.reason);
          return;
        }
        if (modelResolution?.kind === "deferred") {
          const retryAfterMs = Math.min(2_147_483_647, Math.max(0, modelResolution.retryAfterMs ?? DEFAULT_POLL_MS));
          setTimeout(() => void host.pump(), retryAfterMs);
          return;
        }
        if (modelResolution?.kind === "available") {
          resolvedModelStream = { model: modelResolution.model, stream: modelResolution.stream };
          resolvedContextWindow = modelResolution.contextWindow;
        }
      } catch (error) {
        if (host.isClosed() || host.cancellationRequested.has(run.id)) {
          if (host.cancellationRequested.has(run.id) && !host.isClosed()) {
            await cancelQueuedBeforeClaim(host, run);
          }
          return;
        }
        await host.failQueued(run, error instanceof Error ? error.message : "Model stream resolution failed.");
        return;
      } finally {
        unregisterPreparation();
      }
    }
    const controlPhase = controlRunPhase(run);
    const controlPayload = controlRunPayload(run);
    if (!controlPhase
      && config.resources.phases?.phases.has(COMPACT_PHASE_ID)
      && !host.autoCompactionRuns.has(run.id)) {
      const contextWindow = resolvedContextWindow ?? await resolveContextWindowForConfig(config);
      const status = await host.owned.contextStatus(run.agentId, contextWindow);
      const inputTokens = estimateRunInputTokens(run.input);
      if (status.thresholdTokens > 0 && status.tokens + inputTokens >= status.thresholdTokens) {
        host.autoCompactionRuns.add(run.id);
        await host.owned.createRun({
          agentId: run.agentId,
          input: "",
          metadata: {
            rowan: {
              kind: "phase",
              phase: "compact",
              payload: {
                trigger: "auto",
                sourceRunId: String(run.id),
              },
            },
          },
          idempotencyKey: `auto-compact:${run.id}`,
        });
        return;
      }
    }
    const archiveDir = host.archiveDirFor(run.agentId);
    const assembly = assembleRegisteredExtensions(config, host.resources.extensionRunner, {
      ...(archiveDir === undefined ? {} : { toolArchiveDir: archiveDir }),
      ...(run.scope === undefined ? {} : { scope: run.scope }),
    });
    const turnView = configurationView(assembly.context);
    let configuration: import("../runtime-events").ContextConfiguration | undefined;
    if ((!controlPhase || hasUserInput(run.input)) && !run.checkpoint && !run.initialMessageId) {
      const previousMessages = await host.owned.contextMessages(run.agentId);
      configuration = await decideContextConfiguration({
        messages: previousMessages,
        token,
        view: turnView,
        resolveView: async (configToken) =>
          (await host.configurationAssemblyFor(agent, configToken, run.scope))?.view,
      });
    }
    const executionId = createId("exec") as ExecutionId;
    claim = await host.owned.claimRun({
      runId: run.id,
      expectedRevision: run.revision,
      executionId,
      configToken: token,
      ...(configuration === undefined ? {} : { configuration }),
      ...(config.additionalContexts && config.additionalContexts.length > 0
        ? { additionalContexts: config.additionalContexts }
        : {}),
    });
    executionRevision = claim.run.revision;
    const controller = new AbortController();
    host.executions.set(run.id, {
      controller,
      executionId,
      onRevision: (revision) => { if (revision > executionRevision) executionRevision = revision; },
      reservedToolCalls: new Set(),
      startedToolCalls: new Set(),
      providerToolCalls: new Map(),
    });
    if (host.cancellationRequested.has(run.id)) controller.abort();
    if (!host.startedRuns.has(run.id)) {
      host.startedRuns.add(run.id);
      const turn: JsonObject =
        typeof run.input === "object" && run.input !== null && !Array.isArray(run.input)
          ? (run.input as JsonObject)
          : {};
      await host.resources.extensionRunner.emitRunStart({
        runId: run.id,
        agentId: run.agentId,
        metadata: (run.metadata ?? {}) as Readonly<Record<string, unknown>>,
        turn,
      });
    }
    toolQueue = Promise.resolve();
    const { model, stream } = resolvedModelStream ?? await resolveSnapshotStream(config);
    const phaseRegistry = normalizePhaseRegistry(assembly.context.phases);
    if (controlPhase && !phaseRegistry.phases.has(controlPhase)) {
      const failure: RunFailure = {
        code: "execution_failed",
        message: `Phase "${controlPhase}" not found in Configuration Snapshot.`,
      };
      const committed = await host.owned.commitOutcome({
        runId: run.id,
        execution: claim.execution,
        expectedRevision: executionRevision,
        failure,
      });
      host.transientEvents.clear(run.id, claim.execution.executionId);
      await host.handleRunEnd(run.id, run.agentId, {
        id: createId("out"),
        status: "failed",
        message: failure.message,
        error: committed.failure ?? failure,
      });
      return;
    }
    let modelMessages = await host.owned.contextMessages(run.agentId);
    const turnDigest = configurationDigest(turnView);
    let executionTools: ExecutionToolConfig = {
      tools: assembly.context.tools,
      beforeToolCall: assembly.beforeToolCall,
      afterToolCall: assembly.afterToolCall,
    };
    const buildExecutionContext = async (messages: readonly Message[], phaseId?: string) => {
      const prefix = await prefixAssemblyFor(host, {
        messages,
        agent,
        turnToken: claim!.run.pinnedConfigToken ?? token,
        scope: run.scope,
      });
      const built = buildExecutionModelContext({
        assembly,
        phaseRegistry,
        messages,
        agentId: run.agentId,
        runId: run.id,
        ...(prefix?.context === undefined ? {} : { prefix: prefix.context }),
        ...(controlPhase === undefined ? {} : { controlPhase }),
        ...(phaseId === undefined ? {} : { phaseId }),
      });
      executionTools = {
        tools: built.tools,
        beforeToolCall: assembly.beforeToolCall,
        afterToolCall: assembly.afterToolCall,
      };
      return built.context;
    };
    let executionContext = await buildExecutionContext(modelMessages);
    let phaseVisit = (await host.owned.listEvents())
      .filter((event) => event.runId === run.id && event.kind === "phase_entered").length;
    const executeModel = (context: Awaited<ReturnType<typeof buildExecutionContext>>) => executeConfiguredOnce({
      snapshot: config,
      assembly,
      model,
      stream,
      context,
      execution: {
        agentId: run.agentId,
        runId: run.id,
        executionId: claim!.execution.executionId,
        input: typeof run.input === "string" ? run.input : run.input.content,
        ...(agent.metadata === undefined ? {} : { agentMetadata: agent.metadata }),
        ...(run.metadata === undefined ? {} : { runMetadata: run.metadata }),
        ...(run.scope === undefined ? {} : { scope: run.scope }),
        ...(run.cwd === undefined ? {} : { cwd: run.cwd }),
      },
      input: run.input,
      maxAttempts: config.maxAttempts,
      checkpoint: claim!.run.checkpoint,
      ...(claim!.run.phasePayload !== undefined || controlPayload !== undefined
        ? { initialPhasePayload: claim!.run.phasePayload ?? controlPayload }
        : {}),
      ...(claim!.run.entryPhases === undefined ? {} : { entryPhases: claim!.run.entryPhases }),
      interactionAnswers: claim!.run.interactionAnswers,
      signal: controller.signal,
      afterPhase: async (phaseId, output) => {
        const extAfter = assembly.afterPhase ? await assembly.afterPhase(phaseId, output) : {};
        const effectiveOutput = extAfter.output ?? output;
        if (
          !extAfter.abort
          && (phaseId === COMPACT_PHASE_ID || isCompactionOutcome(effectiveOutput.payload))
        ) {
          const active = host.executions.get(run.id);
          if (
            active?.executionId === claim!.execution.executionId
            && !host.cancellationRequested.has(run.id)
            && !controller.signal.aborted
          ) {
            const summary = compactSummary(effectiveOutput.payload);
            const instructions = compactOutputInstructions(effectiveOutput.payload);
            if (summary) {
              const covered = claim!.history.at(-1);
              const record: ContextCompactionRecord = {
                id: createId("compact"),
                agentId: run.agentId,
                summary,
                ...(covered ? { coveredThrough: { messageId: covered.id, sequence: covered.sequenceWithinRun } } : {}),
                ...(instructions ? { instructions } : {}),
                ...(claim!.run.pinnedConfigToken === undefined
                  ? {}
                  : { configuration: { token: claim!.run.pinnedConfigToken, digest: turnDigest } }),
                createdAt: new Date().toISOString(),
              };
              await host.owned.commitContextCompaction(record);
            }
          }
        }
        return extAfter;
      },
      onPhaseEntered: async (phaseId) => {
        const active = host.executions.get(run.id);
        if (active?.executionId !== claim!.execution.executionId) return;
        const entered = await host.owned.commitPhaseEntered({
          runId: run.id,
          execution: claim!.execution,
          expectedRevision: executionRevision,
          phaseId,
          visit: ++phaseVisit,
        });
        executionRevision = entered.revision;
      },
      onPhaseStatus: (phaseId, status) => {
        const active = host.executions.get(run.id);
        if (active?.executionId !== claim!.execution.executionId) return;
        host.transientEvents.publish({
          kind: "phase_status",
          durability: "transient",
          runId: run.id,
          executionId: claim!.execution.executionId,
          phaseId,
          status,
        });
      },
      onParallelPhaseOutput: (message, invocation) => {
        // Serialised with Tool commits: concurrent Phases share one execution revision.
        const task = toolQueue.then(async () => {
          const active = host.executions.get(run.id);
          if (
            host.isClosed()
            || controller.signal.aborted
            || active?.executionId !== claim!.execution.executionId
          ) return;
          const projected = projectAssistantMessage(message, run.agentId, run.id, 0);
          const committed = await host.owned.commitPhaseOutput({
            runId: run.id,
            execution: claim!.execution,
            expectedRevision: executionRevision,
            message: {
              ...projected,
              metadata: {
                ...projected.metadata,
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
        });
        toolQueue = task.then(() => undefined, () => undefined);
        return task;
      },
      onMessageDelta: (event) => {
        const active = host.executions.get(run.id);
        if (
          host.isClosed()
          || controller.signal.aborted
          || active?.executionId !== claim!.execution.executionId
        ) return;
        host.transientEvents.publish({
          kind: "message_delta",
          durability: "transient",
          runId: run.id,
          executionId: claim!.execution.executionId,
          messageId: event.messageId as MessageId,
          offset: event.offset,
          text: event.text,
        });
      },
      onThinkingDelta: (event) => {
        const active = host.executions.get(run.id);
        if (
          host.isClosed()
          || controller.signal.aborted
          || active?.executionId !== claim!.execution.executionId
        ) return;
        host.transientEvents.publish({
          kind: "thinking_delta",
          durability: "transient",
          runId: run.id,
          executionId: claim!.execution.executionId,
          messageId: event.messageId as MessageId,
          blockIndex: event.blockIndex,
          offset: event.offset,
          text: event.text,
        });
      },
      onToolCallDelta: (event) => {
        const active = host.executions.get(run.id);
        if (
          host.isClosed()
          || controller.signal.aborted
          || active?.executionId !== claim!.execution.executionId
        ) return;
        host.transientEvents.publish({
          kind: "tool_call_delta",
          durability: "transient",
          runId: run.id,
          executionId: claim!.execution.executionId,
          messageId: event.messageId as MessageId,
          providerToolCallId: event.providerToolCallId,
          toolName: event.toolName,
          arguments: event.arguments,
          args: event.args,
        });
      },
      onModelRetry: (event) => {
        const active = host.executions.get(run.id);
        if (
          host.isClosed()
          || controller.signal.aborted
          || active?.executionId !== claim!.execution.executionId
        ) return;
        host.transientEvents.publish({
          kind: "model_retry",
          durability: "transient",
          runId: run.id,
          executionId: claim!.execution.executionId,
          attempt: event.attempt,
          maxRetries: event.maxRetries,
          delayMs: event.delayMs,
          error: event.error,
        });
      },
      onToolReport: (event) => {
        const active = host.executions.get(run.id);
        if (
          host.isClosed()
          || controller.signal.aborted
          || active?.executionId !== claim!.execution.executionId
        ) return;
        host.transientEvents.publish({
          kind: "tool_state_changed",
          durability: "transient",
          runId: event.runId,
          executionId: claim!.execution.executionId,
          transition: { from: null, to: event.update.status ?? "in_progress" },
          toolCall: event.update,
          external: true,
          ...(event.contentIndex === undefined ? {} : { contentIndex: event.contentIndex }),
        });
        const task = toolQueue.then(async () => {
          const active = host.executions.get(run.id);
          if (
            host.isClosed()
            || controller.signal.aborted
            || active?.executionId !== claim!.execution.executionId
          ) return;
          const recorded = await host.owned.recordToolCall({
            runId: run.id,
            execution: claim!.execution,
            update: event.update,
            external: true,
            ...(event.contentIndex === undefined ? {} : { contentIndex: event.contentIndex }),
          });
          executionRevision = recorded.runRevision;
        });
        toolQueue = task.then(() => undefined, () => undefined);
      },
      retryDelayMs: host.retryDelayMs,
      onContext: assembly.setContext,
      runtime: {
        interact: (request) => host.liveInteract(
          run.id,
          request,
          controller.signal,
          claim!.execution,
          executionRevision,
          (revision) => { if (revision > executionRevision) executionRevision = revision; },
        ),
        delegate: (options) => host.delegate(run.agentId, options),
        tools: ({ toolCall, contentBlocks, driver, options, providerInitiated, model: callModel, usage: callUsage, phase: callPhase }: ToolRunnerInput) => {
          const task = toolQueue.then(async () => {
            if (!providerInitiated) {
              const execution = await host.tools.executeToolBatch({
                run,
                agentMetadata: agent.metadata,
                execution: claim!.execution,
                expectedRevision: executionRevision,
                toolConfig: executionTools,
                toolCalls: [toolCall],
                contentBlocks,
                signal: controller.signal,
                driver,
                options,
                model: callModel ?? model,
                usage: callUsage,
                phase: callPhase,
                onRevision: (rev) => { executionRevision = rev; },
              });
              executionRevision = execution.revision;
              return execution.results[0]!;
            }

            const interactionIds: string[] = [];
            try {
              while (true) {
                try {
                  const execution = await host.tools.executeToolBatch({
                    run,
                    agentMetadata: agent.metadata,
                    execution: claim!.execution,
                    expectedRevision: executionRevision,
                    toolConfig: executionTools,
                    toolCalls: [toolCall],
                    contentBlocks,
                    signal: controller.signal,
                    driver,
                    options,
                    providerInitiated: true,
                    interactionIds,
                    model: callModel ?? model,
                    usage: callUsage,
                    phase: callPhase,
                    onRevision: (rev) => { executionRevision = rev; },
                  });
                  executionRevision = execution.revision;
                  return execution.results[0]!;
                } catch (error) {
                  if (error instanceof RunInteractionBoundary) {
                    try {
                      for (const interaction of error.interactions) {
                        interactionIds.push(interaction.id);
                        const answer = await host.liveInteract(
                          run.id,
                          interaction,
                          controller.signal,
                          claim!.execution,
                          executionRevision,
                          (revision) => { if (revision > executionRevision) executionRevision = revision; },
                        );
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
                        const committed = await host.owned.commitToolResult({
                          runId: run.id,
                          execution: claim!.execution,
                          expectedRevision: executionRevision,
                          toolCallId,
                          state: "failed",
                          result: { ok: false, content: null, error: reason },
                          title: toolCall.name,
                          kind: "other",
                        });
                        executionRevision = committed.run.revision;
                        if (options?.onUpdate) {
                          try {
                            options.onUpdate(createMergedToolCall(
                              toolCallId,
                              "failed",
                              { rawInput: toolCallArgs(toolCall) },
                              toolCall.name,
                              "other",
                            ));
                          } catch (err) {
                            console.warn("Error in tool call onUpdate callback:", err);
                          }
                        }
                      }
                      if (!controller.signal.aborted && isCancel) {
                        return {
                          ok: false as const,
                          content: null,
                          error: reason,
                        };
                      }
                      throw waitError;
                    }
                  }
                  const active = host.executions.get(run.id);
                  const toolCallId = active?.providerToolCalls.get(toolCall.id);
                  if (toolCallId && (active?.reservedToolCalls.has(toolCallId) || active?.startedToolCalls.has(toolCallId))) {
                    try {
                      const committed = await host.owned.commitToolResult({
                        runId: run.id,
                        execution: claim!.execution,
                        expectedRevision: executionRevision,
                        toolCallId,
                        state: "failed",
                        result: { ok: false, content: null, error: error instanceof Error ? error.message : "Tool execution failed." },
                        title: toolCall.name,
                        kind: "other",
                      });
                      executionRevision = committed.run.revision;
                    } catch {}
                  }
                  throw error;
                }
              }
            } finally {
              driver?.clearCheckpoint();
              for (const id of interactionIds) driver?.clearAnswer?.(id);
              const active = host.executions.get(run.id);
              active?.providerToolCalls.delete(toolCall.id);
            }
          });
          toolQueue = task.then(() => undefined, () => undefined);
          return task;
        },
        toolsBatch: ({ toolCalls, contentBlocks, driver, options, model: batchModel, usage: batchUsage, phase: batchPhase }: Parameters<ToolBatchRunner>[0]) => {
          const task = toolQueue.then(async () => {
            const execution = await host.tools.executeToolBatch({
              run,
              agentMetadata: agent.metadata,
              execution: claim!.execution,
              expectedRevision: executionRevision,
              toolConfig: executionTools,
              toolCalls,
              contentBlocks,
              signal: controller.signal,
              driver,
              options,
              model: batchModel ?? model,
              usage: batchUsage,
              phase: batchPhase,
              onRevision: (rev) => { executionRevision = rev; },
            });
            executionRevision = execution.revision;
            return execution.results;
          });
          toolQueue = task.then(() => undefined, () => undefined);
          return task;
        },
      } satisfies AgentRuntimePort,
    });
    let result = await executeModel(executionContext);
    if (!controlPhase
      && config.resources.phases?.phases.has(COMPACT_PHASE_ID)
      && result.type === "failed"
      && isContextOverflowError(result.error)) {
      const compactContext = await buildExecutionContext(await host.owned.contextMessages(run.agentId), COMPACT_PHASE_ID);
      const compactResult = await executeModel(compactContext);
      const summary = compactResult.type === "completed" ? compactSummary(compactResult.outcome.payload) : undefined;
      if (summary) {
        modelMessages = await host.owned.contextMessages(run.agentId);
        executionContext = await buildExecutionContext(modelMessages);
        result = await executeModel(executionContext);
      }
    }
    if (result.type !== "input_required") {
      host.cancelLiveInteractions(run.id, result.type === "failed" ? (result.error instanceof Error ? result.error.message : "Model execution failed.") : "Run ended.");
    }
    await toolQueue;
    if (host.cancellationRequested.has(run.id) || controller.signal.aborted) {
      const output = latestAssistant(run, result.messages, executionContext.messages.length, true);
      const reason = host.cancellationReasons.get(run.id) ?? "Agent run stopped.";
      await host.owned.cancelRun({
        runId: run.id,
        expectedRevision: executionRevision,
        reason,
        ...(output && hasVisibleAssistantText(output) ? { output } : {}),
      });
      host.transientEvents.clear(run.id, claim.execution.executionId);
      await host.handleRunEnd(run.id, run.agentId, {
        id: createId("out"),
        status: "cancelled",
        message: reason,
      });
      return;
    }
    if (result.type === "input_required") {
      const resultData = result.checkpoint.data && typeof result.checkpoint.data === "object" && !Array.isArray(result.checkpoint.data)
        ? result.checkpoint.data as Record<string, JsonValue>
        : undefined;
      const interactionData = resultData?.runInteractions && typeof resultData.runInteractions === "object" && !Array.isArray(resultData.runInteractions)
        ? resultData.runInteractions as Record<string, JsonValue>
        : undefined;
      const interactionCheckpoint = interactionData?.checkpoint && typeof interactionData.checkpoint === "object" && !Array.isArray(interactionData.checkpoint)
        ? interactionData.checkpoint as Record<string, JsonValue>
        : undefined;
      let pendingToolCallIds = Array.isArray(interactionCheckpoint?.toolCallIds)
        ? interactionCheckpoint.toolCallIds as ToolCallId[]
        : [];
      if (pendingToolCallIds.length === 0 && result.interactions.length > 0 && result.interactions.every(({ toolCallId }) => toolCallId !== undefined)) {
        pendingToolCallIds = result.interactions.map(({ toolCallId }) => toolCallId as ToolCallId);
      }
      const isToolCallInteraction = result.interactions?.some((i) => i.toolCallId !== undefined);
      const output = isToolCallInteraction
        ? undefined
        : latestAssistant(
            run,
            result.messages,
            executionContext.messages.length,
          );
      const prompt = isToolCallInteraction
        ? undefined
        : (output ?? (result.interactions[0]?.prompt ? promptMessage(run, result.interactions[0].prompt, result.messages.length) : undefined));
      await host.owned.commitInputRequired({
        runId: run.id,
        execution: claim.execution,
        expectedRevision: executionRevision,
        phase: result.interactions[0]?.phase ?? "default",
        ...(prompt ? { prompt } : {}),
        checkpoint: result.checkpoint,
        interactions: result.interactions,
        interactionAnswers: claim.run.interactionAnswers,
        ...(pendingToolCallIds.length === 0 ? {} : { pendingToolCallIds }),
      });
      host.transientEvents.clear(run.id, claim.execution.executionId);
      return;
    }
    if (result.type === "completed") {
      const output = latestAssistant(run, result.messages, executionContext.messages.length);
      await host.owned.commitOutcome({ runId: run.id, execution: claim.execution, expectedRevision: executionRevision, outcome: result.outcome, ...(output ? { output } : {}) });
      host.transientEvents.clear(run.id, claim.execution.executionId, true);
      await host.handleRunEnd(run.id, run.agentId, result.outcome);
      return;
    }
    const output = latestAssistant(run, result.messages, executionContext.messages.length);
    const failure: RunFailure = { code: "execution_failed", message: result.error instanceof Error ? result.error.message : "Execution failed." };
    const committed = await host.owned.commitOutcome({
      runId: run.id,
      execution: claim.execution,
      expectedRevision: executionRevision,
      failure,
      ...(output ? { output } : {}),
    });
    host.transientEvents.clear(run.id, claim.execution.executionId);
    await host.handleRunEnd(run.id, run.agentId, {
      id: createId("out"),
      status: "failed",
      message: failure.message,
      error: committed.failure ?? failure,
    });
  } catch (error) {
    if (!claim && error instanceof RuntimeError && ["run_state_conflict", "runtime_ownership_lost", "run_not_found"].includes(error.code)) return;
    if (claim) {
      host.cancelLiveInteractions(run.id, error instanceof Error ? error.message : "Execution failed.");
      await toolQueue;
      if (host.cancellationRequested.has(run.id)) {
        const reason = host.cancellationReasons.get(run.id) ?? "Agent run stopped.";
        await host.owned.cancelRun({
          runId: run.id,
          expectedRevision: executionRevision,
          reason,
        }).catch(() => undefined);
        await host.handleRunEnd(run.id, run.agentId, {
          id: createId("out"),
          status: "cancelled",
          message: reason,
        });
        return;
      }
      const failureMessage = error instanceof Error ? error.message : "Execution failed.";
      const committed = await host.owned.commitOutcome({
        runId: run.id,
        execution: claim.execution,
        expectedRevision: executionRevision,
        failure: { code: "execution_failed", message: failureMessage },
      }).catch(async (commitError) => {
        await host.owned.cancelRun({
          runId: run.id,
          reason: commitError instanceof Error ? commitError.message : "Run failure could not be committed.",
        }).catch(() => undefined);
        return undefined;
      });
      await host.handleRunEnd(run.id, run.agentId, {
        id: createId("out"),
        status: "failed",
        message: failureMessage,
        error: committed?.failure ?? { code: "execution_failed", message: failureMessage },
      });
      return;
    }
    throw error;
  }
}
