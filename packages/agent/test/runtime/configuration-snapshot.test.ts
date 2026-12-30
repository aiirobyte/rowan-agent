import { expect, spyOn, test } from "bun:test";
import Type from "typebox";
import {
  AgentRuntime,
  InMemoryConfigProvider,
  InMemoryStore,
  validateAgentConfiguration,
} from "../../src/runtime";
import {
  ResourceRegistry,
  type ResourceView,
} from "../../src/runtime/resource-registry";
import {
  deserializeConfigurationSnapshot,
  isConfigurationSnapshot,
  resolveConfigurationSnapshot,
  serializeConfigurationSnapshot,
  type AgentConfiguration,
  type ConfigurationSnapshot,
} from "../../src/runtime/configuration-snapshot";

const view: ResourceView = {
  agents: ["definitions"],
  tools: ["project-tools"],
  skills: ["project-skills"],
  phases: ["project-phases"],
};

const tool = (name: string) => ({
  name,
  description: name,
  parameters: Type.Object({}),
  execute: async () => ({ ok: true as const, content: null }),
});

test("snapshot resolution applies Definition, Layer, and Phase narrowing monotonically", async () => {
  const warnings = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    const registry = new ResourceRegistry();
    await registry.load({
      kind: "agent",
      sourceId: "definitions",
      values: [{
        name: "base",
        description: "Base",
        prompt: "Base body.",
        tools: ["keep", "drop"],
        skills: ["review", "drop-skill"],
        bundledSkills: [{
          name: "review",
          description: "Bundle Review",
          filePath: "<bundle>",
          baseDir: "<bundle>",
          content: "Bundle Review",
          disableModelInvocation: false,
        }],
        phases: { entryPhaseId: "review", phaseIds: ["review", "build"] },
        contexts: ["project"],
      }],
    });
    await registry.load({ kind: "tool", sourceId: "project-tools", values: [tool("keep"), tool("drop"), tool("phase-only")] });
    await registry.load({
      kind: "skill",
      sourceId: "project-skills",
      values: [
        { name: "review", description: "Review", filePath: "<test>", baseDir: "<test>", content: "Review", disableModelInvocation: false },
        { name: "drop-skill", description: "Drop", filePath: "<test>", baseDir: "<test>", content: "Drop", disableModelInvocation: false },
      ],
    });
    await registry.load({
      kind: "phase",
      sourceId: "project-phases",
      values: [
        { name: "review", description: "Review", content: "Review", filePath: "<test>", baseDir: "<test>", tools: ["keep"] },
        { name: "build", description: "Build", content: "Build", filePath: "<test>", baseDir: "<test>", tools: ["phase-only"] },
      ],
    });

    const input: AgentConfiguration = {
      identity: "snapshot-v1",
      definition: {
        name: "base",
        layer: {
          prompt: "Workflow body.",
          tools: ["keep", "phase-only"],
          skills: ["review"],
          phases: { entryPhaseId: "review", phaseIds: ["review"] },
        },
      },
      resourceView: view,
      contexts: [
        { name: "project", value: { id: "p1" } },
        { name: "unused", value: { secret: "no" } },
      ],
      model: { provider: "test", id: "model" },
    };

    const snapshot = resolveConfigurationSnapshot(registry, input);

    expect(snapshot.definition.prompt).toBe("Workflow body.");
    expect(snapshot.resources.tools.map(({ name }) => name)).toEqual(["keep"]);
    expect(snapshot.resources.skills.map(({ name }) => name)).toEqual(["review"]);
    expect(snapshot.resources.skills[0]?.description).toBe("Bundle Review");
    expect([...snapshot.resources.phases!.phases.values()].map(({ name }) => name)).toEqual(["review"]);
    expect(snapshot.resources.phases!.entryPhaseId).toBe("review");
    expect(snapshot.contexts).toEqual([{ name: "project", value: { id: "p1" } }]);
    expect(snapshot.resources.refs.tool).toEqual([{ kind: "tool", sourceId: "project-tools", name: "keep" }]);
  } finally {
    warnings.mockRestore();
  }
});

test("preserves Host additional Contexts without widening ordinary Definition selection", async () => {
  const warnings = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    const registry = new ResourceRegistry();
    await registry.load({
      kind: "agent",
      sourceId: "definitions",
      values: [{
        name: "base",
        description: "Base",
        prompt: "Base body.",
        contexts: ["project"],
      }],
    });
    await registry.load({ kind: "tool", sourceId: "project-tools", values: [] });
    await registry.load({ kind: "skill", sourceId: "project-skills", values: [] });
    await registry.load({ kind: "phase", sourceId: "project-phases", values: [] });

    const input: AgentConfiguration = {
      identity: "additional-context-v1",
      definition: { name: "base" },
      resourceView: view,
      contexts: [
        { name: "project", value: { id: "p1" } },
        { name: "unused", value: { secret: "no" } },
      ],
      additionalContexts: [
        { name: "explicit_skill:review", value: { content: "Review guidance" } },
      ],
      model: { provider: "test", id: "model" },
    };

    const snapshot = resolveConfigurationSnapshot(registry, input);

    expect(snapshot.contexts).toEqual([
      { name: "project", value: { id: "p1" } },
    ]);
    expect(snapshot.additionalContexts).toEqual([
      { name: "explicit_skill:review", value: { content: "Review guidance" } },
    ]);
    expect(snapshot.definition.contexts).toEqual(["project"]);
  } finally {
    warnings.mockRestore();
  }
});

