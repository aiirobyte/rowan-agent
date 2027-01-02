import { chmod, mkdir, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  isValidToolProgress,
  type JsonObject,
  type JsonValue,
  type LlmTokenUsage,
  type LlmToolCall,
  type ModelRef,
  type ScopeRef,
  type StreamBlock,
  type ToolCall as AcpToolCall,
  type ToolCallContent,
  type ToolCallLocation,
  type ToolCallOptions,
  type ToolCallStatus,
  type ToolKind,
  type ToolProgress,
  type ToolResult,
} from "@mori-ai/models";
import type {
  AgentId,
  JsonValue as RuntimeJsonValue,
  MessageId,
  RunId,
  ToolCallId,
} from "../runtime-events";
import { combineSignals, createId, withAbort } from "../utils";
import type {
  AfterToolCall,
  BeforeToolCall,
  BeforeToolCallDecision,
  ExecutionToken,
  RunRecord,
  Tool as DurableTool,
  ToolCallPhase,
  ToolCallPresentationInput,
  ToolCallPresentationOutput,
  ToolInvocationContext,
} from "./contracts";
import { assertJsonValue } from "./json";
import { PhaseBindingError } from "./phase-bindings";
import { assertToolExecutionResult } from "./contracts";
import type { ActiveExecution } from "./run-executor";
import { isSchemaParseError, toolErrorMessage } from "../harness/tools";
import {
  RunInteractionBoundary,
  RunInteractionCancelledError,
  createRunInteractionDriver,
  type RunInteractionDriver,
  type RunInteractionRequest,
} from "../harness/phases/interactions";
import { renderInteractionText } from "./model-context";
import {
  isValidPresentationOutput,
  mergeToolCall,
  type ToolCallMergeTarget,
} from "./tool-call-merge";
import type { TransientRunEventHub } from "./transient-run-events";

const MAX_INLINE_TOOL_RESULT_BYTES = 16 * 1024;

function ephemeralInteractionDriver(signal: AbortSignal): RunInteractionDriver {
  return createRunInteractionDriver({
    currentPhase: "default",
    attempt: 0,
    status: "running",
    metrics: { iterations: 0, phaseTransitions: [], compactionCount: 0, retryCount: 0, startedAt: new Date().toISOString(), startedAtMs: Date.now() },
  }, "default", signal);
}

function protocolFailure(error: string): ToolResult {
  return { ok: false, content: null, error };
}

async function evaluateBeforeToolCall(input: {
  beforeToolCall?: BeforeToolCall;
  tool: DurableTool;
  args: JsonValue;
  context: ToolInvocationContext;
  signal: AbortSignal;
  answer?: JsonValue;
}): Promise<BeforeToolCallDecision> {
  if (!input.beforeToolCall) return { allow: true };
  try {
    return await input.beforeToolCall({
      tool: input.tool,
      args: input.args,
      context: input.context,
      signal: input.signal,
      ...(input.answer === undefined ? {} : { answer: input.answer }),
    });
  } catch (error) {
    if (error instanceof RunInteractionBoundary || error instanceof RunInteractionCancelledError) throw error;
    return { allow: false, reason: error instanceof Error ? error.message : "Tool policy rejected the call." };
  }
}

export type ExecutionToolConfig = Readonly<{
  tools: readonly DurableTool[];
  beforeToolCall?: BeforeToolCall;
  afterToolCall?: AfterToolCall;
}>;

export type DurableToolExecutorHost = Readonly<{
  storeForRun(runId: RunId): import("./contracts").OwnedStore;
  storeForAgent(agentId: AgentId): import("./contracts").OwnedStore;
  executions: ReadonlyMap<RunId, ActiveExecution>;
  transientEvents: TransientRunEventHub;
  isClosed(): boolean;
  archiveDirFor(agentId: AgentId, runId?: RunId): string | undefined;
}>;

function createToolInteractionDriver(
  driver: RunInteractionDriver,
  input: { toolCallId: ToolCallId; toolCalls: readonly LlmToolCall[]; toolCallIds?: readonly ToolCallId[]; pendingIndex: number; completedResults: readonly ToolResult[] },
): RunInteractionDriver {
  const requestedIds = new Set<string>();
  const stored = driver.checkpoint();
  const checkpointRecord = stored && typeof stored === "object" && !Array.isArray(stored)
    ? stored as Record<string, JsonValue>
    : undefined;
  const resumed = checkpointRecord?.kind === "tool_call_suspension" && checkpointRecord.toolCallId === input.toolCallId
    ? checkpointRecord
    : undefined;
  return {
    signal: driver.signal,
    request(request) {
      const interaction = driver.request({ ...request, toolCallId: input.toolCallId });
      requestedIds.add(interaction.id);
      return interaction;
    },
    pending: () => driver.pending(),
    answers: () => driver.answers(),
    checkpoint: () => resumed ? resumed.toolCheckpoint : stored,
    clearCheckpoint: () => driver.clearCheckpoint(),
    answer: (id, val) => driver.answer?.(id, val),
    clearAnswer: (id) => driver.clearAnswer?.(id),
    suspend(options = {}): never {
      const interactionIds = [...new Set([
        ...requestedIds,
        ...driver.pending().filter((interaction) => interaction.toolCallId === input.toolCallId).map(({ id }) => id),
      ])];
      const pendingToolCallIds = [...new Set([
        ...(input.toolCallIds ?? []),
        ...input.toolCalls.slice(0, input.pendingIndex + 1).map((_, index) => index === input.pendingIndex ? input.toolCallId : undefined),
      ].filter((id): id is ToolCallId => id !== undefined))];
      driver.suspend({
        checkpoint: {
          kind: "tool_call_suspension",
          toolCalls: input.toolCalls,
          pendingIndex: input.pendingIndex,
          toolCallId: input.toolCallId,
          toolCallIds: pendingToolCallIds,
          interactionIds,
          ...(options.checkpoint === undefined ? {} : { toolCheckpoint: options.checkpoint }),
          completedResults: input.completedResults,
        } as unknown as JsonValue,
      });
    },
  };
}

