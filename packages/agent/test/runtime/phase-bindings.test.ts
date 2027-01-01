import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StreamFn } from "@mori-ai/models";
import { AgentRuntime, InMemoryStore, SqliteStore, loadPhase } from "../../src/runtime";
import { createPhaseBindingRegistry, phaseModuleVersion, type PhaseActivationContext } from "../../src/runtime/phase-bindings";
import { assembleRegisteredExtensions } from "../../src/runtime/extensions";
import { RuntimeBootstrapRegistry } from "../../src/runtime/extension-lifetime";
import { deserializeConfigurationSnapshot, resolveConfigurationSnapshot, serializeConfigurationSnapshot } from "../../src/runtime/configuration-snapshot";
import { loadExtensionFromFactory } from "../../src/extensions/loader";
import { configuration, EMPTY_VIEW, initTestRuntime, testDefinition } from "../fixtures/configuration";
import { stopResponse } from "./route-test-utils";
import { fileURLToPath } from "node:url";

const definition = {
  name: "review",
  description: "Review a change.",
  content: "Visible declaration.",
  baseDir: "",
  filePath: "",
};
const source = { kind: "phase", sourceId: "review-source", name: "review" } as const;
const context: PhaseActivationContext = {
  agentId: "test-agent" as PhaseActivationContext["agentId"],
  origin: { kind: "source", ref: source },
  scope: [{ kind: "team", id: "test" }],
  signal: new AbortController().signal,
};
const selection = { entry: "review", select: ["review"] };
const model = { provider: "test", id: "model" };
const forbiddenModel: StreamFn = async function* () {
  throw new Error("Unexpected model fallback.");
};

async function writePhase(directory: string, code?: string) {
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "PHASE.md"), "---\nname: review\ndescription: Review a change.\n---\nPrivate declaration.\n");
  if (code !== undefined) await writeFile(join(directory, "index.ts"), code);
}

