import { buildSnapshotInstructions } from "./turn-configuration";
import type { ResolvedAgentContext, AfterToolCall, BeforeToolCall, Tool } from "./contracts";
import type { ConfigurationSnapshot } from "./configuration-snapshot";
import type { AgentId } from "../runtime-events";
import type {
  AfterPhaseHook,
  BeforePhaseHook,
  BeforePromptHook,
  AgentContext,
  ConfiguredPhase,
} from "../loop/types";
import type { PhaseActivationHooks } from "./phase-bindings";
import type { ResourceRef } from "../harness/resource-validation";
import type { ToolResult } from "@mori-ai/models";
import { createRuntimeCoreTools } from "./core-tools";
import {
  PhaseBindingError,
  resolvePhaseExecutor,
  type ActivatedPhase,
  type PhaseBindingRef,
  type PhaseBindingRegistry,
} from "./phase-bindings";

export type ExtensionAssembly = Readonly<{
  context: ResolvedAgentContext;
  beforePhase?: BeforePhaseHook;
  afterPhase?: AfterPhaseHook;
  beforePrompt?: BeforePromptHook;
  beforeToolCall?: BeforeToolCall;
  afterToolCall?: AfterToolCall;
  /** Bind the mutable loop context used by ExtensionAPI context helpers. */
  setContext?: (context: AgentContext) => void;
  /** Release every Phase activation lease held by this assembly. */
  dispose(): Promise<void>;
}>;

export type ExtensionAssemblyOptions = Readonly<{
  cwd?: string;
  toolArchiveDir?: string;
  scope?: import("@mori-ai/models").ScopeRef;
  agentId?: AgentId;
  signal?: AbortSignal;
  phaseBindings?: PhaseBindingRegistry;
  /** Resolve the live executable Tool for one snapshot binding. */
  resolveTool?: (binding: PhaseBindingRef, origin: ResourceRef) => Tool | undefined;
  projectionOnly?: boolean;
}>;

/** Project declaration-only context from a snapshot without activating behaviours. */
export function projectSnapshotContext(snapshot: ConfigurationSnapshot): ResolvedAgentContext {
  const tools: Tool[] = snapshot.resources.tools.map((toolSnapshot) =>
    unavailableTool(toolSnapshot.definition, toolSnapshot.binding),
  );
  const phases = new Map<string, ConfiguredPhase>();
  for (const snapshotPhase of snapshot.resources.phases.entries) {
    phases.set(snapshotPhase.definition.name, {
      ...snapshotPhase.definition,
      executor: { kind: "model" as const },
    });
  }
  const requestedEntry = snapshot.resources.phases.entryPhaseId;
  const entryPhaseId = requestedEntry && phases.has(requestedEntry) ? requestedEntry : null;
  return resolveDefinitionContext(snapshot, tools, { phases, entryPhaseId });
}

/** Assemble already-activated Runtime-global Extensions for one immutable
 * configuration. No Extension factory is executed here. */
