import type { ModelRef, StreamFn } from "@mori-ai/models";
import type { AgentDefinition } from "../../src/harness/definitions";
import type { PhaseDefinition, PhaseRunHandler } from "../../src/harness/phases/types";
import type { ExtensionFactory } from "../../src/extensions/api";
import type { PhaseRegistrationValue, ResourceView } from "../../src/runtime/resource-registry";
import type {
  AgentConfig,
  AgentRuntime,
  AgentRuntimeOptions,
  ModelStreamResolver,
  ResourceGrantEntry,
  ResourceLoadInput,
} from "../../src/runtime/index";
import { AgentRuntime as AgentRuntimeClass } from "../../src/runtime/index";

/** Test-only Phase literal: a pure declaration plus optional executable fields. */
export type TestPhase = PhaseDefinition & {
  run?: PhaseRunHandler;
  extensionFactory?: ExtensionFactory;
};

/** Convert a TestPhase into the explicit registration the Runtime accepts. */
export function toPhaseRegistration(phase: TestPhase): PhaseRegistrationValue {
  const { run, extensionFactory, ...definition } = phase;
  if (run !== undefined) {
    return {
      definition: definition as PhaseDefinition,
      behavior: { kind: "handler", id: definition.name, version: "1", run },
    };
  }
  if (extensionFactory !== undefined) {
    return {
      definition: definition as PhaseDefinition,
      behavior: { kind: "factory", id: definition.name, version: "1", factory: extensionFactory },
    };
  }
  return definition as PhaseDefinition;
}

/** A view that reads no source. */
export const EMPTY_VIEW: ResourceView = { agents: [], tools: [], skills: [], phases: [] };

/** The source a test's own resources are registered under. */
export const TEST_SOURCE = "test.source";
export const DEFAULT_TEST_MODEL: ModelRef = { provider: "test", id: "model" };

type ResourceValues<Kind extends ResourceLoadInput["kind"]> =
  NonNullable<Extract<ResourceLoadInput, { kind: Kind }>["values"]>[number];
type SeededResources = Readonly<{
  agents?: readonly AgentDefinition[];
  skills?: readonly ResourceValues<"skill">[];
  phases?: readonly TestPhase[];
  tools?: readonly ResourceValues<"tool">[];
}>;

const runtimeStreams = new WeakMap<AgentRuntime, { fallback?: StreamFn; byAgent: Map<string, StreamFn> }>();

export function streamResolver(stream: StreamFn): ModelStreamResolver {
  return ({ model }) => ({ kind: "available", model, stream });
}

export function defaultTestGrants(): readonly ResourceGrantEntry[] {
  return [TEST_SOURCE, []];
}

/** Initialize a real AgentRuntime wired with test grants and a dynamic per-agent stream resolver. */
export async function initTestRuntime(
  options: Omit<AgentRuntimeOptions, "resources" | "defaultModel"> & {
    defaultModel?: ModelRef;
    resources?: AgentRuntimeOptions["resources"];
    stream?: StreamFn;
    contextWindow?: number;
  },
): Promise<AgentRuntime> {
  const slot: { fallback?: StreamFn; byAgent: Map<string, StreamFn> } = {
    ...(options.stream === undefined ? {} : { fallback: options.stream }),
    byAgent: new Map(),
  };
  const userResolver = options.resolveModelStream;
  const runtime = await AgentRuntimeClass.init({
    ...options,
    defaultModel: options.defaultModel ?? DEFAULT_TEST_MODEL,
    resources: options.resources ?? (() => defaultTestGrants()),
    resolveModelStream: async (input) => {
      if (userResolver) {
        const res = await userResolver(input);
        if (res !== undefined) return res;
      }
      const stream = slot.byAgent.get(String(input.agentId)) ?? slot.fallback;
      if (!stream) return undefined;
      return {
        kind: "available",
        model: input.model,
        stream,
        ...(options.contextWindow === undefined ? {} : { contextWindow: options.contextWindow }),
      };
    },
  });
  runtimeStreams.set(runtime, slot);
  return runtime;
}

export function registerTestStream(runtime: AgentRuntime, stream: StreamFn, agentId?: string): void {
  const slot = runtimeStreams.get(runtime);
  if (!slot) return;
  if (agentId) slot.byAgent.set(agentId, stream);
  else slot.fallback = stream;
}