test("a Definition Layer cannot widen a parent selection", async () => {
  const warnings = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    const registry = new ResourceRegistry();
    await registry.load({ kind: "agent", sourceId: "definitions", values: [{
      name: "base", description: "Base", prompt: "Base", tools: ["keep"], skills: [],
    }] });
    await registry.load({ kind: "tool", sourceId: "project-tools", values: [tool("keep"), tool("hidden")] });
    const snapshot = resolveConfigurationSnapshot(registry, {
      identity: "narrow-v1",
      definition: { name: "base", layer: { tools: ["hidden"] } },
      resourceView: { ...view, skills: [], phases: [] },
      model: { provider: "test", id: "model" },
    });
    expect(snapshot.resources.tools).toEqual([]);
    expect(warnings.mock.calls.some(([message]) => String(message).includes('Tool "hidden"'))).toBe(true);
  } finally {
    warnings.mockRestore();
  }
});

test("host-declared Core Tools and Phases survive empty selections and Definition Layers", async () => {
  const warnings = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    const registry = new ResourceRegistry();
    await registry.load({
      kind: "agent",
      sourceId: "definitions",
      values: [
        {
          name: "empty",
          description: "Empty selections",
          prompt: "Prompt",
          tools: [],
          phases: { entryPhaseId: null, phaseIds: [] },
        },
        {
          name: "narrowed",
          description: "Layer-narrowed selections",
          prompt: "Prompt",
          tools: ["ordinary"],
          phases: { entryPhaseId: "ordinary-phase", phaseIds: ["ordinary-phase"] },
        },
      ],
    });
    await registry.load({
      kind: "tool",
      sourceId: "project-tools",
      values: [tool("host-core-tool"), tool("ordinary")].map((value) =>
        value.name === "host-core-tool" ? { ...value, core: true } : value),
    });
    await registry.load({
      kind: "phase",
      sourceId: "project-phases",
      values: [
        { name: "host-core-phase", description: "Core", content: "Core", filePath: "<core>", baseDir: "<core>", core: true },
        { name: "ordinary-phase", description: "Ordinary", content: "Ordinary", filePath: "<ordinary>", baseDir: "<ordinary>" },
      ],
    });

    const empty = resolveConfigurationSnapshot(registry, {
      identity: "core-empty-v1",
      definition: { name: "empty" },
      resourceView: view,
      model: { provider: "test", id: "model" },
    });
    expect(empty.resources.tools.map(({ name }) => name)).toEqual(["host-core-tool"]);
    expect([...empty.resources.phases!.phases.keys()]).toEqual(["host-core-phase"]);
    expect(empty.resources.refs.tool).toEqual([
      { kind: "tool", sourceId: "project-tools", name: "host-core-tool" },
    ]);
    expect(empty.resources.refs.phase).toEqual([
      { kind: "phase", sourceId: "project-phases", name: "host-core-phase" },
    ]);

    const narrowed = resolveConfigurationSnapshot(registry, {
      identity: "core-layer-v1",
      definition: {
        name: "narrowed",
        layer: {
          tools: [],
          phases: { entryPhaseId: null, phaseIds: [] },
        },
      },
      resourceView: view,
      model: { provider: "test", id: "model" },
    });
    expect(narrowed.resources.tools.map(({ name }) => name)).toEqual(["host-core-tool"]);
    expect([...narrowed.resources.phases!.phases.keys()]).toEqual(["host-core-phase"]);
    expect(narrowed.resources.tools[0]?.core).toBe(true);
    expect(narrowed.resources.phases!.phases.get("host-core-phase")?.core).toBe(true);
  } finally {
    warnings.mockRestore();
  }
});

test("a default entry is absent when the core Phase source resolved no Phase", async () => {
  const warnings = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    const registry = new ResourceRegistry();
    await registry.load({ kind: "agent", sourceId: "definitions", values: [{
      name: "base",
      description: "Base",
      prompt: "Base",
      phases: { entryPhaseId: "default", phaseIds: [] },
    }] });
    await registry.load({ kind: "tool", sourceId: "project-tools", values: [] });
    await registry.load({ kind: "skill", sourceId: "project-skills", values: [] });
    await registry.load({ kind: "phase", sourceId: "project-phases", values: [] });

    const snapshot = resolveConfigurationSnapshot(registry, {
      identity: "default-entry-v1",
      definition: { name: "base" },
      resourceView: view,
      model: { provider: "test", id: "model" },
    });

    expect(snapshot.resources.phases).toEqual({ phases: new Map(), entryPhaseId: null });
    expect(warnings.mock.calls.some(([message]) =>
      String(message).includes('Phase entry "default"'))).toBe(true);
  } finally {
    warnings.mockRestore();
  }
});

