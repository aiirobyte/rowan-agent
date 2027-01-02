import { expect, spyOn, test } from "bun:test";
import Type from "typebox";
import { ResourceRegistry } from "../../src/runtime/resource-registry";
import {
  deserializeConfigurationSnapshot,
  expandResourceGrants,
  isConfigurationSnapshot,
  parseAgentConfig,
  resolveConfigurationSnapshot,
  resolveTurnContexts,
  serializeConfigurationSnapshot,
} from "../../src/runtime/configuration-snapshot";
import type { AgentConfig } from "../../src/runtime/contracts";
import { parseAgentDefinition } from "../../src/harness/definitions";

const grants = [
  { sourceId: "definitions", kinds: ["agent"] as const },
  { sourceId: "project-tools", kinds: ["tool"] as const },
  { sourceId: "project-skills", kinds: ["skill"] as const },
  { sourceId: "project-phases", kinds: ["phase"] as const },
];

const tool = (name: string) => ({
  name,
  description: name,
  version: "1",
  parameters: Type.Object({}),
  execute: async () => ({ ok: true as const, content: null }),
});

test("snapshot resolution applies Definition, overrides, and Phase narrowing monotonically", async () => {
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
        phases: { entry: "review", select: ["review", "build"] },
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

    const input: AgentConfig = {
      definition: "base",
      overrides: {
        prompt: "Workflow body.",
        tools: ["keep", "phase-only"],
        skills: ["review"],
        phases: { entry: "review", select: ["review"] },
      },
      contexts: [
        { name: "project", value: { id: "p1" } },
        { name: "unused", value: { secret: "no" } },
      ],
      model: { provider: "test", id: "model" },
    };

    const { snapshot } = resolveConfigurationSnapshot(registry, input, { grants });

    expect(snapshot.version).toBe(1);
    expect(snapshot.definition.prompt).toBe("Workflow body.");
    expect(snapshot.resources.tools.map(({ definition }) => definition.name)).toEqual(["read", "bash", "edit", "write", "keep"]);
    expect(snapshot.resources.skills.map(({ name }) => name)).toEqual(["review"]);
    expect(snapshot.resources.skills[0]?.description).toBe("Bundle Review");
    expect(snapshot.resources.skillOrigins).toEqual([{ kind: "agent", sourceId: "definitions", name: "base" }]);
    expect(snapshot.resources.phases.entries.map(({ definition }) => definition.name)).toEqual(["review"]);
    expect(snapshot.resources.phases.entryPhaseId).toBe("review");
    expect(snapshot.contexts).toEqual([{ name: "project", value: { id: "p1" } }]);
    expect(snapshot.resources.agent).toEqual({ kind: "agent", sourceId: "definitions", name: "base" });
  } finally {
    warnings.mockRestore();
  }
});

test("inline AgentDefinition.contexts filters config.contexts identically to disk-loaded AGENT.md", async () => {
  const registry = new ResourceRegistry();
  const warnings = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const { snapshot } = resolveConfigurationSnapshot(registry, {
      definition: {
        name: "inline-ctx",
        description: "Inline context filter",
        prompt: "Use project context only.",
        contexts: ["project"],
      },
      contexts: [
        { name: "project", value: { id: "p1" } },
        { name: "secret", value: { hidden: true } },
      ],
      model: { provider: "test", id: "model" },
    }, { grants: [] });
    expect(snapshot.contexts).toEqual([{ name: "project", value: { id: "p1" } }]);
  } finally {
    warnings.mockRestore();
  }
});

test("resolveTurnContexts chooses invocation over config and lets stable contexts win", () => {
  const stable = [{ name: "project", value: { id: "p1" } }];
  const fromConfig: Array<{ name: string; value: Record<string, string> }> = [
    { name: "project", value: { id: "override-ignored" } },
    { name: "page", value: { route: "/a" } },
    { name: "page", value: { route: "/dup" } },
  ];
  expect(resolveTurnContexts(stable, fromConfig, undefined)).toEqual([
    { name: "page", value: { route: "/a" } },
  ]);
  expect(resolveTurnContexts(stable, fromConfig, [{ name: "turn", value: 1 }])).toEqual([
    { name: "turn", value: 1 },
  ]);
  expect(resolveTurnContexts(stable, fromConfig, [])).toEqual([]);
});