/** Register a test's resources on the Runtime under TEST_SOURCE. */
export async function seedResources(
  runtime: AgentRuntime,
  input: SeededResources = {},
): Promise<ResourceView> {
  const seeded: Array<keyof SeededResources> = [];
  if (input.agents?.length) {
    await runtime.load({ kind: "agent", sourceId: TEST_SOURCE, values: input.agents });
    seeded.push("agents");
  }
  if (input.skills?.length) {
    await runtime.load({ kind: "skill", sourceId: TEST_SOURCE, values: input.skills });
    seeded.push("skills");
  }
  if (input.phases?.length) {
    await runtime.load({ kind: "phase", sourceId: TEST_SOURCE, values: input.phases.map(toPhaseRegistration) });
    seeded.push("phases");
  }
  if (input.tools?.length) {
    await runtime.load({ kind: "tool", sourceId: TEST_SOURCE, values: input.tools });
    seeded.push("tools");
  }
  const ids = (kind: keyof SeededResources): readonly string[] =>
    seeded.includes(kind) ? [TEST_SOURCE, "rowan.extensions"] : ["rowan.extensions"];
  return { agents: seeded.includes("agents") ? [TEST_SOURCE] : [], tools: ids("tools"), skills: ids("skills"), phases: ids("phases") };
}

type ConfigurationInput = Readonly<{
  definition: AgentConfig["definition"];
  model?: AgentConfig["model"];
  generation?: AgentConfig["generation"];
  maxAttempts?: number;
  contexts?: AgentConfig["contexts"];
  turnContexts?: AgentConfig["turnContexts"];
  overrides?: AgentConfig["overrides"];
  // Optional ignored legacy test call props kept only to ease call-site migration during S3
  identity?: string;
  view?: ResourceView;
  stream?: StreamFn;
}>;

/** Build one valid 7-field AgentConfig for tests. */
export function configuration(input: ConfigurationInput): AgentConfig {
  return {
    definition: input.definition,
    ...(input.model === undefined ? {} : { model: input.model }),
    ...(input.generation === undefined ? {} : { generation: input.generation }),
    ...(input.maxAttempts === undefined ? {} : { maxAttempts: input.maxAttempts }),
    ...(input.contexts === undefined ? {} : { contexts: input.contexts }),
    ...(input.turnContexts === undefined ? {} : { turnContexts: input.turnContexts }),
    ...(input.overrides === undefined ? {} : { overrides: input.overrides }),
  };
}

/** The Definition a test Agent runs as, unless it says otherwise. */
export function testDefinition(overrides: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
    name: "test",
    description: "Test Agent.",
    prompt: "Test",
    ...overrides,
  };
}

/** Create one Agent from resources registered the Host way. */
export async function createAgentWith(
  runtime: AgentRuntime,
  input: Readonly<{
    identity?: string;
    stream?: StreamFn;
    definition?: Partial<AgentDefinition>;
    skills?: readonly ResourceValues<"skill">[];
    phases?: readonly TestPhase[];
    tools?: readonly ResourceValues<"tool">[];
    maxAttempts?: number;
    contexts?: AgentConfig["contexts"];
    turnContexts?: AgentConfig["turnContexts"];
    model?: AgentConfig["model"];
    options?: NonNullable<Parameters<AgentRuntime["createAgent"]>[1]>;
  }>,
): ReturnType<AgentRuntime["createAgent"]> {
  const definition = testDefinition(input.definition);
  await seedResources(runtime, {
    agents: [definition],
    ...(input.skills ? { skills: input.skills } : {}),
    ...(input.phases ? { phases: input.phases } : {}),
    ...(input.tools ? { tools: input.tools } : {}),
  });
  if (input.stream) registerTestStream(runtime, input.stream);
  const agentId = await runtime.createAgent(configuration({
    definition: definition.name,
    model: input.model ?? DEFAULT_TEST_MODEL,
    ...(input.maxAttempts === undefined ? {} : { maxAttempts: input.maxAttempts }),
    ...(input.contexts === undefined ? {} : { contexts: input.contexts }),
    ...(input.turnContexts === undefined ? {} : { turnContexts: input.turnContexts }),
  }), input.options ?? {});
  if (input.stream) registerTestStream(runtime, input.stream, String(agentId));
  return agentId;
}

/**
 * Create one Agent whose Definition selects the given Phases as its entry, with
 * the core resources in the view.
 */
export function createPhaseAgent(
  runtime: AgentRuntime,
  input: Readonly<{
    identity?: string;
    stream?: StreamFn;
    phases: Readonly<{ phases: Map<string, TestPhase>; entryPhaseId: string | null }>;
    maxAttempts?: number;
    options?: Readonly<{ idempotencyKey?: string }>;
  }>,
): ReturnType<AgentRuntime["createAgent"]> {
  const values = [...input.phases.phases.values()];
  return createAgentWith(runtime, {
    ...(input.stream === undefined ? {} : { stream: input.stream }),
    phases: values,
    definition: { phases: { entry: input.phases.entryPhaseId, select: values.map(({ name }) => name) } },
    ...(input.maxAttempts === undefined ? {} : { maxAttempts: input.maxAttempts }),
    ...(input.options === undefined ? {} : { options: input.options }),
  });
}
