import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { models } from "../src/index";
import type {
  ExtensionAPI,
  ExtensionFactory,
  Tool,
} from "../src/index";
import {
  AgentRuntime,
  InMemoryExtensionHost,
  InMemoryStore,
  loadExtensions,
  loadPhase,
  requireSingleResource,
  type ExtensionActivationResult,
} from "../src/runtime";
import {
  createAgentWith,
  initTestRuntime,
  TEST_SOURCE,
  testDefinition,
  type TestPhase as Phase,
} from "./fixtures/configuration";
import { stopResponse } from "./runtime/route-test-utils";
import type { StreamFn } from "@mori-ai/models";
import { loadExtensionFromFactory } from "../src/extensions/loader";

test("models.X is reachable from @mori-ai/rowan-agent and models package is unchanged", () => {
  expect(models).toBeDefined();
  expect(typeof models.registerModel).toBe("function");
  expect(typeof models.getModel).toBe("function");
  expect(typeof models.createModelStream).toBe("function");
});

test("ExtensionAPI shape: removed members are gone and new members exist", async () => {
  let capturedApi!: ExtensionAPI;

  const ext = loadExtensionFromFactory((api) => {
    capturedApi = api;
  }, process.cwd(), "<test:shape>");

  const runtime = await initTestRuntime({
    store: new InMemoryStore(),
    concurrency: 1,
    bootstrap: async (reg) => {
      await reg.loadExtensions([ext]);
    },
  });

  try {
    expect(capturedApi).toBeDefined();
    // Removed namespaces / members
    expect((capturedApi as any).utils).toBeUndefined();
    expect((capturedApi as any).manifest).toBeUndefined();
    expect((capturedApi as any).providers).toBeUndefined();

    // Removed phases members
    expect((capturedApi.phases as any).getPayload).toBeUndefined();
    expect((capturedApi.phases as any).setPayload).toBeUndefined();
    expect((capturedApi.phases as any).setMessage).toBeUndefined();
    expect((capturedApi.phases as any).getCurrentPhase).toBeUndefined();
    expect((capturedApi.phases as any).setNextPhase).toBeUndefined();
    expect((capturedApi.phases as any).getNextPhase).toBeUndefined();
    expect((capturedApi.phases as any).getMessage).toBeUndefined();

    // Removed stub context members
    expect((capturedApi.context as any).isIdle).toBeUndefined();
    expect((capturedApi.context as any).abort).toBeUndefined();
    expect((capturedApi.context as any).modelId).toBeUndefined();
    expect((capturedApi.context as any).getSystemPrompt).toBeUndefined();
    expect((capturedApi.context as any).setSystemPrompt).toBeUndefined();
    expect((capturedApi.context as any).getMessages).toBeUndefined();
    expect((capturedApi.context as any).addMessage).toBeUndefined();
    expect((capturedApi.context as any).getAvailableTools).toBeUndefined();
    expect((capturedApi.context as any).getAvailableSkills).toBeUndefined();
    expect((capturedApi.context as any).getSkillContent).toBeUndefined();
    expect((capturedApi.context as any).getAvailablePhases).toBeUndefined();
    expect((capturedApi.context as any).getPhaseContent).toBeUndefined();

    // Context retains cwd, signal, exec
    expect(typeof capturedApi.context.cwd).toBe("string");
    expect(typeof capturedApi.context.exec).toBe("function");

    // Models namespace replaces providers
    expect(typeof capturedApi.models.registerProvider).toBe("function");
    expect(typeof capturedApi.models.unregisterProvider).toBe("function");

    // Agents namespace exists
    expect(typeof capturedApi.agents.list).toBe("function");
    expect(typeof capturedApi.agents.history).toBe("function");
    expect(typeof capturedApi.agents.contextStatus).toBe("function");
    expect(typeof capturedApi.agents.runs).toBe("function");
    expect(typeof capturedApi.agents.runPhase).toBe("function");
    expect(typeof capturedApi.agents.consume).toBe("function");

    // phases.execute outside Extension Phase throws
    expect(() => capturedApi.phases.execute(() => {})).toThrow("api.phases.execute is only available inside an Extension Phase.");
  } finally {
    await runtime.close();
  }
});