test("overrides cannot widen a parent selection", async () => {
  const warnings = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    const registry = new ResourceRegistry();
    await registry.load({
      kind: "agent",
      sourceId: "definitions",
      values: [{ name: "base", description: "Base", prompt: "Base", tools: ["keep", "-read", "-bash", "-edit", "-write"], skills: [] }],
    });
    await registry.load({ kind: "tool", sourceId: "project-tools", values: [tool("keep"), tool("hidden")] });
    const { snapshot } = resolveConfigurationSnapshot(registry, {
      definition: "base",
      overrides: { tools: ["hidden"] },
      model: { provider: "test", id: "model" },
    }, { grants: [{ sourceId: "definitions", kinds: ["agent"] }, { sourceId: "project-tools", kinds: ["tool"] }] });
    expect(snapshot.resources.tools).toEqual([]);
    expect(warnings.mock.calls.some(([message]) => String(message).includes('Tool "hidden"'))).toBe(true);
  } finally {
    warnings.mockRestore();
  }
});

test("qualified selection entries select from a specific authorised source", async () => {
  const registry = new ResourceRegistry();
  await registry.load({ kind: "tool", sourceId: "src-a", values: [tool("shared")] });
  await registry.load({ kind: "tool", sourceId: "src-b", values: [{ ...tool("shared"), description: "from-b" }] });
  const { snapshot } = resolveConfigurationSnapshot(registry, {
    definition: { prompt: "Use src-b shared.", tools: ["src-b:shared", "-read", "-bash", "-edit", "-write"] },
    model: { provider: "test", id: "model" },
  }, { grants: ["src-a", "src-b"] });
  expect(snapshot.resources.tools).toHaveLength(1);
  expect(snapshot.resources.tools[0]?.origin.sourceId).toBe("src-b");
  expect(snapshot.resources.tools[0]?.definition.description).toBe("from-b");
});

test("expandResourceGrants rejects implicit source spoofing and expands ScopeRef", () => {
  expect(() => expandResourceGrants(["rowan.core"])).toThrow(/implicit/i);
  expect(() => expandResourceGrants(["rowan.inline"])).toThrow(/implicit/i);
  const view = expandResourceGrants([
    [],
    [{ kind: "team", id: "a/b" }],
    "custom.src",
    { sourceId: "custom.src", kinds: ["tool"] },
  ]);
  expect(view.tools).toEqual([
    "rowan.extensions",
    "rowan.extensions:team:a%2Fb",
    "custom.src",
  ]);
});

test("host-declared Core Tools and Phases survive empty selections and overrides", async () => {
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
          phases: { entry: null, select: [] },
        },
        {
          name: "narrowed",
          description: "Override-narrowed selections",
          prompt: "Prompt",
          tools: ["ordinary"],
          phases: { entry: "ordinary-phase", select: ["ordinary-phase"] },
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

    const { snapshot: empty } = resolveConfigurationSnapshot(registry, {
      definition: "empty",
      model: { provider: "test", id: "model" },
    }, { grants });
    expect(empty.resources.tools.map(({ definition }) => definition.name)).toContain("host-core-tool");
    expect(empty.resources.phases.entries.map(({ definition }) => definition.name)).toEqual(["host-core-phase"]);

    const { snapshot: narrowed } = resolveConfigurationSnapshot(registry, {
      definition: "narrowed",
      overrides: {
        tools: [],
        phases: { entry: null, select: [] },
      },
      model: { provider: "test", id: "model" },
    }, { grants });
    expect(narrowed.resources.tools.map(({ definition }) => definition.name)).toContain("host-core-tool");
    expect(narrowed.resources.tools.map(({ definition }) => definition.name)).not.toContain("ordinary");
    expect(narrowed.resources.phases.entries.map(({ definition }) => definition.name)).toEqual(["host-core-phase"]);
  } finally {
    warnings.mockRestore();
  }
});