/** Keep large custom Tool Results out of the model transcript while retaining
 * the complete payload in the per-Agent durable archive. Core read/bash Tools
 * already provide their own richer spill format and are left untouched. */
async function spillLargeToolResult(
  result: ToolResult,
  archiveDir: string | undefined,
  toolName: string,
): Promise<ToolResult> {
  if (!archiveDir) return result;
  const serialized = typeof result.content === "string"
    ? result.content
    : JSON.stringify(result.content, null, 2);
  if (serialized === undefined) return result;
  const bytes = new TextEncoder().encode(serialized);
  if (bytes.byteLength <= MAX_INLINE_TOOL_RESULT_BYTES || /(?:\[Full result:\s+[^\]]+\]|\nFull result:\s+\S+)/.test(serialized)) {
    return result;
  }
  const toolDir = archiveDir;
  await mkdir(toolDir, { recursive: true, mode: 0o700 });
  await chmod(toolDir, 0o700).catch(() => undefined);
  const safeToolName = toolName.replace(/[^a-zA-Z0-9._-]+/g, "_");
  const path = join(toolDir, `rowan-${safeToolName}-${Date.now()}-${randomUUID()}.log`);
  await writeFile(path, serialized, { encoding: "utf8", mode: 0o600 });
  await chmod(path, 0o600).catch(() => undefined);
  const preview = new TextDecoder().decode(bytes.subarray(0, MAX_INLINE_TOOL_RESULT_BYTES));
  const truncatedText = `${preview}\n[truncated]\n\n[Full result: ${path}, offset 0]`;
  if (Array.isArray(result.content)) {
    return {
      ...result,
      content: [{ type: "text", text: truncatedText }],
    };
  }
  if (result.ok) {
    return {
      ok: true,
      content: truncatedText,
      ...(result.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}),
    };
  }
  return {
    ok: false,
    content: truncatedText,
    error: (result as { error?: string }).error ?? "Tool execution failed.",
    ...(result.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}),
  };
}

async function presentToolCall(
  tool: DurableTool,
  call: ToolCallPresentationInput,
): Promise<ToolCallPresentationOutput | undefined> {
  if (!tool.present) return undefined;
  try {
    const res = await tool.present(call);
    if (!res) return undefined;
    if (!isValidPresentationOutput(res)) {
      console.warn(`Tool "${tool.name}" present() returned invalid shape for status "${call.status}":`, res);
      return undefined;
    }
    return res;
  } catch (err) {
    console.warn(`Tool "${tool.name}" present() threw for status "${call.status}":`, err);
    return undefined;
  }
}

async function presentToolPending(
  tool: DurableTool,
  args: JsonValue,
): Promise<{
  title: string;
  kind: ToolKind;
  locations?: ToolCallLocation[];
  content?: ToolCallContent[];
  _meta?: JsonObject;
}> {
  const pres = await presentToolCall(tool, { status: "pending", args });
  return {
    title: pres?.title ?? tool.annotations?.title ?? tool.name,
    kind: tool.kind ?? "other",
    ...(pres?.locations !== undefined ? { locations: pres.locations } : {}),
    ...(pres?.content !== undefined ? { content: pres.content } : {}),
    ...(pres?._meta !== undefined ? { _meta: pres._meta } : {}),
  };
}

function toJsonValue(value: unknown): RuntimeJsonValue {
  assertJsonValue(value, "tool arguments");
  return value;
}

export function toolCallArgs(toolCall: LlmToolCall): RuntimeJsonValue {
  // Some models JSON-encode the arguments object a second time.
  if (typeof toolCall.arguments === "string") {
    try { return toJsonValue(JSON.parse(toolCall.arguments)); } catch { /* keep the raw string */ }
  }
  return toJsonValue(toolCall.arguments);
}