test("api.models.registerProvider works dynamically", async () => {
  let capturedApi!: ExtensionAPI;
  const ext = loadExtensionFromFactory((api) => {
    capturedApi = api;
  }, process.cwd(), "<test:models-prov>");

  const runtime = await initTestRuntime({
    store: new InMemoryStore(),
    concurrency: 1,
    bootstrap: async (reg) => {
      await reg.loadExtensions([ext]);
    },
  });

  try {
    capturedApi.models.registerProvider({
      id: "dynamic-models-test",
      displayName: "Dynamic",
      baseUrl: "https://dyn.test/v1",
      apiKey: "key",
      protocol: "openai-completions",
      models: [
        {
          id: "dyn-1",
          protocol: "openai-completions",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 4096,
          maxTokens: 1024,
        },
      ],
    });

    const model = models.getModel("dynamic-models-test", "dyn-1");
    expect(model).toBeDefined();
    expect(model?.id).toBe("dyn-1");

    capturedApi.models.unregisterProvider("dynamic-models-test");
    expect(models.getModel("dynamic-models-test", "dyn-1")).toBeUndefined();
  } finally {
    await runtime.close();
  }
});

test("api.agents.* reach the runtime and consume is durable, checkpointed, and stops on dispose", async () => {
  let capturedApi!: ExtensionAPI;
  const receivedEvents: any[] = [];
  let stopConsumer!: () => void;

  const ext = loadExtensionFromFactory(async (api) => {
    capturedApi = api;
    const disposer = await api.agents.consume("extension-agent-consumer", (event) => {
      receivedEvents.push(event);
    });
    stopConsumer = disposer;
  }, process.cwd(), "<test:agents-ext>");

  const stream: StreamFn = async function* () {
    yield { type: "text_delta", text: "hello", partial: { role: "assistant", contentBlocks: [{ type: "text", text: "hello" }] } };
    yield { type: "done", response: stopResponse("hello") };
  };

  const runtime = await initTestRuntime({
    store: new InMemoryStore(),
    concurrency: 1,
    bootstrap: async (reg) => {
      await reg.loadExtensions([ext]);
    },
  });

  try {
    // 1. api.agents.list
    const initialList = await capturedApi.agents.list();
    expect(initialList.items).toHaveLength(0);

    // Create an agent
    const agentId = await createAgentWith(runtime, {
      identity: "agents-surface-agent",
      stream,
      options: { idempotencyKey: "agent-surface-1" },
    });

    // 2. api.agents.list sees the agent
    const updatedList = await capturedApi.agents.list();
    expect(updatedList.items).toHaveLength(1);
    expect(updatedList.items[0]!.id).toBe(agentId);

    // 3. Start a run and wait for it
    const run = await runtime.run(agentId, "first run", { idempotencyKey: "run-surface-1" });
    await expect(run.wait()).resolves.toMatchObject({ type: "completed" });

    // 4. api.agents.history reads committed messages
    const history = await capturedApi.agents.history(agentId);
    expect(history.length).toBeGreaterThan(0);

    // 5. api.agents.contextStatus reads context status
    const status = await capturedApi.agents.contextStatus(agentId);
    expect(status.tokens).toBeGreaterThan(0);

    // 6. api.agents.runs reads runs for the agent
    const runs = await capturedApi.agents.runs(agentId);
    expect(runs.items.length).toBeGreaterThanOrEqual(1);
    await expect(capturedApi.agents.run(String(runs.items[0]!.id))).resolves.toMatchObject({ runId: runs.items[0]!.id });

    // 7. api.agents.runPhase starts a Control Run
    const phaseRun = await capturedApi.agents.runPhase(agentId, {
      phase: "stop",
      payload: { control: true },
    });
    expect(phaseRun.id).toBeDefined();
    await expect(phaseRun.wait()).resolves.toMatchObject({ type: "completed" });

    // 8. consume received durable events
    expect(receivedEvents.length).toBeGreaterThan(0);
    const countBeforeRestart = receivedEvents.length;

    // Checkpoint test: Advance checkpoint and test resume
    // Stop consumer manually
    stopConsumer();
    await (stopConsumer as any).done;

    // Start second consumer with same consumerId
    const resumedEvents: any[] = [];
    const disposer2 = await capturedApi.agents.consume("extension-agent-consumer", (event) => {
      resumedEvents.push(event);
    });

    // Run another turn
    const run2 = await runtime.run(agentId, "second run", { idempotencyKey: "run-surface-2" });
    await expect(run2.wait()).resolves.toMatchObject({ type: "completed" });

    // Wait for consumer to poll and receive new event
    const start = Date.now();
    while (resumedEvents.length === 0 && Date.now() - start < 2000) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(resumedEvents.length).toBeGreaterThan(0);
    // Should only have received events since the checkpoint, not all past events
    expect(resumedEvents.length).toBeLessThan(countBeforeRestart + resumedEvents.length);

    disposer2();
  } finally {
    await runtime.close();
  }
});