test("deserializeConfigurationSnapshot validates v1 snapshots and rejects legacy shapes", () => {
  const { snapshot } = resolveConfigurationSnapshot(new ResourceRegistry(), {
    definition: { prompt: "Valid snapshot." },
    model: { provider: "test", id: "model" },
  });
  const roundTripped = deserializeConfigurationSnapshot(serializeConfigurationSnapshot(snapshot));
  expect(isConfigurationSnapshot(roundTripped)).toBe(true);
  expect(roundTripped).toEqual(snapshot);

  expect(() => deserializeConfigurationSnapshot("null")).toThrow(/invalid ConfigurationSnapshot/i);
  expect(() => deserializeConfigurationSnapshot("[]")).toThrow(/invalid ConfigurationSnapshot/i);
  expect(() => deserializeConfigurationSnapshot(JSON.stringify({ resources: {} }))).toThrow(/invalid ConfigurationSnapshot/i);
  expect(() => deserializeConfigurationSnapshot(JSON.stringify({ identity: "legacy-v0.50", definition: { name: "x", description: "x", prompt: "x" }, model: { provider: "t", id: "m" }, resourceView: {}, contexts: [], additionalContexts: [], resources: { tools: [], skills: [], revisions: {}, refs: {} } }))).toThrow(/invalid ConfigurationSnapshot/i);
  const corruptGenerationSnapshot = JSON.parse(serializeConfigurationSnapshot(snapshot)) as Record<string, unknown>;
  corruptGenerationSnapshot.generation = { temperature: "hot" };
  expect(() => deserializeConfigurationSnapshot(JSON.stringify(corruptGenerationSnapshot))).toThrow(/config\.generation\.temperature/i);
  expect(() => parseAgentConfig({ resources: {} })).toThrow();
});

test("Phase selection shorthand and object forms resolve entry and selected Phases", async () => {
  const warnings = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    const registry = new ResourceRegistry();
    const phase = (name: string) => ({
      name,
      description: `${name} phase`,
      content: `${name} body`,
      filePath: `<test-${name}>`,
      baseDir: "<test>",
    });
    await registry.load({
      kind: "phase",
      sourceId: "project-phases",
      allowCorePhaseOverrides: true,
      values: [phase("default"), phase("review"), phase("build")],
    });
    const fromMarkdown = [
      parseAgentDefinition("---\nname: array-removal\nphases: [review, -default]\n---\nP"),
      parseAgentDefinition("---\nname: empty-array\nphases: []\n---\nP"),
      parseAgentDefinition("---\nname: entry-only\nphases:\n  entry: review\n---\nP"),
      parseAgentDefinition("---\nname: entry-select\nphases:\n  entry: review\n  select: [review]\n---\nP"),
      parseAgentDefinition("---\nname: null-entry\nphases:\n  entry: null\n---\nP"),
      parseAgentDefinition("---\nname: parent-entry\nphases:\n  entry: build\n  select: [review, build]\n---\nP"),
    ];
    await registry.load({ kind: "agent", sourceId: "definitions", values: fromMarkdown });

    const model = { provider: "test", id: "model" };
    const resolve = (name: string, overridePhases?: NonNullable<AgentConfig["overrides"]>["phases"]) =>
      resolveConfigurationSnapshot(registry, {
        definition: name,
        ...(overridePhases === undefined ? {} : { overrides: { phases: overridePhases } }),
        model,
      }, { grants: [{ sourceId: "definitions", kinds: ["agent"] }, { sourceId: "project-phases", kinds: ["phase"] }] }).snapshot;

    const arrayRemoval = resolve("array-removal");
    expect(arrayRemoval.resources.phases.entries.some(({ definition }) => definition.name === "review")).toBe(true);
    expect(arrayRemoval.resources.phases.entries.some(({ definition }) => definition.name === "default")).toBe(false);

    const emptyArray = resolve("empty-array");
    expect(emptyArray.resources.phases.entries.some(({ definition }) => definition.name === "default")).toBe(true);
    expect(emptyArray.resources.phases.entries.some(({ definition }) => definition.name === "review")).toBe(false);
    expect(emptyArray.resources.phases.entryPhaseId).toBe("default");

    const entryOnly = resolve("entry-only");
    expect(entryOnly.resources.phases.entryPhaseId).toBe("review");

    const entrySelect = resolve("entry-select");
    expect(entrySelect.resources.phases.entries.some(({ definition }) => definition.name === "build")).toBe(false);
    expect(entrySelect.resources.phases.entryPhaseId).toBe("review");

    const nullEntry = resolve("null-entry");
    expect(nullEntry.resources.phases.entryPhaseId).toBe("default");

    const arrayOverride = resolve("parent-entry", ["review", "build"]);
    expect(arrayOverride.resources.phases.entryPhaseId).toBe("build");
  } finally {
    warnings.mockRestore();
  }
});