export async function assembleRegisteredExtensions(
  snapshot: ConfigurationSnapshot,
  runner: import("../extensions").ExtensionRunner,
  options: ExtensionAssemblyOptions = {},
): Promise<ExtensionAssembly> {
  const runtimeCoreTools = createRuntimeCoreTools({
    root: options.cwd,
    ...(options.toolArchiveDir ? { archiveDir: options.toolArchiveDir } : {}),
  });
  const coreByName = new Map(runtimeCoreTools.map((tool) => [tool.name, tool]));
  const tools: Tool[] = snapshot.resources.tools.map((toolSnapshot): Tool => {
    const name = toolSnapshot.definition.name;
    const live = options.resolveTool?.(toolSnapshot.binding, toolSnapshot.origin)
      ?? (toolSnapshot.origin.sourceId === "rowan.core" ? coreByName.get(name) : undefined);
    if (!live) {
      return unavailableTool(toolSnapshot.definition, toolSnapshot.binding);
    }
    return {
      ...toolSnapshot.definition,
      parameters: live.parameters,
      version: toolSnapshot.binding.version,
      ...(live.present ? { present: live.present } : {}),
      execute: (args, context, signal) => live.execute(args, context, signal),
    };
  });

  const activations: ActivatedPhase[] = [];
  const phases = new Map<string, ConfiguredPhase>();
  const phaseHooks: PhaseActivationHooks[] = [];
  try {
    for (const snapshotPhase of snapshot.resources.phases.entries) {
      const activated = snapshotPhase.binding && !options.projectionOnly
        ? await resolvePhaseExecutor(snapshotPhase, options.phaseBindings ?? missingBindings, {
            agentId: options.agentId ?? "" as AgentId,
            scope: options.scope ?? [],
            origin: snapshotPhase.origin,
            signal: options.signal ?? new AbortController().signal,
          })
        : { executor: { kind: "model" as const }, dispose: async () => {} };
      activations.push(activated);
      if (activated.hooks) phaseHooks.push(activated.hooks);
      phases.set(snapshotPhase.definition.name, {
        ...snapshotPhase.definition,
        executor: activated.executor,
      });
    }
  } catch (error) {
    await Promise.allSettled(activations.map((activation) => activation.dispose()));
    throw error;
  }
  const requestedEntry = snapshot.resources.phases.entryPhaseId;
  const entryPhaseId = requestedEntry && phases.has(requestedEntry) ? requestedEntry : null;
  const context = resolveDefinitionContext(snapshot, tools, { phases, entryPhaseId });
  return {
    context,
    beforePhase: async (phaseId, input) => {
      let value = input;
      let abort: import("../runtime-events").Outcome | undefined;
      let skip: { route: string; message: string } | undefined;
      for (const hook of phaseHooks) {
        if (!hook.beforePhase) continue;
        const result = await hook.beforePhase(phaseId, value);
        if (result.input) value = result.input;
        if (result.abort) abort = result.abort;
        if (result.skip) skip = result.skip;
      }
      const result = await runner.emitBeforePhase(phaseId, value);
      return {
        ...(result.abort ?? abort ? { abort: result.abort ?? abort } : {}),
        ...(result.skip ?? skip ? { skip: result.skip ?? skip } : {}),
        ...(result.input ?? (value !== input ? value : undefined)
          ? { input: result.input ?? value }
          : {}),
      };
    },
    afterPhase: async (phaseId, output) => {
      let current = output;
      for (const hook of phaseHooks) {
        if (!hook.afterPhase) continue;
        const result = await hook.afterPhase(phaseId, current);
        if (result.output) current = result.output;
      }
      return runner.emitAfterPhase(phaseId, current);
    },
    beforePrompt: async (phaseId, input) => {
      let value = input;
      for (const hook of phaseHooks) {
        if (hook.beforePrompt) value = await hook.beforePrompt(phaseId, value);
      }
      return runner.emitBeforePrompt(phaseId, value);
    },
    beforeToolCall: async (input): Promise<import("./contracts").BeforeToolCallDecision> => {
      for (const hook of phaseHooks) {
        if (!hook.beforeToolCall) continue;
        const result = await hook.beforeToolCall(input);
        if ("interaction" in result || result.allow === false) return result;
      }
      const decision = await runner.emitBeforeToolCall(input.tool, input.args, {
        runId: input.context.runId,
        agentId: input.context.agentId,
        toolCallId: input.context.toolCallId,
        metadata: input.context.runMetadata,
        ...(input.context.agentMetadata === undefined ? {} : { agentMetadata: input.context.agentMetadata }),
        answer: input.answer,
        scope: input.context.scope,
        turn: input.context.turn,
        ...(input.context.phase === undefined ? {} : { phase: input.context.phase }),
      });
      const raw = decision as {
        allow?: boolean;
        reason?: string;
        interaction?: import("../harness/phases/interactions").RunInteractionRequest;
      };
      if (raw.interaction !== undefined) {
        return { interaction: raw.interaction };
      }
      return raw.allow === false
        ? { allow: false, reason: raw.reason ?? "Extension hook rejected the Tool." }
        : { allow: true };
    },
    afterToolCall: async (input) => {
      let result: ToolResult = input.result;
      for (const hook of phaseHooks) {
        if (hook.afterToolCall) result = await hook.afterToolCall({ ...input, result });
      }
      return runner.emitAfterToolCall(input.tool, result, {
        runId: input.context.runId,
        agentId: input.context.agentId,
        toolCallId: input.context.toolCallId,
        metadata: input.context.runMetadata,
        scope: input.context.scope,
        turn: input.context.turn,
        ...(input.context.phase === undefined ? {} : { phase: input.context.phase }),
      });
    },
    setContext: (context) => {
      runner.currentContext = context;
    },
    dispose: async () => {
      const results = await Promise.allSettled(activations.map((activation) => activation.dispose()));
      const failed = results.find((item): item is PromiseRejectedResult => item.status === "rejected");
      if (failed) throw failed.reason;
    },
  };
}

const missingBindings: PhaseBindingRegistry = {
  publish() {},
  async resolve(ref) {
    throw new PhaseBindingError(
      "phase_binding_unavailable",
      `Phase binding "${ref.kind}:${ref.id}@${ref.version}" is unavailable: no binding registry.`,
    );
  },
  async retireSource() {},
  async close() {},
};

function unavailableTool(
  definition: import("./contracts").ToolDeclaration,
  binding: PhaseBindingRef,
): Tool {
  return {
    ...definition,
    version: binding.version,
    execute: async () => {
      throw new PhaseBindingError(
        "tool_binding_unavailable",
        `Tool "${definition.name}" is unavailable: no live implementation for ${binding.kind}:${binding.id}@${binding.version}.`,
      );
    },
  };
}

function resolveDefinitionContext(
  snapshot: ConfigurationSnapshot,
  assembled: readonly Tool[],
  phases: { phases: Map<string, ConfiguredPhase>; entryPhaseId: string | null },
): ResolvedAgentContext {
  return {
    systemPrompt: buildSnapshotInstructions(snapshot),
    tools: assembled,
    skills: [...snapshot.resources.skills],
    phases,
  };
}