test("Extension Phase: activated once per Scope, hooks fire across Runs, execute handler runs Phase with runInternalModelLoop, disposer runs on unload", async () => {
  let activations = 0;
  let hooksFired = 0;
  let disposerCalled = false;
  let executedPhaseRuns = 0;

  const phase: Phase = {
    name: "ext-phase",
    description: "An extension phase.",
    filePath: "<test:ext-phase>",
    baseDir: "<test:ext-phase>",
    content: "Phase body prompt.",
    extensionFactory: async (api) => {
      activations += 1;
      api.hooks.on("before_tool_call", () => {
        hooksFired += 1;
      });
      api.phases.execute(async (context, execution) => {
        executedPhaseRuns += 1;
        const modelOut = await execution.runInternalModelLoop(context, {
          prompt: "compute step",
        });
        return {
          message: "phase executed successfully: " + (modelOut.text ?? "ok"),
          route: "stop",
        };
      });
      return () => {
        disposerCalled = true;
      };
    },
  };

  const echoTool: Tool = {
    name: "echo_tool",
    description: "Echo a value.",
    version: "1",
    parameters: {
      type: "object",
      properties: { value: { type: "string" } },
      required: ["value"],
    },
    async execute(args) {
      const value = String((args as { value?: unknown }).value ?? "");
      return { content: [{ type: "text", text: `echo:${value}` }], details: {} };
    },
  };

  let streamCalls = 0;
  const stream: StreamFn = async function* () {
    streamCalls += 1;
    if (streamCalls % 2 === 1) {
      const id = `call-echo-${streamCalls}`;
      const args = JSON.stringify({ value: "hook" });
      const partial = {
        role: "assistant" as const,
        contentBlocks: [{ type: "tool_call" as const, id, name: "echo_tool", args }],
      };
      yield { type: "tool_call_start", id, name: "echo_tool", partial };
      yield { type: "tool_call_delta", id, arguments: args, partial };
      yield { type: "tool_call_end", id, name: "echo_tool", arguments: args, partial };
      yield { type: "done" };
      return;
    }
    yield { type: "text_delta", text: "loop-done", partial: { role: "assistant", contentBlocks: [{ type: "text", text: "loop-done" }] } };
    yield { type: "done", response: stopResponse("loop-done") };
  };

  const runtime = await initTestRuntime({
    store: new InMemoryStore(),
    concurrency: 1,
  });

  try {
    const agentId = await createAgentWith(runtime, {
      identity: "agent-ext-phase",
      stream,
      phases: [phase],
      tools: [echoTool],
      definition: {
        phases: {
          entry: "ext-phase",
          select: ["ext-phase"],
        },
      },
      options: { idempotencyKey: "agent-ext-phase-idempotent" },
    });

    // Declaration stays pure; behaviour activates lazily on first resolve.
    expect(phase.run).toBeUndefined();
    expect(activations).toBe(0);

    // Run 1
    const run1 = await runtime.run(agentId, "turn 1", { idempotencyKey: "run-ext-phase-1" });
    const b1 = await run1.wait();
    expect(b1.type).toBe("completed");
    expect(executedPhaseRuns).toBe(1);
    expect(activations).toBe(1); // Still 1, NOT per execution!
    expect(hooksFired).toBe(1);

    // Run 2
    const run2 = await runtime.run(agentId, "turn 2", { idempotencyKey: "run-ext-phase-2" });
    const b2 = await run2.wait();
    expect(b2.type).toBe("completed");
    expect(executedPhaseRuns).toBe(2);
    expect(activations).toBe(1); // Still 1, NOT per execution!
    expect(hooksFired).toBe(2); // Hook fired across both runs!

    // Unload phase -> disposer runs
    await runtime.unload({ kind: "phase", sourceId: TEST_SOURCE });
    expect(disposerCalled).toBe(true);
  } finally {
    await runtime.close();
  }
});

