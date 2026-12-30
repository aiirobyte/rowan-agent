import type { StreamFn } from "@rowan-agent/models";
import type { AgentDefinition } from "../../src/harness/definitions";
import type { Phase } from "../../src/harness/phases/types";
import type { ResourceView } from "../../src/runtime/resource-registry";
import type { AgentConfiguration } from "../../src/runtime/configuration-snapshot";
import type { AgentRuntime, ResourceLoadInput } from "../../src/runtime/index";

/** A view that reads no source. */
export const EMPTY_VIEW: ResourceView = { agents: [], tools: [], skills: [], phases: [] };

/** The source a test's own resources are registered under. */
export const TEST_SOURCE = "test.source";

type ResourceValues<Kind extends ResourceLoadInput["kind"]> =
  NonNullable<Extract<ResourceLoadInput, { kind: Kind }>["values"]>[number];
type SeededResources = Readonly<{
  agents?: readonly AgentDefinition[];
  skills?: readonly ResourceValues<"skill">[];
  phases?: readonly Phase[];
  tools?: readonly ResourceValues<"tool">[];
}>;

/**
 * Register a test's resources on the Runtime — the way a Host registers them —
 * and return the view that reads exactly those sources.
 *
 * @example
 * const runtime = await AgentRuntime.init({ store: new InMemoryStore(), concurrency: 1 });
 * const view = await seedResources(runtime, { agents: [definition], phases: [phase] });
 * await runtime.createAgent(configuration({ stream, view, definition: definition.name }));
 */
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
    await runtime.load({ kind: "phase", sourceId: TEST_SOURCE, values: input.phases });
    seeded.push("phases");
  }
  if (input.tools?.length) {
    await runtime.load({ kind: "tool", sourceId: TEST_SOURCE, values: input.tools });
    seeded.push("tools");
  }
  // Include "rowan.extensions" in tools/skills/phases so test extension contributions are visible.
  // Unregistered extension sources are treated as empty per R3.
  const ids = (kind: keyof SeededResources): readonly string[] =>
    seeded.includes(kind) ? [TEST_SOURCE, "rowan.extensions"] : ["rowan.extensions"];
  return { agents: seeded.includes("agents") ? [TEST_SOURCE] : [], tools: ids("tools"), skills: ids("skills"), phases: ids("phases") };
}

type ConfigurationInput = Readonly<{
  identity: string;
  /** The Definition name the view resolves; its source must be in the view. */
  definition: string;
  view: ResourceView;
  model: NonNullable<AgentConfiguration["model"]>;
  stream?: StreamFn;
  cwd?: string;
  maxAttempts?: number;
  contexts?: AgentConfiguration["contexts"];
  additionalContexts?: AgentConfiguration["additionalContexts"];
}>;

export type TestAgentConfiguration = Extract<AgentConfiguration, { definition: unknown }> & Readonly<{
  identity: string;
  definition: string;
  resourceView: ResourceView;
}>;

/** Build the configuration request shape the public Runtime seam takes. */
export function configuration(input: ConfigurationInput): TestAgentConfiguration {
  const { identity, definition, view, ...rest } = input;
  return {
    identity,
    definition,
    resourceView: view,
    ...rest,
  } as TestAgentConfiguration;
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
    identity: string;
    stream: StreamFn;
    definition?: Partial<AgentDefinition>;
    skills?: readonly ResourceValues<"skill">[];
    phases?: readonly Phase[];
    tools?: readonly ResourceValues<"tool">[];
    maxAttempts?: number;
    contexts?: AgentConfiguration["contexts"];
    additionalContexts?: AgentConfiguration["additionalContexts"];
    model?: NonNullable<AgentConfiguration["model"]>;
    options?: NonNullable<Parameters<AgentRuntime["createAgent"]>[1]>;
  }>,
): ReturnType<AgentRuntime["createAgent"]> {
  const definition = testDefinition(input.definition);
  const view = await seedResources(runtime, {
    agents: [definition],
    ...(input.skills ? { skills: input.skills } : {}),
    ...(input.phases ? { phases: input.phases } : {}),
    ...(input.tools ? { tools: input.tools } : {}),
  });
  return runtime.createAgent(configuration({
    identity: input.identity,
    definition: definition.name,
    view,
    model: { provider: "test", id: "model" },
    stream: input.stream,
    ...(input.maxAttempts === undefined ? {} : { maxAttempts: input.maxAttempts }),
    ...(input.contexts === undefined ? {} : { contexts: input.contexts }),
    ...(input.additionalContexts === undefined ? {} : { additionalContexts: input.additionalContexts }),
    ...(input.model === undefined ? {} : { model: input.model }),
  }), input.options ?? {});
}

/**
 * Create one Agent whose Definition selects the given Phases as its entry, with
 * the core resources in the view.
 */
export function createPhaseAgent(
  runtime: AgentRuntime,
  input: Readonly<{
    identity: string;
    stream: StreamFn;
    phases: Readonly<{ phases: Map<string, Phase>; entryPhaseId: string | null }>;
    maxAttempts?: number;
    options?: Readonly<{ idempotencyKey?: string }>;
  }>,
): ReturnType<AgentRuntime["createAgent"]> {
  const values = [...input.phases.phases.values()];
  return createAgentWith(runtime, {
    identity: input.identity,
    stream: input.stream,
    phases: values,
    definition: { phases: { entryPhaseId: input.phases.entryPhaseId, phaseIds: values.map(({ name }) => name) } },
    ...(input.maxAttempts === undefined ? {} : { maxAttempts: input.maxAttempts }),
    ...(input.options === undefined ? {} : { options: input.options }),
  });
}