export function createMergedToolCall(
  toolCallId: string,
  status: ToolCallStatus,
  current: ToolCallMergeTarget,
  fallbackTitle: string,
  fallbackKind: ToolKind = "other",
): AcpToolCall {
  return {
    toolCallId,
    title: current.title ?? fallbackTitle,
    kind: current.kind ?? fallbackKind,
    status,
    ...(current.locations !== undefined ? { locations: current.locations as ToolCallLocation[] } : {}),
    ...(current.content !== undefined ? { content: current.content as ToolCallContent[] } : {}),
    ...(current.rawInput !== undefined ? { rawInput: current.rawInput } : {}),
    ...(current.rawOutput !== undefined ? { rawOutput: current.rawOutput } : {}),
    ...(current._meta !== undefined ? { _meta: current._meta } : {}),
  };
}

export class DurableToolExecutor {
  constructor(private readonly host: DurableToolExecutorHost) {}

  async executeTool(input: {
    run: RunRecord;
    agentMetadata?: JsonObject;
    execution: ExecutionToken;
    expectedRevision: number;
    toolConfig: ExecutionToolConfig;
    toolCall: LlmToolCall;
    contentBlocks?: readonly StreamBlock[];
    signal: AbortSignal;
    driver?: RunInteractionDriver;
    model?: ModelRef;
    usage?: LlmTokenUsage;
    phase?: ToolCallPhase;
  }): Promise<{ result: ToolResult; revision: number }> {
    const batch = await this.executeToolBatch({ ...input, toolCalls: [input.toolCall] });
    return { result: batch.results[0]!, revision: batch.revision };
  }