test("ConfigurationSnapshot passes through resolveConfiguration, createAgent, and updateAgentConfig", async () => {
  const provider = new InMemoryConfigProvider();
  const received: Array<AgentConfiguration | ConfigurationSnapshot> = [];
  const put = provider.put.bind(provider);
  provider.put = async (input) => {
    received.push(input.config);
    return put(input);
  };
  const runtime = await AgentRuntime.init({
    store: new InMemoryStore(),
    configs: provider,
    concurrency: 1,
  });
  try {
    const snapshot = resolveConfigurationSnapshot(new ResourceRegistry(), {
      identity: "pass-through-v1",
      prompt: "Snapshot pass-through.",
      model: { provider: "test", id: "model" },
    });
    expect(runtime.resolveConfiguration(snapshot)).toBe(snapshot);

    const agentId = await runtime.createAgent(snapshot, { idempotencyKey: "snapshot-create" });
    expect(received[0]).toBe(snapshot);

    const updateSnapshot = resolveConfigurationSnapshot(new ResourceRegistry(), {
      identity: "pass-through-v2",
      prompt: "Updated snapshot pass-through.",
      model: { provider: "test", id: "model" },
    });
    await runtime.updateAgentConfig(agentId, updateSnapshot, { idempotencyKey: "snapshot-update" });
    expect(received[1]).toBe(updateSnapshot);
    expect(runtime.resolveConfiguration(updateSnapshot)).toBe(updateSnapshot);
  } finally {
    await runtime.close();
  }
});

test("ConfigurationSnapshot structural guard accepts JSON-deserialized snapshots", () => {
  const snapshot = resolveConfigurationSnapshot(new ResourceRegistry(), {
    identity: "serialized-snapshot-v1",
    prompt: "Serialized snapshot.",
    model: { provider: "test", id: "model" },
  });
  const deserialized = JSON.parse(JSON.stringify(snapshot)) as unknown;
  if (!isConfigurationSnapshot(deserialized)) {
    throw new Error("Expected the deserialized snapshot to pass structural validation");
  }

  expect(resolveConfigurationSnapshot(new ResourceRegistry(), deserialized)).toBe(deserialized);
});

test("malformed resource-shaped objects do not bypass configuration validation", async () => {
  const malformed = { resources: {} } as never;
  expect(isConfigurationSnapshot(malformed)).toBe(false);
  expect(() => validateAgentConfiguration(malformed)).toThrow();

  const runtime = await AgentRuntime.init({ store: new InMemoryStore(), concurrency: 1 });
  try {
    expect(() => runtime.resolveConfiguration(malformed)).toThrow();
  } finally {
    await runtime.close();
  }
});

test("deserializeConfigurationSnapshot validates snapshots and configs and rejects corrupt JSON", () => {
  const snapshot = resolveConfigurationSnapshot(new ResourceRegistry(), {
    identity: "deserialized-valid-v1",
    prompt: "Valid snapshot.",
    model: { provider: "test", id: "model" },
  });
  const roundTripped = deserializeConfigurationSnapshot(serializeConfigurationSnapshot(snapshot));
  expect(isConfigurationSnapshot(roundTripped)).toBe(true);

  const rawConfig: AgentConfiguration = {
    identity: "deserialized-config-v1",
    prompt: "Valid config.",
    model: { provider: "test", id: "model" },
  };
  expect(deserializeConfigurationSnapshot(JSON.stringify(rawConfig))).toMatchObject({
    identity: "deserialized-config-v1",
    prompt: "Valid config.",
  });

  expect(() => deserializeConfigurationSnapshot("null")).toThrow(/expected a JSON object/i);
  expect(() => deserializeConfigurationSnapshot("[]")).toThrow(/expected a JSON object/i);
  expect(() => deserializeConfigurationSnapshot(JSON.stringify({ resources: {} }))).toThrow(/invalid ConfigurationSnapshot shape/i);
  expect(() => deserializeConfigurationSnapshot(JSON.stringify({ identity: "bad" }))).toThrow();
  const corruptGenerationSnapshot = JSON.parse(serializeConfigurationSnapshot(snapshot)) as Record<string, unknown>;
  corruptGenerationSnapshot.generation = { temperature: "hot" };
  expect(() => deserializeConfigurationSnapshot(JSON.stringify(corruptGenerationSnapshot))).toThrow(/config\.generation\.temperature/i);
});