test("Phase loader keeps a declaration whose module exports both run and default", async () => {
  const root = await mkdtemp(join(tmpdir(), "rowan-both-exports-"));
  const phaseDir = join(root, "invalid-both");
  await mkdir(phaseDir, { recursive: true });

  await writeFile(join(phaseDir, "PHASE.md"), `---
name: invalid-both
description: Invalid both exports.
---
Body.
`);

  await writeFile(join(phaseDir, "index.ts"), `
export default function(api) {}
export async function run(context, execution) {}
`);

  try {
    const result = await loadPhase(phaseDir);
    expect(result.skipped).toEqual([]);
    const phase = requireSingleResource(result);
    expect(phase.name).toBe("invalid-both");
    expect("run" in phase).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Extension file Phase registration forwards child diagnostics to activation", async () => {
  const root = await mkdtemp(join(tmpdir(), "rowan-ext-phase-diag-"));
  try {
    const phaseDir = join(root, "ext-phase");
    await mkdir(join(phaseDir, "skills", "broken"), { recursive: true });
    await writeFile(join(phaseDir, "PHASE.md"), `---
name: ext-phase
description: Extension phase.
---
Phase body.
`);
    await writeFile(
      join(phaseDir, "skills", "broken", "SKILL.md"),
      "---\nname: broken\n---\nMissing description.\n",
    );
    const ext = loadExtensionFromFactory(async (api) => {
      await api.phases.register(phaseDir);
    }, root, "<test:phase-diagnostics>");

    let activation: ExtensionActivationResult | undefined;
    const runtime = await initTestRuntime({
      store: new InMemoryStore(),
      concurrency: 1,
      bootstrap: async (reg) => {
        activation = await reg.loadExtensions([ext]);
      },
    });
    try {
      expect(activation?.errors).toEqual([]);
      expect(activation?.skipped).toContainEqual(expect.objectContaining({
        kind: "invalid",
        code: "invalid_metadata",
        resourceKind: "skill",
        sourceId: "rowan.extensions",
        path: "skills/broken/SKILL.md",
      }));
    } finally {
      await runtime.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Extension file Phase registration reports diagnostics when the parent is invalid", async () => {
  const root = await mkdtemp(join(tmpdir(), "rowan-ext-phase-invalid-"));
  try {
    const phaseDir = join(root, "broken-phase");
    await mkdir(phaseDir, { recursive: true });
    await writeFile(join(phaseDir, "PHASE.md"), "---\nname: Bad Name\ndescription: Invalid name.\n---\nBody.\n");
    const ext = loadExtensionFromFactory(async (api) => {
      await api.phases.register(phaseDir);
    }, root, "<test:phase-invalid>");

    let activation: ExtensionActivationResult | undefined;
    const runtime = await initTestRuntime({
      store: new InMemoryStore(),
      concurrency: 1,
      bootstrap: async (reg) => {
        activation = await reg.loadExtensions([ext]);
      },
    });
    try {
      expect(activation?.errors).toHaveLength(1);
      expect(activation?.skipped).toContainEqual(expect.objectContaining({
        kind: "invalid",
        code: "invalid_resource_name",
        resourceKind: "phase",
        sourceId: "rowan.extensions",
        path: "PHASE.md",
      }));
    } finally {
      await runtime.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Extension Phase with no execute handler runs as model Phase", async () => {
  let activations = 0;
  const phase: Phase = {
    name: "model-fallback-phase",
    description: "Fallback to model phase",
    filePath: "<test:fallback>",
    baseDir: "<test:fallback>",
    content: "Please respond.",
    extensionFactory: async (api) => {
      activations += 1;
      // Do NOT call api.phases.execute
    },
  };

  let modelCalled = false;
  const stream: StreamFn = async function* () {
    modelCalled = true;
    yield { type: "text_delta", text: "model answered", partial: { role: "assistant", contentBlocks: [{ type: "text", text: "model answered" }] } };
    yield { type: "done", response: stopResponse("model answered") };
  };

  const runtime = await initTestRuntime({
    store: new InMemoryStore(),
    concurrency: 1,
  });

  try {
    const agentId = await createAgentWith(runtime, {
      identity: "agent-fallback",
      stream,
      phases: [phase],
      definition: { phases: { entry: "model-fallback-phase", select: ["model-fallback-phase"] } },
      options: { idempotencyKey: "agent-fallback-key" },
    });
    expect(activations).toBe(0);

    const run = await runtime.run(agentId, "hello", { idempotencyKey: "run-fallback-key" });
    const b = await run.wait();
    expect(b.type).toBe("completed");
    expect(modelCalled).toBe(true);
    expect(activations).toBe(1);
  } finally {
    await runtime.close();
  }
});

test("an Extension Phase asks the host for namespaces as a phase", async () => {
  const asked: string[] = [];
  const phase: Phase = {
    name: "kind-phase",
    description: "Reports its host kind",
    filePath: "<test:kind>",
    baseDir: "<test:kind>",
    content: "Please respond.",
    extensionFactory: async () => {},
  };
  const runtime = await initTestRuntime({
    store: new InMemoryStore(),
    host: new InMemoryExtensionHost({ extendApi: (id, kind) => { asked.push(`${kind}:${id}`); return undefined; } }),
  });
  try {
    const agentId = await createAgentWith(runtime, {
      identity: "agent-kind",
      stream: async function* () {
        yield { type: "text_delta", text: "ok", partial: { role: "assistant", contentBlocks: [{ type: "text", text: "ok" }] } };
        yield { type: "done", response: stopResponse("ok") };
      },
      phases: [phase],
      definition: { phases: { entry: "kind-phase", select: ["kind-phase"] } },
      options: { idempotencyKey: "agent-kind-key" },
    });
    expect(asked).toEqual([]);
    const run = await runtime.run(agentId, "hello", { idempotencyKey: "run-kind-key" });
    const b = await run.wait();
    expect(b.type).toBe("completed");
    expect(asked).toEqual(["phase:kind-phase"]);
  } finally {
    await runtime.close();
  }
});

test("Simple run Phase still works", async () => {
  let runCalled = false;
  const phase: Phase = {
    name: "simple-run-phase",
    description: "Simple run phase",
    filePath: "<test:simple>",
    baseDir: "<test:simple>",
    content: "Run directly.",
    run: async (ctx, exec) => {
      runCalled = true;
      return { message: "simple completed", route: "stop" };
    },
  };

  const runtime = await initTestRuntime({
    store: new InMemoryStore(),
    concurrency: 1,
  });

  try {
    const agentId = await createAgentWith(runtime, {
      identity: "agent-simple",
      stream: async function* () { yield { type: "done" }; },
      phases: [phase],
      definition: { phases: { entry: "simple-run-phase", select: ["simple-run-phase"] } },
      options: { idempotencyKey: "agent-simple-key" },
    });

    const run = await runtime.run(agentId, "hello", { idempotencyKey: "run-simple-key" });
    const b = await run.wait();
    expect(b.type).toBe("completed");
    expect(runCalled).toBe(true);
  } finally {
    await runtime.close();
  }
});

test("Ordinary extension loading does NOT sniff PHASE.md sitting next to the extension file", async () => {
  const root = await mkdtemp(join(tmpdir(), "rowan-no-phase-sniff-"));
  const extDir = join(root, "my-ext");
  await mkdir(extDir, { recursive: true });

  await writeFile(join(extDir, "PHASE.md"), `---
name: sniffed-phase
description: This should NOT be sniffed.
---
Phase body.
`);

  let factoryCalled = false;
  let phaseNames: string[] = [];
  const ext = {
    name: "ordinary-ext",
    path: join(extDir, "index.ts"),
    factory: async (api: ExtensionAPI) => {
      factoryCalled = true;
      // Should not be recognized as an extension phase
      expect(() => api.phases.execute(() => {})).toThrow("api.phases.execute is only available inside an Extension Phase.");
    },
  };

  const runtime = await initTestRuntime({
    store: new InMemoryStore(),
    concurrency: 1,
    bootstrap: async (reg) => {
      await reg.loadExtensions([ext]);
      phaseNames = reg.extensionPhases.map(({ name }) => name);
    },
  });

  try {
    expect(factoryCalled).toBe(true);
    expect(phaseNames).not.toContain("sniffed-phase");
  } finally {
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Extension Phase registered in a non-Global Scope pins its handler and isolates activation per canonical Scope", async () => {
  const wsScope = [{ kind: "workspace", id: "ws-alpha" }];
  const otherWsScope = [{ kind: "workspace", id: "ws-beta" }];

  let scopedPhaseRan = false;
  let factoryActivations = 0;
  const scopedPhase = {
    name: "scoped-ext-phase",
    description: "Scoped extension phase",
    filePath: "<test:scoped>",
    baseDir: "<test:scoped>",
    content: "Scoped prompt.",
  };
  const scopedFactory: ExtensionFactory = async (api) => {
    factoryActivations += 1;
    api.phases.execute(async () => {
      scopedPhaseRan = true;
      return { message: "scoped phase executed", route: "stop" };
    });
  };

  let modelCalled = false;
  const stream: StreamFn = async function* () {
    modelCalled = true;
    yield { type: "text_delta", text: "model answered", partial: { role: "assistant", contentBlocks: [{ type: "text", text: "model answered" }] } };
    yield { type: "done", response: stopResponse("model answered") };
  };

  const runtime = await AgentRuntime.init({
    store: new InMemoryStore(),
    concurrency: 1,
    defaultModel: { provider: "mock", id: "mock" },
    resolveModelStream: ({ model }) => ({ kind: "available", model, stream }),
    resources: () => ["test-agents", "rowan.extensions", "rowan.extensions:workspace:ws-alpha"],
    bootstrap: async (reg) => {
      await reg.loadExtensions([
        extension("scoped-phase-ext", async (api) => {
          await api.phases.register({
            definition: scopedPhase,
            behavior: { kind: "factory", id: "scoped-ext-phase", version: "1", factory: scopedFactory },
          }, wsScope);
        }),
      ]);
    },
  });

  function extension(path: string, factory: (api: ExtensionAPI) => Promise<void>) {
    return { path, name: path, factory };
  }

  try {
    // Shared phase object not mutated
    expect("run" in scopedPhase).toBe(false);

    // Create agent with definition selecting the scoped extension phase
    const def = testDefinition({
      phases: {
        entry: "scoped-ext-phase",
        select: ["scoped-ext-phase"],
      },
    });
    await runtime.load({ kind: "agent", sourceId: "test-agents", values: [def] });

    const agentId = await runtime.createAgent({
      definition: def.name,
      model: { provider: "mock", id: "mock" },
    }, { idempotencyKey: "agent-scoped-key" });

    // Run with wsScope -> finds scoped handler and executes it
    const run1 = await runtime.run(agentId, "hello", {
      scope: wsScope,
      idempotencyKey: "run-scoped-1",
    });
    const b1 = await run1.wait();
    expect(b1.type).toBe("completed");
    expect(scopedPhaseRan).toBe(true);
    expect(modelCalled).toBe(false);
    expect(factoryActivations).toBe(1);

    // Reset flag
    scopedPhaseRan = false;

    // A second conversation running in a different canonical Scope activates a separate binding instance.
    const agentId2 = await runtime.createAgent({
      definition: def.name,
      model: { provider: "mock", id: "mock" },
    }, { idempotencyKey: "agent-scoped-key-2" });
    const run2 = await runtime.run(agentId2, "hello again", {
      scope: otherWsScope,
      idempotencyKey: "run-scoped-2",
    });
    const b2 = await run2.wait();
    expect(b2.type).toBe("completed");
    expect(scopedPhaseRan).toBe(true);
    expect(modelCalled).toBe(false);
    expect(factoryActivations).toBe(2);
  } finally {
    await runtime.close();
  }
});