  async executeToolBatch(input: {
    run: RunRecord;
    agentMetadata?: JsonObject;
    execution: ExecutionToken;
    expectedRevision: number;
    toolConfig: ExecutionToolConfig;
    toolCalls: readonly LlmToolCall[];
    contentBlocks?: readonly StreamBlock[];
    signal: AbortSignal;
    driver?: RunInteractionDriver;
    options?: ToolCallOptions;
    providerInitiated?: boolean;
    interactionIds?: readonly string[];
    model?: ModelRef;
    usage?: LlmTokenUsage;
    phase?: ToolCallPhase;
    ask?: (request: RunInteractionRequest) => Promise<JsonValue>;
    getRevision?: () => number;
    onRevision?: (revision: number) => void;
  }): Promise<{ results: readonly ToolResult[]; revision: number }> {
    const store = this.host.storeForRun(input.run.id);
    const scope = input.run.scope ?? [];
    const cwd = input.run.cwd;
    const turn: JsonObject =
      typeof input.run.input === "object" && input.run.input !== null && !Array.isArray(input.run.input)
        ? (input.run.input as JsonObject)
        : {};
    const checkpoint = input.driver?.checkpoint();
    const isSuspensionResume = checkpoint && typeof checkpoint === "object" && (checkpoint as any).kind === "tool_call_suspension";
    const suspension = isSuspensionResume ? (checkpoint as {
      kind: "tool_call_suspension";
      toolCalls: readonly LlmToolCall[];
      pendingIndex: number;
      toolCallId?: ToolCallId;
      toolCallIds?: readonly ToolCallId[];
      interactionIds?: readonly string[];
      toolCheckpoint?: JsonValue;
      completedResults: readonly ToolResult[];
    }) : undefined;

    let revision = input.expectedRevision;
    const getRevision = (): number => {
      const external = input.getRevision?.();
      if (external !== undefined && external > revision) revision = external;
      return revision;
    };
    const setRevision = (newRevision: number) => {
      revision = Math.max(revision, newRevision);
      input.onRevision?.(revision);
    };

    const reserveCalls = async (
      calls: ReadonlyArray<{
        toolCall: LlmToolCall;
        toolCallId: ToolCallId;
        providerToolCallId: string;
        presentation?: ToolCallPresentationOutput;
      }>,
      reserved?: ActiveExecution,
    ): Promise<void> => {
      const result = await store.reserveToolCalls({
        runId: input.run.id,
        execution: input.execution,
        expectedRevision: getRevision(),
        requestMessageId: createId("msg") as MessageId,
        ...(input.contentBlocks === undefined ? {} : { contentBlocks: input.contentBlocks }),
        ...(input.model ? { model: input.model } : {}),
        ...(input.usage ? { usage: input.usage } : {}),
        calls: calls.map(({ toolCall, toolCallId, providerToolCallId, presentation }) => ({
          toolCallId,
          providerToolCallId,
          name: toolCall.name,
          args: toolCallArgs(toolCall),
          ...(presentation ?? {}),
        })),
      });
      setRevision(result.run.revision);
      for (const call of calls) reserved?.reservedToolCalls.add(call.toolCallId);
    };

    const reserveOneToolCall = (
      toolCall: LlmToolCall,
      toolCallId: ToolCallId,
      providerToolCallId: string,
      presentation?: ToolCallPresentationOutput,
      reserved?: ActiveExecution,
    ) => reserveCalls([{
      toolCall,
      toolCallId,
      providerToolCallId,
      ...(presentation === undefined ? {} : { presentation }),
    }], reserved);

    const unavailableToolError = (toolCall: LlmToolCall) =>
      `Tool ${toolCall.name} is not available. Available tools: ${input.toolConfig.tools.map(({ name }) => name).join(", ")}.`;

    const failToolCall = async (
      toolCall: LlmToolCall,
      toolCallId: ToolCallId,
      error: string,
      details: Readonly<{
        tool?: DurableTool;
        state?: ToolCallMergeTarget;
        notify?: boolean;
      }> = {},
    ): Promise<ToolResult> => {
      const failed = await store.commitToolResult({
        runId: input.run.id,
        execution: input.execution,
        expectedRevision: getRevision(),
        toolCallId,
        state: "failed",
        result: protocolFailure(error),
        title: details.state?.title ?? details.tool?.annotations?.title ?? details.tool?.name ?? toolCall.name,
        kind: details.state?.kind ?? details.tool?.kind ?? "other",
        ...(details.state?.locations === undefined ? {} : { locations: details.state.locations }),
        ...(details.state?.content === undefined ? {} : { content: details.state.content }),
        ...(details.state?._meta === undefined ? {} : { _meta: details.state._meta }),
      });
      setRevision(failed.run.revision);
      if (details.notify && input.options?.onUpdate) {
        try {
          input.options.onUpdate(createMergedToolCall(
            toolCallId,
            "failed",
            details.state ?? {},
            details.tool?.annotations?.title ?? details.tool?.name ?? toolCall.name,
            details.tool?.kind ?? "other",
          ));
        } catch (err) {
          console.warn(`Error in tool call onUpdate callback:`, err);
        }
      }
      return protocolFailure(error);
    };

    // If not resuming and more than 1 tool call, check if we can reserve all tools atomically in one message
    if (!suspension && input.toolCalls.length > 1) {
      let hasInteraction = false;
      const preDecisions: BeforeToolCallDecision[] = [];
      const toolCallIds: ToolCallId[] = input.toolCalls.map(() => createId("tool") as ToolCallId);
      const baseDriver = input.driver ?? ephemeralInteractionDriver(input.signal);

      for (let i = 0; i < input.toolCalls.length; i++) {
        const toolCall = input.toolCalls[i]!;
        const durableTool = input.toolConfig.tools.find((c) => c.name === toolCall.name);
        if (!durableTool || !input.toolConfig.beforeToolCall) {
          preDecisions.push({ allow: true });
          continue;
        }
        const toolCallId = toolCallIds[i]!;
        const context: ToolInvocationContext = {
          agentId: input.run.agentId,
          runId: input.run.id,
          ...(input.agentMetadata === undefined ? {} : { agentMetadata: input.agentMetadata }),
          ...(input.run.metadata === undefined ? {} : { runMetadata: input.run.metadata }),
          toolCallId,
          providerToolCallId: toolCall.id,
          scope,
          ...(cwd ? { cwd } : {}),
          turn,
          ...(input.phase === undefined ? {} : { phase: input.phase }),
          interaction: createToolInteractionDriver(baseDriver, {
            toolCallId,
            toolCalls: input.toolCalls,
            pendingIndex: i,
            completedResults: [],
          }),
          ...(input.ask === undefined ? {} : { ask: input.ask }),
          reportProgress: () => {},
        };
        const decision = await evaluateBeforeToolCall({
          beforeToolCall: input.toolConfig.beforeToolCall,
          tool: durableTool,
          args: toolCallArgs(toolCall),
          context,
          signal: input.signal,
        });
        if ("interaction" in decision && decision.interaction !== undefined) {
          hasInteraction = true;
          break;
        }
        preDecisions.push(decision);
      }

      if (!hasInteraction) {
        const startPresentations = await Promise.all(
          input.toolCalls.map(async (tc) => {
            const t = input.toolConfig.tools.find((c) => c.name === tc.name);
            return t ? presentToolPending(t, toolCallArgs(tc)) : undefined;
          }),
        );
        await reserveCalls(input.toolCalls.map((toolCall, i) => ({
          toolCall,
          toolCallId: toolCallIds[i]!,
          providerToolCallId: toolCall.id,
          ...(startPresentations[i] === undefined ? {} : { presentation: startPresentations[i] }),
        })));

        const results: ToolResult[] = [];
        for (let i = 0; i < input.toolCalls.length; i++) {
          const toolCall = input.toolCalls[i]!;
          const durableTool = input.toolConfig.tools.find((c) => c.name === toolCall.name);
          const providerToolCallId = toolCall.id;
          const toolCallId = toolCallIds[i]!;

          if (!durableTool) {
            results.push(await failToolCall(toolCall, toolCallId, unavailableToolError(toolCall)));
            continue;
          }

          const decision = preDecisions[i] ?? { allow: true };
          if ("allow" in decision && !decision.allow) {
            results.push(await failToolCall(toolCall, toolCallId, decision.reason, { tool: durableTool }));
            continue;
          }

          const currentToolState: ToolCallMergeTarget = {
            ...(startPresentations[i] ?? {
              title: durableTool.annotations?.title ?? durableTool.name,
              kind: durableTool.kind ?? "other",
            }),
            rawInput: toolCallArgs(toolCall),
          };

          const inProgressPres = await presentToolCall(durableTool, {
            status: "in_progress",
            args: toolCallArgs(toolCall),
          });
          if (inProgressPres) mergeToolCall(currentToolState, inProgressPres);

          const started = await store.startToolCall({
            runId: input.run.id,
            execution: input.execution,
            expectedRevision: getRevision(),
            toolCallId,
            title: currentToolState.title ?? durableTool.annotations?.title ?? durableTool.name,
            kind: currentToolState.kind ?? durableTool.kind ?? "other",
            ...(currentToolState.locations !== undefined ? { locations: currentToolState.locations } : {}),
            ...(currentToolState.content !== undefined ? { content: currentToolState.content } : {}),
            ...(currentToolState._meta !== undefined ? { _meta: currentToolState._meta } : {}),
          });
          setRevision(started.run.revision);

          const toolResult = await this.executeAndCommitTool({
            runId: input.run.id,
            agentId: input.run.agentId,
            agentMetadata: input.agentMetadata,
            runMetadata: input.run.metadata,
            execution: input.execution,
            getRevision,
            setRevision,
            toolCall,
            durableTool,
            toolCallId,
            providerToolCallId,
            scope,
            cwd,
            turn,
            driver: input.driver,
            toolCalls: input.toolCalls,
            toolCallIds,
            pendingIndex: i,
            completedResults: results,
            signal: input.signal,
            afterToolCall: input.toolConfig.afterToolCall,
            currentToolState,
            options: input.options,
            ...(input.ask === undefined ? {} : { ask: input.ask }),
            ...(input.phase === undefined ? {} : { phase: input.phase }),
          });
          results.push(toolResult);
        }

        return { results, revision };
      }
    }

    const results: ToolResult[] = suspension ? [...suspension.completedResults] : [];
    const startIndex = suspension ? suspension.pendingIndex : 0;
    const active = this.host.executions.get(input.run.id);

    for (let index = startIndex; index < input.toolCalls.length; index += 1) {
      const toolCall = input.toolCalls[index]!;
      const durableTool = input.toolConfig.tools.find((candidate) => candidate.name === toolCall.name);
      const providerToolCallId = toolCall.id;
      const toolCallId: ToolCallId = (input.providerInitiated && active?.providerToolCalls.has(providerToolCallId))
        ? active.providerToolCalls.get(providerToolCallId)!
        : (suspension && index >= suspension.pendingIndex && suspension.toolCallIds?.[index])
          ? suspension.toolCallIds[index]!
          : (suspension && index === suspension.pendingIndex && suspension.toolCallId)
            ? suspension.toolCallId
            : (createId("tool") as ToolCallId);
      if (input.providerInitiated && !active?.providerToolCalls.has(providerToolCallId)) {
        active?.providerToolCalls.set(providerToolCallId, toolCallId);
      }
      const isReserved = Boolean(active?.reservedToolCalls.has(toolCallId));
      const isStarted = Boolean(active?.startedToolCalls.has(toolCallId));

      if (!durableTool) {
        if (!isReserved) {
          await reserveOneToolCall(toolCall, toolCallId, providerToolCallId, undefined, active);
        }
        results.push(await failToolCall(toolCall, toolCallId, unavailableToolError(toolCall)));
        continue;
      }

      const pendingPres = await presentToolPending(durableTool, toolCallArgs(toolCall));
      const currentToolState: ToolCallMergeTarget = {
        ...pendingPres,
        rawInput: toolCallArgs(toolCall),
      };

      const resumedStart = suspension && index === suspension.pendingIndex
        ? await (async () => {
            const inProgressPres = await presentToolCall(durableTool, {
              status: "in_progress",
              args: toolCallArgs(toolCall),
            });
            if (inProgressPres) mergeToolCall(currentToolState, inProgressPres);
            return store.startToolCall({
              runId: input.run.id,
              execution: input.execution,
              expectedRevision: getRevision(),
              toolCallId,
              title: currentToolState.title ?? durableTool.annotations?.title ?? durableTool.name,
              kind: currentToolState.kind ?? durableTool.kind ?? "other",
              ...(currentToolState.locations !== undefined ? { locations: currentToolState.locations } : {}),
              ...(currentToolState.content !== undefined ? { content: currentToolState.content } : {}),
              ...(currentToolState._meta !== undefined ? { _meta: currentToolState._meta } : {}),
            });
          })()
        : undefined;
      if (resumedStart) setRevision(resumedStart.run.revision);

      const baseDriver = input.driver ?? ephemeralInteractionDriver(input.signal);

      const interactionDriver = createToolInteractionDriver(baseDriver, {
        toolCallId,
        ...(suspension?.toolCallIds === undefined ? {} : { toolCallIds: suspension.toolCallIds }),
        toolCalls: input.toolCalls,
        pendingIndex: index,
        completedResults: results,
      });

      const context = {
        agentId: input.run.agentId,
        runId: input.run.id,
        ...(input.agentMetadata === undefined ? {} : { agentMetadata: input.agentMetadata }),
        ...(input.run.metadata === undefined ? {} : { runMetadata: input.run.metadata }),
        toolCallId,
        providerToolCallId,
        scope,
        ...(cwd ? { cwd } : {}),
        turn,
        ...(input.phase === undefined ? {} : { phase: input.phase }),
        interaction: interactionDriver,
        ...(input.ask === undefined ? {} : { ask: input.ask }),
        reportProgress: () => {},
      } as const;

      const answer = (suspension && index === suspension.pendingIndex)
        ? suspension.interactionIds?.map((id) => input.driver?.answers().get(id)).find((value) => value !== undefined)
        : (input.providerInitiated && input.interactionIds
          ? input.interactionIds.map((id) => input.driver?.answers().get(id)).find((value) => value !== undefined)
          : undefined);

      const decision = await evaluateBeforeToolCall({
        beforeToolCall: input.toolConfig.beforeToolCall,
        tool: durableTool,
        args: toolCallArgs(toolCall),
        context,
        signal: input.signal,
        ...(answer === undefined ? {} : { answer }),
      });
      const effectiveDecision = "interaction" in decision && decision.interaction !== undefined && !input.driver
        ? { allow: false as const, reason: "Tool call requested interaction but no interaction driver is active." }
        : decision;

      if ("interaction" in effectiveDecision && effectiveDecision.interaction !== undefined) {
        interactionDriver.request(effectiveDecision.interaction);
        if (!resumedStart && !isReserved) {
          await reserveOneToolCall(toolCall, toolCallId, providerToolCallId, pendingPres, active);
        }
        interactionDriver.suspend();
      }

      if ("allow" in effectiveDecision && !effectiveDecision.allow) {
        if (!resumedStart && !isReserved) {
          await reserveOneToolCall(toolCall, toolCallId, providerToolCallId, pendingPres, active);
        }
        results.push(await failToolCall(toolCall, toolCallId, effectiveDecision.reason, {
          tool: durableTool,
          state: currentToolState,
          notify: true,
        }));
        continue;
      }

      if (!resumedStart && !isStarted) {
        if (!isReserved) {
          await reserveOneToolCall(toolCall, toolCallId, providerToolCallId, pendingPres, active);
        }

        const inProgressPres = await presentToolCall(durableTool, {
          status: "in_progress",
          args: toolCallArgs(toolCall),
        });
        if (inProgressPres) mergeToolCall(currentToolState, inProgressPres);

        const started = await store.startToolCall({
          runId: input.run.id,
          execution: input.execution,
          expectedRevision: getRevision(),
          toolCallId,
          title: currentToolState.title ?? durableTool.annotations?.title ?? durableTool.name,
          kind: currentToolState.kind ?? durableTool.kind ?? "other",
          ...(currentToolState.locations !== undefined ? { locations: currentToolState.locations } : {}),
          ...(currentToolState.content !== undefined ? { content: currentToolState.content } : {}),
          ...(currentToolState._meta !== undefined ? { _meta: currentToolState._meta } : {}),
        });
        setRevision(started.run.revision);
        active?.startedToolCalls.add(toolCallId);
      }

      const toolResult = await this.executeAndCommitTool({
        runId: input.run.id,
        agentId: input.run.agentId,
        agentMetadata: input.agentMetadata,
        runMetadata: input.run.metadata,
        execution: input.execution,
        getRevision,
        setRevision,
        toolCall,
        durableTool,
        toolCallId,
        providerToolCallId,
        scope,
        cwd,
        turn,
        driver: input.driver,
        toolCalls: input.toolCalls,
        toolCallIds: suspension?.toolCallIds,
        pendingIndex: index,
        completedResults: results,
        signal: input.signal,
        afterToolCall: input.toolConfig.afterToolCall,
        currentToolState,
        options: input.options,
        providerInitiated: input.providerInitiated,
        ...(input.ask === undefined ? {} : { ask: input.ask }),
        ...(input.phase === undefined ? {} : { phase: input.phase }),
      });
      results.push(toolResult);
    }

    input.driver?.clearCheckpoint();
    return { results, revision };
  }

