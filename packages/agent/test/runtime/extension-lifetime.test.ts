import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  RuntimeBootstrapRegistry,
  RuntimeExtensionLifetime,
} from "../../src/runtime/extension-lifetime";
import { resolveConfigurationSnapshot } from "../../src/runtime/configuration-snapshot";
import { assembleRegisteredExtensions } from "../../src/runtime/extensions";
import type { ExtensionAPI, LoadedExtension } from "../../src/extensions";
import { toPhaseRegistration, type TestPhase as Phase } from "../fixtures/configuration";

const extension = (
  path: string,
  factory: LoadedExtension["factory"],
): LoadedExtension => ({ path, name: path, factory });

test("global Extension activation skips one failure and keeps successful contributions", async () => {
  const lifetime = new RuntimeExtensionLifetime();
  const result = await lifetime.activate([
    extension("good", (api) => {
      api.tools.register({
        name: "good_tool",
        description: "Good",
        version: "1",
        parameters: { type: "object", properties: {} },
        execute: async () => ({ content: [{ type: "text", text: "good" }] }),
      });
    }),
    extension("bad", (api) => {
      api.tools.register({
        name: "bad_tool",
        description: "Bad",
        version: "1",
        parameters: { type: "object", properties: {} },
        execute: async () => ({ content: [{ type: "text", text: "bad" }] }),
      });
      throw new Error("bad activation");
    }),
  ]);

  expect(result.active).toEqual(["good"]);
  expect(result.errors).toMatchObject([{ path: "bad", error: "bad activation" }]);
  expect(lifetime.tools().map(({ definition }) => definition.name)).toEqual(["good_tool"]);
  await lifetime.close();
});

test("global Extension activation freezes after bootstrap and disposes in reverse order", async () => {
  const disposed: string[] = [];
  const lifetime = new RuntimeExtensionLifetime();
  await lifetime.activate([
    extension("first", () => () => { disposed.push("first"); }),
    extension("second", () => () => { disposed.push("second"); }),
  ]);

  await expect(lifetime.activate([])).rejects.toMatchObject({ code: "extensions_frozen" });
  await lifetime.close();
  expect(disposed).toEqual(["second", "first"]);
  await lifetime.close();
});

test("bootstrap phase resources activate and unload through the discriminated API", async () => {
  const lifetime = new RuntimeExtensionLifetime();
  const registry = new RuntimeBootstrapRegistry(lifetime);
  const activations: string[] = [];
  const phase: Phase = {
    name: "bootstrap-phase",
    description: "Bootstrap phase",
    content: "Bootstrap content.",
    filePath: "<bootstrap-phase>",
    baseDir: "<bootstrap-phase>",
    extensionFactory: () => {
      activations.push("active");
      return () => {
        activations.push("disposed");
      };
    },
  };
  try {
    await registry.load({ kind: "phase", sourceId: "bootstrap", values: [toPhaseRegistration(phase)] });
    expect(activations).toEqual([]);

    const view = registry.resolveView({ agents: [], tools: [], skills: [], phases: ["bootstrap"] });
    const snapshot = view.phases.find((entry) => entry.definition.name === "bootstrap-phase");
    expect(snapshot?.binding).toEqual({ kind: "extension", id: "bootstrap-phase", version: "1" });
    const activated = await registry.phaseBindings.resolve(snapshot!.binding!, {
      agentId: "agt_bootstrap" as never,
      scope: [],
      origin: snapshot!.origin,
      signal: new AbortController().signal,
    });
    expect(activations).toEqual(["active"]);
    expect(activated.executor.kind).toBe("model");
    await activated.dispose();

    await registry.unload({ kind: "phase", sourceId: "bootstrap" });
    expect(activations).toEqual(["active", "disposed"]);
  } finally {
    await registry.closeExtensions();
  }
});

test("reloading a phase source replaces its active handler", async () => {
  const lifetime = new RuntimeExtensionLifetime();
  const registry = new RuntimeBootstrapRegistry(lifetime);
  const disposed: string[] = [];
  const createPhase = (message: string): Phase => ({
    name: "reload-phase",
    description: "Reloadable phase",
    content: "Reloadable content.",
    filePath: "<reload-phase>",
    baseDir: "<reload-phase>",
    extensionFactory: (api) => {
      api.phases.execute(() => ({ message }));
      return () => {
        disposed.push(message);
      };
    },
  });

  const resolveHandler = async () => {
    const view = registry.resolveView({ agents: [], tools: [], skills: [], phases: ["reload-source"] });
    const snapshot = view.phases.find((p) => p.definition.name === "reload-phase");
    expect(snapshot?.binding).toEqual({ kind: "extension", id: "reload-phase", version: "1" });
    const activated = await registry.phaseBindings.resolve(snapshot!.binding!, {
      agentId: "agt_reload" as never,
      scope: [],
      origin: snapshot!.origin,
      signal: new AbortController().signal,
    });
    if (activated.executor.kind !== "handler") throw new Error("Expected a handler executor");
    return { activated, run: activated.executor.run };
  };

  try {
    await registry.load({ kind: "phase", sourceId: "reload-source", values: [toPhaseRegistration(createPhase("old"))] });
    const first = await resolveHandler();
    expect(await first.run({} as never, {} as never)).toEqual({ message: "old" });
    await first.activated.dispose();

    await registry.load({ kind: "phase", sourceId: "reload-source", values: [toPhaseRegistration(createPhase("new"))] });
    const start = Date.now();
    while (disposed.length === 0 && Date.now() - start < 1000) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(disposed).toEqual(["old"]);
    const second = await resolveHandler();
    expect(second.activated).not.toBe(first.activated);
    expect(await second.run({} as never, {} as never)).toEqual({ message: "new" });
    await second.activated.dispose();
  } finally {
    await registry.closeExtensions();
  }
});

