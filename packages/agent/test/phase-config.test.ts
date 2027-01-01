import { expect, test } from "bun:test";
import type { PhaseRegistrySnapshot, PhaseSnapshot } from "../src/runtime/phase-bindings";
import { createExtensionRunner } from "../src/extensions";
import type { LoadedExtension } from "../src/extensions";

const phaseFixture = (name: string): string => `${process.cwd()}/packages/agent/test/fixtures/phases/${name}`;

const phaseSnapshot = (name: string): PhaseSnapshot => ({
  definition: { name, description: `${name} phase`, filePath: "", baseDir: "", content: "" },
  origin: { kind: "inline", phaseName: name },
});

test("PhaseRegistrySnapshot is ordered with entryPhaseId", () => {
  const entries = [phaseSnapshot("a"), phaseSnapshot("b")];

  const registry: PhaseRegistrySnapshot = { entries, entryPhaseId: "a" };
  expect(registry.entryPhaseId).toBe("a");
  expect(registry.entries).toHaveLength(2);
  expect(registry.entries.map(({ definition }) => definition.name)).toEqual(["a", "b"]);
});

test("PhaseRegistrySnapshot supports null entryPhaseId", () => {
  const registry: PhaseRegistrySnapshot = { entries: [], entryPhaseId: null };
  expect(registry.entryPhaseId).toBeNull();
  expect(registry.entries).toHaveLength(0);
});

test("ExtensionRunner loads phases from extensions", async () => {
  const runner = createExtensionRunner();

  const ext: LoadedExtension = {
    path: "<test>",
    name: "test",
    factory: async (ctx) => {
      await ctx.phases.register(phaseFixture("custom"));
    },
  };

  await runner.loadExtensions([ext]);
  runner.bind();

  const phases = runner.getRegisteredPhases();
  expect(phases.some((p) => p.definition.name === "custom")).toBe(true);
  expect("id" in phases.find((p) => p.definition.name === "custom")!.definition).toBe(false);
  expect(phases.find((p) => p.definition.name === "custom")?.definition.name).toBe("custom");
});

test("ExtensionRunner rejects duplicate phase names", async () => {
  const runner = createExtensionRunner();

  const ext1: LoadedExtension = {
    path: "<test1>",
    name: "test1",
    factory: async (ctx) => {
      await ctx.phases.register(phaseFixture("dup"));
    },
  };

  const ext2: LoadedExtension = {
    path: "<test2>",
    name: "test2",
    factory: async (ctx) => {
      await ctx.phases.register(phaseFixture("dup"));
    },
  };

  await runner.loadExtensions([ext1]);
  try {
    await runner.loadExtensions([ext2]);
    expect(true).toBe(false); // Should not reach here
  } catch (error) {
    expect((error as Error).message).toContain("Duplicate phase name");
  }
});

test("ExtensionRunner rejects a missing phase bundle", async () => {
  const runner = createExtensionRunner();
  const extension: LoadedExtension = {
    path: "<invalid>",
    name: "invalid",
    factory: async (ctx) => {
      await ctx.phases.register(phaseFixture("missing"));
    },
  };

  await expect(runner.loadExtensions([extension])).rejects.toThrow();
});

test("ExtensionRunner requires a phase directory path", async () => {
  const runner = createExtensionRunner();
  const extension: LoadedExtension = {
    path: "<default-name>",
    name: "default-name",
    factory: async (ctx) => {
      await ctx.phases.register("");
    },
  };

  await expect(runner.loadExtensions([extension])).rejects.toThrow("directory path");
});