  private async executeAndCommitTool(input: {
    runId: RunId;
    agentId: AgentId;
    agentMetadata?: JsonObject;
    runMetadata?: JsonObject;
    execution: ExecutionToken;
    getRevision: () => number;
    setRevision: (rev: number) => void;
    toolCall: LlmToolCall;
    durableTool: DurableTool;
    toolCallId: ToolCallId;
    providerToolCallId: string;
    scope?: ScopeRef;
    cwd?: string;
    turn?: JsonObject;
    driver?: RunInteractionDriver;
    toolCalls: readonly LlmToolCall[];
    toolCallIds?: readonly ToolCallId[];
    pendingIndex: number;
    completedResults: readonly ToolResult[];
    signal: AbortSignal;
    afterToolCall?: AfterToolCall;
    currentToolState: ToolCallMergeTarget;
    options?: ToolCallOptions;
    providerInitiated?: boolean;
    ask?: (request: RunInteractionRequest) => Promise<JsonValue>;
    phase?: ToolCallPhase;
  }): Promise<ToolResult> {
    const store = this.host.storeForRun(input.runId);
    let progressActive = true;
    let progressQueue: Promise<void> = Promise.resolve();

    const notifyUpdate = (toolCall: AcpToolCall, progress?: ToolProgress) => {
      if (input.options?.onUpdate) {
        try {
          input.options.onUpdate(toolCall, progress);
        } catch (err) {
          console.warn(`Error in tool call onUpdate callback:`, err);
        }
      }
    };

    // 1. Notify start update
    const startToolCall = createMergedToolCall(
      input.toolCallId,
      "in_progress",
      input.currentToolState,
      input.durableTool.annotations?.title ?? input.durableTool.name,
      input.durableTool.kind ?? "other",
    );
    notifyUpdate(startToolCall);

    const effectiveSignal = combineSignals(input.signal, input.options?.signal);

    const baseDriver = input.driver ?? ephemeralInteractionDriver(effectiveSignal);
    const interactionDriver = createToolInteractionDriver(baseDriver, {
      toolCallId: input.toolCallId,
      ...(input.toolCallIds === undefined ? {} : { toolCallIds: input.toolCallIds }),
      toolCalls: input.toolCalls,
      pendingIndex: input.pendingIndex,
      completedResults: input.completedResults,
    });

    const context = {
      agentId: input.agentId,
      runId: input.runId,
      ...(input.agentMetadata === undefined ? {} : { agentMetadata: input.agentMetadata }),
      ...(input.runMetadata === undefined ? {} : { runMetadata: input.runMetadata }),
      toolCallId: input.toolCallId,
      providerToolCallId: input.providerToolCallId,
      scope: input.scope,
      ...(input.cwd ? { cwd: input.cwd } : {}),
      turn: input.turn,
      ...(input.phase === undefined ? {} : { phase: input.phase }),
      interaction: interactionDriver,
      ...(input.ask === undefined ? {} : { ask: input.ask }),
      reportProgress: (progress: ToolProgress) => {
        const active = this.host.executions.get(input.runId);
        if (
          !progressActive
          || this.host.isClosed()
          || effectiveSignal.aborted
          || active?.executionId !== input.execution.executionId
        ) return;
        if (!isValidToolProgress(progress)) {
          console.warn(`Invalid progress report for tool "${input.durableTool.name}": expected valid ToolProgress shape with finite numbers.`);
          return;
        }
        let copy: ToolProgress;
        try {
          if (JSON.stringify(progress).length > 64 * 1024) return;
          copy = structuredClone(progress);
        } catch {
          return;
        }
        progressQueue = progressQueue.then(async () => {
          if (!progressActive || this.host.isClosed() || effectiveSignal.aborted) return;
          const pres = await presentToolCall(input.durableTool, {
            status: "in_progress",
            args: toolCallArgs(input.toolCall),
            progress: copy,
          });
          if (pres) {
            mergeToolCall(input.currentToolState, pres);
            const progressToolCall = createMergedToolCall(
              input.toolCallId,
              "in_progress",
              input.currentToolState,
              input.durableTool.annotations?.title ?? input.durableTool.name,
              input.durableTool.kind ?? "other",
            );
            this.host.transientEvents.publish({
              kind: "tool_state_changed",
              durability: "transient",
              runId: input.runId,
              executionId: input.execution.executionId,
              transition: { from: "in_progress", to: "in_progress" },
              toolCall: progressToolCall,
            });
            notifyUpdate(progressToolCall, copy);
          }
        }).catch((err) => {
          console.warn(`Error handling progress report for tool "${input.durableTool.name}":`, err);
        });
      },
    } as const;

    try {
      if (input.options?.signal?.aborted) {
        const error = input.options.signal.reason instanceof Error
          ? input.options.signal.reason
          : new DOMException(
              typeof input.options.signal.reason === "string" ? input.options.signal.reason : "Tool execution aborted.",
              "AbortError",
            );
        throw error;
      }
      let result = await withAbort(
        // Invalid arguments are the model's to fix: a result it can read, not an indeterminate outcome.
        Promise.resolve(input.durableTool.execute(toolCallArgs(input.toolCall), context, effectiveSignal)).catch((error: unknown) => {
          if (isSchemaParseError(error)) return { ok: false as const, content: null, error: toolErrorMessage(error) };
          throw error;
        }),
        input.options?.signal,
      );
      if (!("ok" in result)) {
        result = { ok: !result.isError, ...result };
      }
      assertToolExecutionResult(result);
      if (input.afterToolCall) {
        result = await input.afterToolCall({
          tool: input.durableTool,
          result,
          context,
          signal: effectiveSignal,
        });
        if (!("ok" in result)) {
          result = { ok: !result.isError, ...result };
        }
      }
      assertToolExecutionResult(result);
      result = await spillLargeToolResult(
        result,
        this.host.archiveDirFor(input.agentId, input.runId),
        input.toolCall.name,
      );

      await progressQueue.catch(() => {});

      const finalState = ("ok" in result ? result.ok : !result.isError) ? "completed" : "failed";
      const completionPres = await presentToolCall(input.durableTool, {
        status: finalState,
        args: toolCallArgs(input.toolCall),
        result,
      });
      if (completionPres) {
        mergeToolCall(input.currentToolState, completionPres);
      }

      const rawOutput = "structuredContent" in result && result.structuredContent !== undefined
        ? toJsonValue(result.structuredContent)
        : toJsonValue(result.content);
      if (input.currentToolState.rawOutput === undefined) {
        input.currentToolState.rawOutput = rawOutput;
      }

      const committed = await store.commitToolResult({
        runId: input.runId,
        execution: input.execution,
        expectedRevision: input.getRevision(),
        toolCallId: input.toolCallId,
        state: finalState,
        result,
        title: input.currentToolState.title ?? input.durableTool.annotations?.title ?? input.durableTool.name,
        kind: input.currentToolState.kind ?? input.durableTool.kind ?? "other",
        locations: input.currentToolState.locations,
        content: input.currentToolState.content,
        rawOutput: input.currentToolState.rawOutput,
        _meta: input.currentToolState._meta,
      });
      input.setRevision(committed.run.revision);

      const finalToolCall = createMergedToolCall(
        input.toolCallId,
        finalState,
        input.currentToolState,
        input.durableTool.annotations?.title ?? input.durableTool.name,
        input.durableTool.kind ?? "other",
      );
      notifyUpdate(finalToolCall);

      const projectedResult = await this.foldToolInteractionRecords(result, input.toolCallId, input.agentId);
      return projectedResult;
    } catch (error) {
      if (error instanceof RunInteractionBoundary) {
        if (!input.providerInitiated) {
          const suspended = await store.suspendToolCall({
            runId: input.runId,
            execution: input.execution,
            expectedRevision: input.getRevision(),
            toolCallId: input.toolCallId,
          });
          input.setRevision(suspended.run.revision);
        }
        throw error;
      }
      if (error instanceof RunInteractionCancelledError) throw error;
      const isPerCallAbort = Boolean(input.options?.signal?.aborted && !input.signal.aborted);
      const reason = error instanceof Error
        ? error.message
        : (isPerCallAbort ? "Tool execution aborted." : "Tool execution outcome is indeterminate.");

      await progressQueue.catch(() => {});
      const failurePres = await presentToolCall(input.durableTool, {
        status: "failed",
        args: toolCallArgs(input.toolCall),
        result: { ok: false, content: null, error: reason },
      });
      if (failurePres) {
        mergeToolCall(input.currentToolState, failurePres);
      }

      const commitState = isPerCallAbort || error instanceof PhaseBindingError ? "failed" : "indeterminate";
      const committed = await store.commitToolResult({
        runId: input.runId,
        execution: input.execution,
        expectedRevision: input.getRevision(),
        toolCallId: input.toolCallId,
        state: commitState,
        ...(commitState === "failed" ? {} : { reason }),
        result: { ok: false, content: null, error: reason },
        title: input.currentToolState.title ?? input.durableTool.annotations?.title ?? input.durableTool.name,
        kind: input.currentToolState.kind ?? input.durableTool.kind ?? "other",
        locations: input.currentToolState.locations,
        content: input.currentToolState.content,
        _meta: input.currentToolState._meta,
      });
      input.setRevision(committed.run.revision);

      const finalToolCall = createMergedToolCall(
        input.toolCallId,
        "failed",
        input.currentToolState,
        input.durableTool.annotations?.title ?? input.durableTool.name,
        input.durableTool.kind ?? "other",
      );
      notifyUpdate(finalToolCall);

      if (error instanceof PhaseBindingError) throw error;
      return {
        ok: false,
        content: null,
        error: reason,
      };
    } finally {
      progressActive = false;
      this.host.transientEvents.clearTool(input.runId, input.toolCallId);
    }
  }

  private async foldToolInteractionRecords(
    result: ToolResult,
    toolCallId: ToolCallId,
    agentId: AgentId,
  ): Promise<ToolResult> {
    const interactionMessages = (await this.host.storeForAgent(agentId).history(agentId)).filter((message) =>
      message.role === "interaction" && message.toolCallId === toolCallId,
    );
    if (interactionMessages.length === 0) return result;
    const interactionText = interactionMessages
      .filter((message): message is Extract<typeof message, { role: "interaction" }> => message.role === "interaction")
      .map(renderInteractionText)
      .join("\n\n");
    const content = typeof result.content === "string"
      ? result.content
      : JSON.stringify(result.content) ?? "null";
    const appendedText = content === "null" || content.length === 0
      ? interactionText
      : `${interactionText}\n\n${content}`;
    if (Array.isArray(result.content)) {
      return {
        ...result,
        content: [{ type: "text", text: appendedText }],
      };
    }
    if (result.ok) {
      return {
        ok: true,
        content: appendedText,
        ...(result.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}),
      };
    }
    return {
      ok: false,
      content: appendedText,
      error: (result as { error?: string }).error ?? "Tool execution failed.",
      ...(result.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}),
    };
  }
}