test("Extension registers a Skill directory, appears in resolved Definition context by name, and unregister / disposal removes it", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "rowan-skill-ext-"));
  const skillDir = join(tempDir, "custom-skill");
  await mkdir(skillDir, { recursive: true });
  await writeFile(
    join(skillDir, "SKILL.md"),
    "---\nname: custom-skill\ndescription: A custom extension skill.\n---\nSkill instructions.\n",
  );

  let capturedApi!: ExtensionAPI;
  const ext = extension("skill-ext", async (api) => {
    capturedApi = api;
    await api.skills.register(skillDir);
  });

  const lifetime = new RuntimeExtensionLifetime();
  const registry = new RuntimeBootstrapRegistry(lifetime);

  try {
    await registry.load({
      kind: "agent",
      sourceId: "definitions",
      values: [{
        name: "test-agent",
        description: "Test agent",
        prompt: "Prompt",
        skills: ["custom-skill"],
      }],
    });

    const activation = await registry.loadExtensions([ext]);
    expect(activation.active).toEqual(["skill-ext"]);
    expect(lifetime.skills().map((s) => s.name)).toEqual(["custom-skill"]);

    // Appears in resolved Definition context (selected by name)
    const { snapshot } = resolveConfigurationSnapshot(registry, {
      definition: "test-agent",
      model: { provider: "mock", id: "mock" },
    }, {
      grants: [
        { sourceId: "definitions", kinds: ["agent"] },
        { sourceId: "rowan.extensions", kinds: ["skill"] },
      ],
    });
    const assembly = await assembleRegisteredExtensions(snapshot, registry.extensionRunner);
    expect(assembly.context.skills.map((s) => s.name)).toEqual(["custom-skill"]);
    expect(assembly.context.skills[0].description).toBe("A custom extension skill.");

    // Unregister removes it from the runner
    capturedApi.skills.unregister("custom-skill");
    expect(lifetime.skills()).toEqual([]);
    expect(registry.extensionRunner.getSkills().find((s) => s.name === "custom-skill")).toBeUndefined();

    // Re-register and verify disposal removes it
    await capturedApi.skills.register(skillDir);
    expect(lifetime.skills().map((s) => s.name)).toEqual(["custom-skill"]);
    await registry.closeExtensions();
    expect(lifetime.skills()).toEqual([]);
    expect(registry.extensionRunner.getSkills().find((s) => s.name === "custom-skill")).toBeUndefined();
  } finally {
    await rm(tempDir, { recursive: true, force: true });
    await lifetime.close();
  }
});

test("Post-activation registrations and unregistrations reach the Registry and reflect in new snapshots", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "rowan-live-ext-"));
  const initialSkillDir = join(tempDir, "initial-skill");
  const freshSkillDir = join(tempDir, "fresh-skill");
  await mkdir(initialSkillDir, { recursive: true });
  await mkdir(freshSkillDir, { recursive: true });
  await writeFile(
    join(initialSkillDir, "SKILL.md"),
    "---\nname: initial-skill\ndescription: Initial skill.\n---\nInitial content.\n",
  );
  await writeFile(
    join(freshSkillDir, "SKILL.md"),
    "---\nname: fresh-skill\ndescription: Fresh skill.\n---\nFresh content.\n",
  );

  let capturedApi!: ExtensionAPI;
  const ext = extension("live-ext", async (api) => {
    capturedApi = api;
    api.tools.register({
      name: "initial_tool",
      description: "Initial tool description",
      version: "1",
      parameters: { type: "object" },
      execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
    });
    await api.skills.register(initialSkillDir);
  });

  const lifetime = new RuntimeExtensionLifetime();
  const registry = new RuntimeBootstrapRegistry(lifetime);

  try {
    await registry.load({
      kind: "agent",
      sourceId: "definitions",
      values: [{
        name: "test-agent",
        description: "Test agent",
        prompt: "Prompt",
      }],
    });

    await registry.loadExtensions([ext]);

    const grants = [
      { sourceId: "definitions", kinds: ["agent"] as const },
      { sourceId: "rowan.extensions", kinds: ["tool", "skill"] as const },
    ];
    const { snapshot: initialSnapshot } = resolveConfigurationSnapshot(registry, {
      definition: "test-agent",
      model: { provider: "mock", id: "mock" },
    }, { grants });

    expect(initialSnapshot.resources.tools.some((t) => t.definition.name === "initial_tool")).toBe(true);
    expect(initialSnapshot.resources.skills.some((s) => s.name === "initial-skill")).toBe(true);

    // From a config-changed-style callback after activation:
    capturedApi.config.changed(async () => {
      capturedApi.tools.unregister("initial_tool");
      capturedApi.skills.unregister("initial-skill");
      await capturedApi.skills.register(freshSkillDir);
    });

    // Trigger config change
    await registry.extensionRunner.notifyConfigChanged("live-ext", []);

    // Freshly resolved configuration snapshot reflects the update
    const { snapshot: updatedSnapshot } = resolveConfigurationSnapshot(registry, {
      definition: "test-agent",
      model: { provider: "mock", id: "mock" },
    }, { grants });

    expect(updatedSnapshot.resources.tools.some((t) => t.definition.name === "initial_tool")).toBe(false);
    expect(updatedSnapshot.resources.skills.some((s) => s.name === "initial-skill")).toBe(false);
    expect(updatedSnapshot.resources.skills.some((s) => s.name === "fresh-skill")).toBe(true);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
    await lifetime.close();
  }
});