test("preview and default runtime load retain declarations without evaluating modules", async () => {
  const root = await mkdtemp(join(tmpdir(), "rowan-phase-preview-"));
  const directory = join(root, "review");
  const marker = join(root, "evaluated");
  let calls = 0;
  const runtime = await initTestRuntime({
    store: new InMemoryStore(),
    resources: () => ["agents", source.sourceId],
    stream: async function* () {
      calls++;
      yield { type: "done", response: stopResponse("declarative") };
    },
  });
  try {
    await writePhase(directory, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "yes"); export function run() { throw new Error("not enabled"); }`);
    const preview = await loadPhase(directory);
    expect(preview.values).toHaveLength(1);
    expect(preview.warnings).toContainEqual(expect.objectContaining({ code: "executable_disabled" }));
    const loaded = await runtime.load({ kind: "phase", sourceId: source.sourceId, directory });
    expect(loaded.warnings).toContainEqual(expect.objectContaining({ code: "executable_disabled" }));
    await runtime.load({ kind: "agent", sourceId: "agents", values: [testDefinition({ phases: selection })] });
    const config = configuration({ definition: "test", model });
    const agent = await runtime.createAgent(config);
    expect(await (await runtime.run(agent, "review", { idempotencyKey: "preview" })).wait()).toMatchObject({ type: "completed" });
    expect(calls).toBeGreaterThan(0);
    expect(await Bun.file(marker).exists()).toBe(false);
  } finally {
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("a fresh declarative runtime does not import jiti", async () => {
  const runtimeUrl = new URL("../../src/runtime.ts", import.meta.url).href;
  const fixtureUrl = new URL("../fixtures/configuration.ts", import.meta.url).href;
  const script = `
    import { mock } from "bun:test";
    let imports = 0;
    mock.module("jiti", () => {
      imports++;
      return { createJiti() { throw new Error("Unexpected jiti use"); } };
    });
    const { InMemoryStore } = await import(${JSON.stringify(runtimeUrl)});
    const { createAgentWith, initTestRuntime } = await import(${JSON.stringify(fixtureUrl)});
    const runtime = await initTestRuntime({ store: new InMemoryStore() });
    try {
      const agent = await createAgentWith(runtime, {
        identity: "declarative-no-import",
        stream: async function* () {
          yield { type: "done", response: { content: "done", toolCalls: [], stopReason: "stop" } };
        },
      });
      const boundary = await (await runtime.run(agent, "hello", { idempotencyKey: "no-import" })).wait();
      if (boundary.type !== "input_required" || imports !== 0) throw new Error(JSON.stringify({ boundary, imports }));
    } finally {
      await runtime.close();
    }
  `;
  const process = Bun.spawn([globalThis.process.execPath, "-e", script], { stderr: "pipe", stdout: "ignore" });
  const [code, stderr] = await Promise.all([process.exited, new Response(process.stderr).text()]);
  expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
});

test("escaping module symlinks are rejected before a binding is published", async () => {
  const root = await mkdtemp(join(tmpdir(), "rowan-phase-boundary-"));
  const directory = join(root, "review");
  const registry = new RuntimeBootstrapRegistry();
  try {
    await writePhase(directory);
    await writeFile(join(root, "outside.ts"), "export function run() {}");
    await symlink(join(root, "outside.ts"), join(directory, "index.ts"));
    const loaded = await registry.load({ kind: "phase", sourceId: source.sourceId, directory, allowExecutablePhases: true });
    expect(loaded.skipped).toContainEqual(expect.objectContaining({ code: "executable_load_failed" }));
    expect(registry.resolveView({ ...EMPTY_VIEW, phases: [source.sourceId] }).phases).toEqual([]);
  } finally {
    await registry.closeExtensions();
    await rm(root, { recursive: true, force: true });
  }
});

test.each(["custom", "dup", "review"])("authorised %s module activates from the real fixture", async (name) => {
  const registry = new RuntimeBootstrapRegistry();
  try {
    const directory = fileURLToPath(new URL(`../fixtures/phases/${name}/`, import.meta.url));
    await registry.load({ kind: "phase", sourceId: source.sourceId, directory, allowExecutablePhases: true });
    const [phase] = registry.resolveView({ ...EMPTY_VIEW, phases: [source.sourceId] }).phases;
    expect(phase?.binding?.kind).toBe("module");
    const active = await registry.phaseBindings.resolve(phase!.binding!, { ...context, origin: phase!.origin });
    try {
      expect(active.executor.kind).toBe("handler");
      if (active.executor.kind === "handler") {
        expect(await active.executor.run({} as never, {} as never)).toEqual({ message: "done", route: "stop" });
      }
    } finally {
      await active.dispose();
    }
  } finally {
    await registry.closeExtensions();
  }
});

test("directory Core overrides require an explicit grant; registered handlers are trusted", async () => {
  const root = await mkdtemp(join(tmpdir(), "rowan-phase-core-"));
  const directory = join(root, "stop");
  const registry = new RuntimeBootstrapRegistry();
  try {
    await mkdir(directory);
    await writeFile(join(directory, "PHASE.md"), "---\nname: stop\ndescription: Custom conclusion.\n---\nConclude.\n");
    const input = { kind: "phase", sourceId: source.sourceId, directory } as const;
    const denied = await registry.load(input);
    expect(denied.skipped).toContainEqual(expect.objectContaining({ code: "core_override_disabled" }));
    expect((await registry.load({ ...input, allowCorePhaseOverrides: true })).registered).toHaveLength(1);
    const trusted = await registry.load({
      kind: "phase", sourceId: source.sourceId, values: [{
        definition: { ...definition, name: "stop" },
        behavior: { kind: "handler", id: "custom-stop", version: "1", run: () => ({ message: "done" }) },
      }],
    });
    expect(trusted.registered).toHaveLength(1);
  } finally {
    await registry.closeExtensions();
    await rm(root, { recursive: true, force: true });
  }
});

test("version and content mismatches fail before the module loader is called", async () => {
  const root = await mkdtemp(join(tmpdir(), "rowan-phase-version-"));
  const directory = join(root, "review");
  const modulePath = join(directory, "index.ts");
  let imports = 0;
  const registry = createPhaseBindingRegistry({ loadModule: async () => {
    imports++;
    return { run() {} };
  } });
  try {
    await writePhase(directory, 'export { run } from "./dependency";');
    const dependency = join(directory, "dependency.ts");
    await writeFile(dependency, "export function run() {}");
    const ref = { kind: "module", id: modulePath, version: phaseModuleVersion(modulePath) } as const;
    registry.publish(source, "first", [{ ref, modulePath }]);
    await expect(registry.resolve({ ...ref, version: "other" }, context)).rejects.toMatchObject({ code: "phase_binding_unavailable" });
    await writeFile(dependency, "export function run() { return 'modified'; }");
    await expect(registry.resolve(ref, context)).rejects.toMatchObject({ code: "phase_binding_unavailable" });
    expect(imports).toBe(0);
  } finally {
    await registry.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("activation is single-flight; replace, unload and close dispose only after the last lease", async () => {
  const registry = createPhaseBindingRegistry();
  const ref = { kind: "extension", id: "review", version: "1" } as const;
  const disposed: string[] = [];
  const started: string[] = [];
  const binding = (revision: string) => ({
    ref,
    factory: async () => {
      started.push(revision);
      return () => { disposed.push(revision); };
    },
  });
  registry.publish(source, "first", [binding("first")]);
  const [first, second] = await Promise.all([
    registry.resolve(ref, context),
    registry.resolve(ref, { ...context, scope: [{ id: "test", kind: "team" }] }),
  ]);
  expect(started).toEqual(["first"]);
  await first.dispose();
  await first.dispose();
  registry.publish(source, "second", [binding("second")]);
  const current = await registry.resolve(ref, context);
  expect(disposed).toEqual([]);
  await second.dispose();
  await current.dispose();
  await registry.retireSource(source.sourceId, "phase", "");
  expect(disposed).toEqual(["first", "second"]);
  await expect(registry.resolve(ref, context)).rejects.toMatchObject({ code: "phase_binding_unavailable" });

  registry.publish(source, "third", [binding("third")]);
  const last = await registry.resolve(ref, context);
  const closing = registry.close();
  expect(disposed).toEqual(["first", "second"]);
  await last.dispose();
  await closing;
  expect(disposed).toEqual(["first", "second", "third"]);
});

test("invalid executable exports fail the run without a model fallback", async () => {
  const root = await mkdtemp(join(tmpdir(), "rowan-phase-invalid-"));
  const directory = join(root, "review");
  const runtime = await initTestRuntime({
    store: new InMemoryStore(),
    stream: forbiddenModel,
    resources: () => ["agents", source.sourceId],
  });
  try {
    await writePhase(directory, "export default function () {} export function run() {}");
    await runtime.load({ kind: "phase", sourceId: source.sourceId, directory, allowExecutablePhases: true });
    await runtime.load({ kind: "agent", sourceId: "agents", values: [testDefinition({ phases: selection })] });
    const agent = await runtime.createAgent(configuration({ definition: "test", model }));
    expect(await (await runtime.run(agent, "review", { idempotencyKey: "invalid-module" })).wait()).toMatchObject({
      type: "failed", failure: { message: expect.stringContaining("executable_load_failed") },
    });
  } finally {
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("a removed pinned phase fails without selecting a same-name alternative or calling the model", async () => {
  let visits = 0;
  const runtime = await initTestRuntime({
    store: new InMemoryStore(),
    stream: forbiddenModel,
    resources: () => ["agents", source.sourceId, "alternative"],
  });
  try {
    const primary = {
      kind: "handler",
      id: "review",
      version: "1",
      run: (_context: unknown, execution: { interaction: { request(input: unknown): { id: string }; answers(): Map<string, unknown>; suspend(): void } }) => {
        visits += 1;
        const req = execution.interaction.request({ id: "hold", kind: "confirmation", prompt: "Continue?" });
        if (!execution.interaction.answers().has(req.id)) execution.interaction.suspend();
        return { message: "primary implementation", route: "stop" };
      },
    } as const;
    const alternative = { kind: "handler", id: "review", version: "1", run: () => ({ message: "wrong implementation" }) } as const;
    await runtime.load({ kind: "phase", sourceId: source.sourceId, values: [{ definition, behavior: primary as never }] });
    await runtime.load({ kind: "phase", sourceId: "alternative", values: [{ definition, behavior: alternative }] });
    await runtime.load({ kind: "agent", sourceId: "agents", values: [testDefinition({ phases: selection })] });
    const agent = await runtime.createAgent(configuration({ definition: "test", model }));
    const run = await runtime.run(agent, "review", { idempotencyKey: "removed" });
    await expect(run.wait()).resolves.toMatchObject({ type: "input_required" });
    expect(visits).toBe(1);
    await runtime.unload({ kind: "phase", sourceId: source.sourceId });
    await run.respondInteraction({ interactionId: "hold", input: true });
    expect(await run.wait()).toMatchObject({
      type: "failed", failure: { code: "configuration_unavailable", message: expect.stringContaining("phase_binding_unavailable") },
    });
  } finally {
    await runtime.close();
  }
});

test("pinned Tool failure is terminal rather than a model-visible Tool error", async () => {
  let calls = 0;
  const approveExt = loadExtensionFromFactory((api) => {
    api.hooks.on("before_tool_call", (event) => {
      if (event.tool.name !== "probe") return { allow: true };
      if (event.answer !== undefined) return { allow: true };
      return { interaction: { kind: "confirmation", prompt: "Approve probe?" } };
    });
  }, process.cwd(), "<test:approve-probe>");
  const runtime = await initTestRuntime({
    store: new InMemoryStore(),
    resources: () => ["agents", "primary", "alternative", "rowan.extensions"],
    bootstrap: async (registry) => {
      await registry.loadExtensions([approveExt]);
    },
    stream: async function* () {
      calls++;
      yield { type: "done", response: {
        content: "", toolCalls: [{ id: "probe-call", name: "probe", arguments: "{}" }], stopReason: "tool_use",
      } };
    },
  });
  try {
    const primaryTool = {
      name: "probe", description: "Probe.", version: "1", parameters: { type: "object" } as const,
      execute: async () => ({ content: [{ type: "text" as const, text: "primary" }] }),
    };
    const altTool = {
      name: "probe", description: "Probe.", version: "1", parameters: { type: "object" } as const,
      execute: async () => { throw new Error("Wrong source executed."); },
    };
    await runtime.load({ kind: "tool", sourceId: "primary", values: [primaryTool] });
    await runtime.load({ kind: "tool", sourceId: "alternative", values: [altTool] });
    await runtime.load({ kind: "agent", sourceId: "agents", values: [testDefinition({ tools: ["probe"] })] });
    const agent = await runtime.createAgent(configuration({ definition: "test", model }));
    const run = await runtime.run(agent, "probe", { idempotencyKey: "missing-tool" });
    const boundary = await run.wait();
    expect(boundary.type).toBe("input_required");
    if (boundary.type !== "input_required") return;
    await runtime.unload({ kind: "tool", sourceId: "primary" });
    await run.respondInteraction({ interactionId: boundary.interactions[0]!.id, input: "yes" });
    expect(await run.wait()).toMatchObject({
      type: "failed", failure: { code: "execution_failed", details: { code: "tool_binding_unavailable" } },
    });
    expect(calls).toBe(1);
  } finally {
    await runtime.close();
  }
});

test("bundled declarations win, round-trip as JSON and survive SQLite restart without their tree", async () => {
  const root = await mkdtemp(join(tmpdir(), "rowan-phase-restart-"));
  const directory = join(root, "writer");
  const filename = join(root, "store.sqlite");
  const phaseDirectory = join(directory, "phases", "review");
  await writePhase(phaseDirectory);
  const skillDirectory = join(phaseDirectory, "skills", "accuracy");
  await mkdir(skillDirectory, { recursive: true });
  await writeFile(join(skillDirectory, "SKILL.md"), "---\nname: accuracy\ndescription: Verify findings.\n---\nVerify all findings.\n");
  await writeFile(join(directory, "AGENT.md"), "---\nname: writer\ndescription: Writes changes.\nphases:\n  entry: review\n  select: [review]\n---\nWrite a change.\n");
  const calls: string[] = [];
  const requests: string[] = [];
  const createApprovalExt = () => loadExtensionFromFactory((api) => {
    api.hooks.on("before_tool_call", (event) => {
      if (event.tool.name !== "probe") return { allow: true };
      if (event.answer !== undefined) return { allow: true };
      return { interaction: { kind: "confirmation", prompt: "Approve probe after restart?" } };
    });
  }, process.cwd(), "<test:restart-approve>");
  const stream: StreamFn = async function* (request) {
    requests.push(JSON.stringify(request.messages));
    if (requests.length === 1) {
      yield { type: "done", response: {
        content: "", toolCalls: [{ id: "probe-after-restart", name: "probe", arguments: "{}" }], stopReason: "tool_use",
      } };
    } else {
      yield { type: "done", response: stopResponse("restored") };
    }
  };
  const resolveModelStream = () => ({ kind: "available" as const, model, stream });
  const tool = {
    name: "probe", description: "Probe.", version: "pinned", parameters: { type: "object" } as const,
    present: () => { calls.push("present"); },
    execute: async () => {
      calls.push("execute");
      return { content: [{ type: "text" as const, text: "exact tool" }] };
    },
  };
  const store = new SqliteStore(filename);
  let runtime: AgentRuntime | undefined;
  let restartedStore: SqliteStore | undefined;
  const registry = new RuntimeBootstrapRegistry();
  try {
    runtime = await AgentRuntime.init({
      store,
      defaultModel: model,
      resolveModelStream,
      resources: () => ["writers", source.sourceId, "tools", "rowan.extensions"],
      bootstrap: async (bootstrap) => {
        await bootstrap.loadExtensions([createApprovalExt()]);
      },
    });
    const agentSource = { kind: "agent", sourceId: "writers", directory } as const;
    const phaseSource = { kind: "phase", sourceId: source.sourceId, values: [definition] } as const;
    const toolSource = { kind: "tool", sourceId: "tools", values: [tool] } as const;
    await runtime.load(agentSource);
    await runtime.load(phaseSource);
    await runtime.load(toolSource);
    await registry.load(agentSource);
    await registry.load(phaseSource);
    await registry.load(toolSource);
    const config = configuration({ definition: "writer", model });
    const { snapshot } = resolveConfigurationSnapshot(registry, config, {
      grants: [
        { sourceId: "writers", kinds: ["agent"] },
        { sourceId: source.sourceId, kinds: ["phase"] },
        { sourceId: "tools", kinds: ["tool"] },
      ],
    });
    const json = serializeConfigurationSnapshot(snapshot);
    const restored = deserializeConfigurationSnapshot(json);
    expect(serializeConfigurationSnapshot(restored)).toBe(json);
    expect(snapshot.resources.phases.entries.find((phase) => phase.definition.name === "review")).toMatchObject({
      definition: {
        content: expect.stringContaining("Private declaration."),
        bundledSkills: [expect.objectContaining({ name: "accuracy" })],
      },
      origin: { kind: "agent", owner: { sourceId: "writers", name: "writer" } },
    });
    expect(snapshot.resources.tools.find((entry) => entry.definition.name === "probe")?.binding.version).toBe("pinned");
    const missing = await assembleRegisteredExtensions(snapshot, registry.extensionRunner, {
      resolveTool: () => undefined,
    });
    const missingTool = missing.context.tools.find(({ name }) => name === "probe")!;
    await expect(missingTool.execute({}, {} as never, new AbortController().signal)).rejects.toMatchObject({ code: "tool_binding_unavailable" });
    await missing.dispose();
    const agent = await runtime.createAgent(config);
    const initialRun = await runtime.run(agent, "review before restart", { idempotencyKey: "restart-initial" });
    const boundary = await initialRun.wait();
    expect(boundary.type).toBe("input_required");
    if (boundary.type !== "input_required") return;
    const interactionId = boundary.interactions[0]!.id;
    await runtime.close();
    runtime = undefined;
    store.close();
    await rm(directory, { recursive: true });

    restartedStore = new SqliteStore(filename);
    runtime = await AgentRuntime.init({
      store: restartedStore,
      defaultModel: model,
      resolveModelStream,
      resources: () => ["writers", "tools", "alternative", source.sourceId, "rowan.extensions"],
      bootstrap: async (bootstrap) => {
        await bootstrap.loadExtensions([createApprovalExt()]);
        await bootstrap.load(toolSource);
        await bootstrap.load({
          kind: "tool", sourceId: "alternative", values: [{
            ...tool,
            execute: async () => { throw new Error("Wrong tool source."); },
          }],
        });
        await bootstrap.load({ ...phaseSource, values: [{ ...definition, content: "Changed live declaration." }] });
      },
    });
    const resumed = runtime.getRun(initialRun.id);
    await resumed.respondInteraction({ interactionId, input: "yes" });
    expect(await resumed.wait()).toMatchObject({ type: "completed" });
    expect(calls).toContain("present");
    expect(calls.filter((call) => call === "execute")).toEqual(["execute"]);
    expect(requests[1]).toContain("Private declaration.");
    expect(requests[1]).not.toContain("Changed live declaration.");
  } finally {
    await runtime?.close();
    await registry.closeExtensions();
    if (restartedStore) restartedStore.close();
    else store.close();
    await rm(root, { recursive: true, force: true });
  }
});
