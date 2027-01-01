import { expect, test } from "bun:test";
import { scopeKey } from "../../src/extensions/host";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StreamFn } from "@mori-ai/models";
import {
  AgentRuntime,
  InMemoryExtensionHost,
  InMemoryStore,
  loadPhase,
  requireSingleResource,
  type ExtensionHost,
  type LoadedExtension,
} from "@mori-ai/rowan-agent/runtime";
import type {
  ExtensionAPI,
  ExtensionFactory,
  RunEndEvent,
  RunStartEvent,
  ScopeRef,
} from "@mori-ai/rowan-agent";
import { createExtensionRunner } from "../../src/extensions";
import { createAgentWith, initTestRuntime, type TestPhase as Phase } from "../fixtures/configuration";
import { stopResponse } from "./route-test-utils";

function simpleAgent(
  runtime: AgentRuntime,
  stream: StreamFn,
  options: NonNullable<Parameters<AgentRuntime["createAgent"]>[1]> = {},
) {
  return createAgentWith(runtime, { identity: "host-test-v1", stream, options });
}

function createSimpleStream(content = "done"): StreamFn {
  return async function* () {
    yield { type: "start", partial: { role: "assistant", contentBlocks: [] } };
    yield { type: "text_delta", text: content, partial: { role: "assistant", contentBlocks: [{ type: "text", text: content }] } };
    yield { type: "done", response: stopResponse(content) };
  };
}

function createToolStream(toolName: string, toolArgs: Record<string, unknown> = {}): StreamFn {
  let callCount = 0;
  return async function* () {
    callCount += 1;
    if (callCount === 1) {
      const id = "call-1";
      const args = JSON.stringify(toolArgs);
      const partial = {
        role: "assistant" as const,
        contentBlocks: [{ type: "tool_call" as const, id, name: toolName, args }],
      };
      yield { type: "tool_call_start", id, name: toolName, partial };
      yield { type: "tool_call_delta", id, arguments: args, partial };
      yield { type: "tool_call_end", id, name: toolName, arguments: args, partial };
      yield { type: "done" };
      return;
    }
    yield { type: "text_delta", text: "done", partial: { role: "assistant", contentBlocks: [{ type: "text", text: "done" }] } };
    yield { type: "done", response: stopResponse("done") };
  };
}

test("config get scoped to own id and changed fires on scope change", async () => {
  const team = { kind: "team", id: "team-1" };
  const project = { kind: "project", id: "proj-1" };
  const host = new InMemoryExtensionHost({
    configs: {
      [scopeKey([])]: {
        "alpha-ext": { setting: "alpha-global", common: 1 },
        "beta-ext": { setting: "beta-global" },
      },
      [scopeKey([team])]: {
        "alpha-ext": { teamSetting: "alpha-team", common: 2 },
      },
      [scopeKey([team, project])]: {
        "alpha-ext": { projectSetting: "alpha-proj", common: 3 },
      },
    },
  });

  let alphaGlobalConfig: unknown;
  let alphaTeamConfig: unknown;
  let alphaProjectConfig: unknown;
  let betaGlobalConfig: unknown;
  const alphaChangedScopes: ScopeRef[] = [];
  const betaChangedScopes: ScopeRef[] = [];

  const alphaExt: LoadedExtension = {
    path: "alpha-ext",
    id: "alpha-ext",
    name: "alpha-ext",
    factory: (api) => {
      api.config.changed((scope) => {
        alphaChangedScopes.push(scope);
      });
      api.hooks.on("run_start", async () => {
        alphaGlobalConfig = await api.config.get();
        alphaTeamConfig = await api.config.get([{ kind: "team", id: "team-1" }]);
        alphaProjectConfig = await api.config.get([
          { kind: "team", id: "team-1" },
          { kind: "project", id: "proj-1" },
        ]);
      });
    },
  };

  const betaExt: LoadedExtension = {
    path: "beta-ext",
    id: "beta-ext",
    name: "beta-ext",
    factory: (api) => {
      api.config.changed((scope) => {
        betaChangedScopes.push(scope);
      });
      api.hooks.on("run_start", async () => {
        betaGlobalConfig = await api.config.get();
      });
    },
  };

  const runtime = await initTestRuntime({
    host,
    store: new InMemoryStore(),
    concurrency: 1,
    bootstrap: async (registry) => {
      await registry.loadExtensions([alphaExt, betaExt]);
    },
  });

  try {
    const agentId = await simpleAgent(runtime, createSimpleStream());
    const run = await runtime.run(agentId, "test", { idempotencyKey: "run-config-1" });
    await run.wait();

    // Verify alpha extension gets its layered config
    expect(alphaGlobalConfig).toEqual({ setting: "alpha-global", common: 1 });
    expect(alphaTeamConfig).toEqual({
      setting: "alpha-global",
      teamSetting: "alpha-team",
      common: 2,
    });
    expect(alphaProjectConfig).toEqual({
      setting: "alpha-global",
      teamSetting: "alpha-team",
      projectSetting: "alpha-proj",
      common: 3,
    });

    // Verify beta extension gets its own config only
    expect(betaGlobalConfig).toEqual({ setting: "beta-global" });

    // Verify change notification fires ONLY for the changed extension
    host.setConfig("alpha-ext", { newSetting: true }, [{ kind: "team", id: "team-1" }]);
    expect(alphaChangedScopes).toEqual([[{ kind: "team", id: "team-1" }]]);
    expect(betaChangedScopes).toEqual([]);

    host.setConfig("beta-ext", { updatedBeta: true }, []);
    expect(betaChangedScopes).toEqual([[]]);
    expect(alphaChangedScopes).toHaveLength(1);
  } finally {
    await runtime.close();
  }
});

test("run state is isolated per extension and dropped after run end", async () => {
  let ext1SeenByExt2: unknown = "not-checked";
  let ext1PostEndState: unknown = "not-checked";
  let ext1RunEndState: unknown = "not-checked";
  let capturedRunId = "";
  let ext1ApiRef: import("../../src").ExtensionAPI | undefined;

  const ext1: LoadedExtension = {
    path: "ext-1",
    id: "ext-1",
    name: "ext-1",
    factory: (api) => {
      ext1ApiRef = api;
      api.hooks.on("run_start", async (event) => {
        capturedRunId = event.runId;
        await api.state.run(event.runId).set("key1", "val1");
      });
      api.hooks.on("run_end", async (event) => {
        ext1RunEndState = await api.state.run(event.runId).get("key1");
      });
    },
  };

  const ext2: LoadedExtension = {
    path: "ext-2",
    id: "ext-2",
    name: "ext-2",
    factory: (api) => {
      api.hooks.on("run_start", async (event) => {
        ext1SeenByExt2 = await api.state.run(event.runId).get("key1");
        await api.state.run(event.runId).set("key1", "ext2-val");
      });
    },
  };

  const runtime = await initTestRuntime({
    store: new InMemoryStore(),
    concurrency: 1,
    bootstrap: async (registry) => {
      await registry.loadExtensions([ext1, ext2]);
    },
  });

  try {
    const agentId = await simpleAgent(runtime, createSimpleStream());
    const run = await runtime.run(agentId, "test", { idempotencyKey: "run-state-1" });
    await run.wait();

    // ext2 must not see ext1's run state
    expect(ext1SeenByExt2).toBeUndefined();

    // During run_end, run state was still accessible
    expect(ext1RunEndState).toBe("val1");

    // After run completes, run state is dropped
    ext1PostEndState = await ext1ApiRef?.state.run(capturedRunId).get("key1");
    expect(ext1PostEndState).toBeUndefined();
  } finally {
    await runtime.close();
  }
});

test("agent state persists through the host and is private per extension", async () => {
  let extYSeenCounter: unknown = "not-checked";
  let extXSeenCounterRun2: unknown = "not-checked";

  const extX: LoadedExtension = {
    path: "ext-x",
    id: "ext-x",
    name: "ext-x",
    factory: (api) => {
      api.hooks.on("run_start", async (event) => {
        const current = await api.state.agent(event.agentId).get("counter");
        if (current === undefined) {
          await api.state.agent(event.agentId).set("counter", 100);
        } else {
          extXSeenCounterRun2 = current;
          await api.state.agent(event.agentId).set("counter", (current as number) + 50);
        }
      });
    },
  };

  const extY: LoadedExtension = {
    path: "ext-y",
    id: "ext-y",
    name: "ext-y",
    factory: (api) => {
      api.hooks.on("run_start", async (event) => {
        extYSeenCounter = await api.state.agent(event.agentId).get("counter");
      });
    },
  };

  const host = new InMemoryExtensionHost();
  const runtime = await initTestRuntime({
    host,
    store: new InMemoryStore(),
    concurrency: 1,
    bootstrap: async (registry) => {
      await registry.loadExtensions([extX, extY]);
    },
  });

  try {
    const agentId = await simpleAgent(runtime, createSimpleStream());

    // Run 1: ext-x sets counter to 100, ext-y cannot see it
    const run1 = await runtime.run(agentId, "run-1", { idempotencyKey: "run-agent-state-1" });
    await run1.wait();

    expect(extYSeenCounter).toBeUndefined();
    expect(host.getAgentState("ext-x", agentId, "counter")).toBe(100);
    expect(host.getAgentState("ext-y", agentId, "counter")).toBeUndefined();

    // Run 2: ext-x reads counter 100, updates to 150
    const run2 = await runtime.run(agentId, "run-2", { idempotencyKey: "run-agent-state-2" });
    await run2.wait();

    expect(extXSeenCounterRun2).toBe(100);
    expect(host.getAgentState("ext-x", agentId, "counter")).toBe(150);
  } finally {
    await runtime.close();
  }
});

test("api.state.global() values are read back through a new extension instance on the same host and isolated per extension id", async () => {
  let ext1FirstRunRead: any;
  let ext2FirstRunRead: any;
  let ext1SecondInstanceRead: any;
  let ext2SecondInstanceRead: any;

  const ext1Factory: ExtensionFactory = async (api) => {
    ext1FirstRunRead = await api.state.global().get("registry");
    await api.state.global().set("registry", { endpoint: "https://ext1.example.com", models: ["m1", "m2"] });
  };

  const ext2Factory: ExtensionFactory = async (api) => {
    ext2FirstRunRead = await api.state.global().get("registry");
    await api.state.global().set("registry", { endpoint: "https://ext2.example.com", models: ["m3"] });
  };

  const host = new InMemoryExtensionHost();

  // Instance 1: boot runtime with ext1 and ext2, writing their global state
  const runtime1 = await initTestRuntime({
    host,
    store: new InMemoryStore(),
    concurrency: 1,
    bootstrap: async (registry) => {
      await registry.loadExtensions([
        { path: "ext-1", id: "ext-1", name: "ext-1", factory: ext1Factory },
        { path: "ext-2", id: "ext-2", name: "ext-2", factory: ext2Factory },
      ]);
    },
  });

  await runtime1.close();

  // Verify host received values under respective extension IDs
  expect(ext1FirstRunRead).toBeUndefined();
  expect(ext2FirstRunRead).toBeUndefined();
  expect(host.getGlobalState("ext-1", "registry")).toEqual({ endpoint: "https://ext1.example.com", models: ["m1", "m2"] });
  expect(host.getGlobalState("ext-2", "registry")).toEqual({ endpoint: "https://ext2.example.com", models: ["m3"] });

  // Instance 2: boot a new runtime instance sharing the same host
  const ext1NewInstance: ExtensionFactory = async (api) => {
    ext1SecondInstanceRead = await api.state.global().get("registry");
  };

  const ext2NewInstance: ExtensionFactory = async (api) => {
    ext2SecondInstanceRead = await api.state.global().get("registry");
    // Verify delete works on global state
    await api.state.global().delete("registry");
  };

  const runtime2 = await initTestRuntime({
    host,
    store: new InMemoryStore(),
    concurrency: 1,
    bootstrap: async (registry) => {
      await registry.loadExtensions([
        { path: "ext-1", id: "ext-1", name: "ext-1", factory: ext1NewInstance },
        { path: "ext-2", id: "ext-2", name: "ext-2", factory: ext2NewInstance },
      ]);
    },
  });

  await runtime2.close();

  // Values are read back through the new extension instances and isolated per extension id
  expect(ext1SecondInstanceRead).toEqual({ endpoint: "https://ext1.example.com", models: ["m1", "m2"] });
  expect(ext2SecondInstanceRead).toEqual({ endpoint: "https://ext2.example.com", models: ["m3"] });

  // Ext-2 delete did not affect ext-1
  expect(host.getGlobalState("ext-1", "registry")).toEqual({ endpoint: "https://ext1.example.com", models: ["m1", "m2"] });
  expect(host.getGlobalState("ext-2", "registry")).toBeUndefined();
});

test("run_start and run_end fire with specified payloads", async () => {
  let startPayload: RunStartEvent | undefined;
  let endPayload: RunEndEvent | undefined;

  const observerExt: LoadedExtension = {
    path: "observer-ext",
    id: "observer-ext",
    name: "observer-ext",
    factory: (api) => {
      api.hooks.on("run_start", (event) => {
        startPayload = event;
      });
      api.hooks.on("run_end", (event) => {
        endPayload = event;
      });
    },
  };

  const runtime = await initTestRuntime({
    store: new InMemoryStore(),
    concurrency: 1,
    bootstrap: async (registry) => {
      await registry.loadExtensions([observerExt]);
    },
  });

  try {
    const agentId = await simpleAgent(runtime, createSimpleStream());
    const run = await runtime.run(agentId, "test prompt", {
      idempotencyKey: "run-lifecycle-1",
      metadata: { teamId: "t-1", projectId: "p-1", label: "experiment" },
    });
    await run.wait();

    expect(startPayload).toBeDefined();
    expect(startPayload?.runId).toBe(run.id);
    expect(startPayload?.agentId).toBe(agentId);
    expect(startPayload?.metadata).toMatchObject({ teamId: "t-1", projectId: "p-1", label: "experiment" });
    expect(startPayload?.turn).toEqual({ content: "test prompt" });

    expect(endPayload).toBeDefined();
    expect(endPayload?.runId).toBe(run.id);
    expect(endPayload?.agentId).toBe(agentId);
    expect(endPayload?.outcome).toBeDefined();
  } finally {
    await runtime.close();
  }
});

test("run_end fires on cancelled run", async () => {
  let endPayload: RunEndEvent | undefined;

  const observerExt: LoadedExtension = {
    path: "cancel-observer-ext",
    id: "cancel-observer-ext",
    name: "cancel-observer-ext",
    factory: (api) => {
      api.hooks.on("run_end", (event) => {
        endPayload = event;
      });
    },
  };

  const runtime = await initTestRuntime({
    store: new InMemoryStore(),
    concurrency: 1,
    bootstrap: async (registry) => {
      await registry.loadExtensions([observerExt]);
    },
  });

  try {
    let streamStarted!: () => void;
    const started = new Promise<void>((resolve) => { streamStarted = resolve; });
    const blockingStream: StreamFn = async function* (_request, rawCtx) {
      streamStarted();
      const signal = (rawCtx as { signal?: AbortSignal })?.signal;
      await new Promise<void>((resolve) => {
        if (signal?.aborted) resolve();
        else signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      yield { type: "done", response: stopResponse("cancelled") };
    };
    const agentId = await simpleAgent(runtime, blockingStream);
    const run = await runtime.run(agentId, "test prompt", { idempotencyKey: "run-cancel-1" });
    await started;
    await run.cancel("test cancellation");

    expect(endPayload).toBeDefined();
    expect(endPayload?.runId).toBe(run.id);
    expect(endPayload?.agentId).toBe(agentId);
    expect((endPayload?.outcome as { status?: string })?.status).toBe("cancelled");
  } finally {
    await runtime.close();
  }
});

test("tool-call events carry scope and turn", async () => {
  let beforeScope: ScopeRef | undefined;
  let beforeTurn: unknown;
  let afterScope: ScopeRef | undefined;
  let afterTurn: unknown;

  const toolExt: LoadedExtension = {
    path: "tool-ext",
    id: "tool-ext",
    name: "tool-ext",
    factory: (api) => {
      api.tools.register({
        name: "inspect_tool",
        description: "Inspect context tool",
        version: "1",
        parameters: { type: "object", properties: { input: { type: "string" } } },
        execute: async () => ({ content: [{ type: "text", text: "inspected" }] }),
      });
      api.hooks.on("before_tool_call", (event) => {
        beforeScope = event.scope;
        beforeTurn = event.turn;
        return { allow: true };
      });
      api.hooks.on("after_tool_call", (event) => {
        afterScope = event.scope;
        afterTurn = event.turn;
      });
    },
  };

  const runtime = await initTestRuntime({
    store: new InMemoryStore(),
    concurrency: 1,
    bootstrap: async (registry) => {
      await registry.loadExtensions([toolExt]);
    },
  });

  try {
    const stream = createToolStream("inspect_tool", { input: "hello" });
    const agentId = await simpleAgent(runtime, stream);
    const testScope = [
      { kind: "team", id: "team-alpha" },
      { kind: "project", id: "proj-beta" },
    ];
    const run = await runtime.run(agentId, "run input", {
      idempotencyKey: "run-tool-scope-1",
      scope: testScope,
    });
    await run.wait();

    expect(beforeScope).toEqual(testScope);
    expect(beforeTurn).toEqual({ content: "run input" });

    expect(afterScope).toEqual(testScope);
    expect(afterTurn).toEqual({ content: "run input" });
  } finally {
    await runtime.close();
  }
});

test("default in-memory host works when host is omitted", async () => {
  let extSeenHostConfig: unknown;
  let extSeenAgentState: unknown;

  const testExt: LoadedExtension = {
    path: "default-host-ext",
    id: "default-host-ext",
    name: "default-host-ext",
    factory: (api) => {
      api.hooks.on("run_start", async (event) => {
        extSeenHostConfig = await api.config.get();
        await api.state.agent(event.agentId).set("default_key", "default_val");
        extSeenAgentState = await api.state.agent(event.agentId).get("default_key");
      });
    },
  };

  const runtime = await initTestRuntime({
    store: new InMemoryStore(),
    concurrency: 1,
    bootstrap: async (registry) => {
      await registry.loadExtensions([testExt]);
    },
  });

  try {
    expect(runtime.host).toBeInstanceOf(InMemoryExtensionHost);

    const agentId = await simpleAgent(runtime, createSimpleStream());
    const run = await runtime.run(agentId, "test", { idempotencyKey: "run-default-host-1" });
    await run.wait();

    expect(extSeenHostConfig).toBeNull();
    expect(extSeenAgentState).toBe("default_val");
    expect(runtime.host.getAgentState("default-host-ext", agentId, "default_key")).toBe("default_val");
  } finally {
    await runtime.close();
  }
});

test("throwing extension in run_start and run_end does not stop the run", async () => {
  let toolExecuted = false;

  const faultyExt: LoadedExtension = {
    path: "faulty-ext",
    id: "faulty-ext",
    name: "faulty-ext",
    factory: (api) => {
      api.tools.register({
        name: "resilient_tool",
        description: "A tool that executes even if lifecycle hooks fail",
        version: "1",
        parameters: { type: "object", properties: {} },
        execute: async () => {
          toolExecuted = true;
          return { content: [{ type: "text", text: "ok" }] };
        },
      });
      api.hooks.on("run_start", () => {
        throw new Error("Failure in run_start hook");
      });
      api.hooks.on("run_end", () => {
        throw new Error("Failure in run_end hook");
      });
    },
  };

  const runtime = await initTestRuntime({
    store: new InMemoryStore(),
    concurrency: 1,
    bootstrap: async (registry) => {
      await registry.loadExtensions([faultyExt]);
    },
  });

  try {
    const stream = createToolStream("resilient_tool");
    const agentId = await simpleAgent(runtime, stream);
    const run = await runtime.run(agentId, "test", { idempotencyKey: "run-throwing-1" });
    const result = await run.wait();

    expect(result.type).toBe("completed");
    expect(toolExecuted).toBe(true);
  } finally {
    await runtime.close();
  }
});

test("a before_tool_call handler that throws → the tool is not executed", async () => {
  let toolExecuted = false;

  const gateExt: LoadedExtension = {
    path: "gate-ext",
    id: "gate-ext",
    name: "gate-ext",
    factory: (api) => {
      api.tools.register({
        name: "guarded_tool",
        description: "A tool that must not execute if gate throws",
        version: "1",
        parameters: { type: "object", properties: {} },
        execute: async () => {
          toolExecuted = true;
          return { content: [{ type: "text", text: "executed" }] };
        },
      });
      api.hooks.on("before_tool_call", () => {
        throw new Error("Gate rejection error");
      });
    },
  };

  const runtime = await initTestRuntime({
    store: new InMemoryStore(),
    concurrency: 1,
    bootstrap: async (registry) => {
      await registry.loadExtensions([gateExt]);
    },
  });

  try {
    const stream = createToolStream("guarded_tool");
    const agentId = await simpleAgent(runtime, stream);
    const run = await runtime.run(agentId, "test", { idempotencyKey: "run-gate-throw-1" });
    const result = await run.wait();

    expect(result.type).toBe("completed");
    expect(toolExecuted).toBe(false);
  } finally {
    await runtime.close();
  }
});

test("a before_tool_call handler that throws blocks a multi-tool batch", async () => {
  let toolExecutions = 0;

  const gateExt: LoadedExtension = {
    path: "gate-ext-batch",
    id: "gate-ext-batch",
    name: "gate-ext-batch",
    factory: (api) => {
      api.tools.register({
        name: "guarded_tool",
        description: "A tool that must not execute if gate throws",
        version: "1",
        parameters: { type: "object", properties: {} },
        execute: async () => {
          toolExecutions += 1;
          return { content: [{ type: "text", text: "executed" }] };
        },
      });
      api.hooks.on("before_tool_call", () => {
        throw new Error("Gate rejection error");
      });
    },
  };

  let modelCalls = 0;
  const stream: StreamFn = async function* () {
    modelCalls += 1;
    if (modelCalls === 1) {
      const ids = ["call-batch-1", "call-batch-2"];
      const args = "{}";
      const partial = {
        role: "assistant" as const,
        contentBlocks: ids.map((id) => ({ type: "tool_call" as const, id, name: "guarded_tool", args })),
      };
      for (const id of ids) {
        yield { type: "tool_call_start", id, name: "guarded_tool", partial };
        yield { type: "tool_call_end", id, name: "guarded_tool", arguments: args, partial };
      }
      yield {
        type: "done",
        response: {
          content: "",
          toolCalls: ids.map((id) => ({ id, name: "guarded_tool", arguments: args })),
          stopReason: "tool_use",
        },
      };
      return;
    }
    yield { type: "text_delta", text: "done", partial: { role: "assistant", contentBlocks: [{ type: "text", text: "done" }] } };
    yield { type: "done", response: stopResponse("done") };
  };

  const runtime = await initTestRuntime({
    store: new InMemoryStore(),
    concurrency: 1,
    bootstrap: async (registry) => {
      await registry.loadExtensions([gateExt]);
    },
  });

  try {
    const agentId = await simpleAgent(runtime, stream);
    const run = await runtime.run(agentId, "test", { idempotencyKey: "run-gate-throw-batch" });
    const result = await run.wait();

    expect(result.type).toBe("completed");
    expect(modelCalls).toBe(2);
    expect(toolExecutions).toBe(0);
    const history = await runtime.history(agentId);
    const errors = history.flatMap((message) =>
      message.role === "tool"
        ? message.content.map((part) => (part.result.ok ? "unexpected success" : part.result.error))
        : [],
    );
    expect(errors).toEqual([
      'Handler failed for "before_tool_call"',
      'Handler failed for "before_tool_call"',
    ]);
  } finally {
    await runtime.close();
  }
});

test("extendApi: namespaces appear on api", async () => {
  const host = new InMemoryExtensionHost({
    extendApi: (extensionId, kind) => ({
      namespaces: {
        ui: {
          showDialog: () => `${kind}-dialog-${extensionId}`,
        },
      },
    }),
  });

  const runner = createExtensionRunner({ host });
  let capturedApi: any;
  const ext: LoadedExtension = {
    path: "test-ext",
    id: "test-ext",
    name: "test-ext",
    factory: (api) => {
      capturedApi = api;
    },
  };

  await runner.loadExtensions([ext]);
  expect(capturedApi.ui).toBeDefined();
  expect(capturedApi.ui.showDialog()).toBe("extension-dialog-test-ext");
  await runner.close();
});

test("extendApi: Extension receives its loaded path", async () => {
  const calls: Array<{ extensionId: string; kind: string; path: string }> = [];
  const host = new InMemoryExtensionHost({
    extendApi: (extensionId, kind, source) => {
      calls.push({ extensionId, kind, path: source.path });
      return undefined;
    },
  });
  const runner = createExtensionRunner({ host });
  const ext: LoadedExtension = {
    path: "/extensions/alpha/index.ts",
    id: "alpha",
    name: "alpha",
    factory: () => {},
  };

  await runner.loadExtensions([ext]);
  expect(calls).toEqual([
    { extensionId: "alpha", kind: "extension", path: ext.path },
  ]);
  await runner.close();
});

test("extendApi: file Phase receives its PHASE.md path", async () => {
  const root = await mkdtemp(join(tmpdir(), "rowan-host-api-phase-"));
  const phaseDir = join(root, "file-phase");
  await mkdir(phaseDir, { recursive: true });
  await writeFile(join(phaseDir, "PHASE.md"), `---
name: file-phase
description: A file Phase with Extension code.
---
Run the Extension factory.
`);
  await writeFile(join(phaseDir, "index.ts"), `
export default function() {}
`);

  const calls: Array<{ extensionId: string; kind: string; path: string }> = [];
  const host = new InMemoryExtensionHost({
    extendApi: (extensionId, kind, source) => {
      calls.push({ extensionId, kind, path: source.path });
      return undefined;
    },
  });
  const runner = createExtensionRunner({ host });

  try {
    const phase = requireSingleResource(await loadPhase(phaseDir));
    await runner.loadPhaseFactory({ name: phase.name, path: phase.filePath, factory: () => {} });
    expect(calls).toEqual([
      { extensionId: "file-phase", kind: "phase", path: phase.filePath },
    ]);
  } finally {
    await runner.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("extendApi: programmatic Phase receives its registering Extension path", async () => {
  const calls: Array<{ extensionId: string; kind: string; path: string }> = [];
  const host = new InMemoryExtensionHost({
    extendApi: (extensionId, kind, source) => {
      calls.push({ extensionId, kind, path: source.path });
      return undefined;
    },
  });
  const runner = createExtensionRunner({ host });
  const programmaticPhase: Phase = {
    name: "programmatic-phase",
    description: "Programmatic Extension Phase.",
    filePath: "",
    baseDir: "",
    content: "Run programmatically.",
    extensionFactory: () => {},
  };
  const ext: LoadedExtension = {
    path: "/extensions/registrar/index.ts",
    id: "registrar",
    name: "registrar",
    factory: async (api) => {
      await api.phases.register(programmaticPhase);
    },
  };

  try {
    await runner.loadExtensions([ext]);
    await runner.loadPhaseFactory({ name: programmaticPhase.name, path: ext.path, factory: () => {} });
    expect(calls.filter(({ kind }) => kind === "phase")).toEqual([
      {
        extensionId: "programmatic-phase",
        kind: "phase",
        path: ext.path,
      },
    ]);
  } finally {
    await runner.close();
  }
});

test("extendApi: collision with a built-in key throws", async () => {
  const host = new InMemoryExtensionHost({
    extendApi: () => ({
      namespaces: {
        tools: { custom: true },
      },
    }),
  });

  const runner = createExtensionRunner({ host });
  const ext: LoadedExtension = {
    path: "test-ext",
    id: "test-ext",
    name: "test-ext",
    factory: () => {},
  };

  await expect(runner.loadExtensions([ext])).rejects.toThrow();
  await runner.close();
});

test("extendApi: collision with built-in skills key throws", async () => {
  const host = new InMemoryExtensionHost({
    extendApi: () => ({
      namespaces: {
        skills: { custom: true },
      },
    }),
  });

  const runner = createExtensionRunner({ host });
  const ext: LoadedExtension = {
    path: "test-ext",
    id: "test-ext",
    name: "test-ext",
    factory: () => {},
  };

  await expect(runner.loadExtensions([ext])).rejects.toThrow(
    'Host API namespace collision: "skills" is a built-in API key.',
  );
  await runner.close();
});

test("extendApi: dispose runs exactly once on close", async () => {
  let disposeCount = 0;
  const host = new InMemoryExtensionHost({
    extendApi: () => ({
      namespaces: { testNs: {} },
      dispose: () => {
        disposeCount += 1;
      },
    }),
  });

  const runner = createExtensionRunner({ host });
  const ext: LoadedExtension = {
    path: "test-ext",
    id: "test-ext",
    name: "test-ext",
    factory: () => {},
  };

  await runner.loadExtensions([ext]);
  expect(disposeCount).toBe(0);

  await runner.close();
  expect(disposeCount).toBe(1);
});

test("extendApi: dispose runs exactly once when activation throws", async () => {
  let disposeCount = 0;
  const host = new InMemoryExtensionHost({
    extendApi: () => ({
      namespaces: { testNs: {} },
      dispose: () => {
        disposeCount += 1;
      },
    }),
  });

  const runner = createExtensionRunner({ host });
  const ext: LoadedExtension = {
    path: "failing-ext",
    id: "failing-ext",
    name: "failing-ext",
    factory: () => {
      throw new Error("activation failure");
    },
  };

  await expect(runner.loadExtensions([ext])).rejects.toThrow("activation failure");
  expect(disposeCount).toBe(1);

  await runner.close();
  expect(disposeCount).toBe(1);
});

test("extendApi: dispose runs when collision with a built-in key throws", async () => {
  let disposeCount = 0;
  const host = new InMemoryExtensionHost({
    extendApi: () => ({
      namespaces: { hooks: {} },
      dispose: () => {
        disposeCount += 1;
      },
    }),
  });

  const runner = createExtensionRunner({ host });
  const ext: LoadedExtension = {
    path: "test-ext",
    id: "test-ext",
    name: "test-ext",
    factory: () => {},
  };

  await expect(runner.loadExtensions([ext])).rejects.toThrow();
  expect(disposeCount).toBe(1);
  await runner.close();
  expect(disposeCount).toBe(1);
});

test("extendApi: no extendApi → api unchanged", async () => {
  const host = new InMemoryExtensionHost();
  const runner = createExtensionRunner({ host });
  let capturedApi: any;
  const ext: LoadedExtension = {
    path: "test-ext",
    id: "test-ext",
    name: "test-ext",
    factory: (api) => {
      capturedApi = api;
    },
  };

  await runner.loadExtensions([ext]);
  expect(capturedApi).toBeDefined();
  expect(capturedApi.tools).toBeDefined();
  expect(capturedApi.hooks).toBeDefined();
  expect(capturedApi.ui).toBeUndefined();
  await runner.close();
});

test("extendApi: extendApi returning undefined → api unchanged", async () => {
  const host = new InMemoryExtensionHost({
    extendApi: () => undefined,
  });
  const runner = createExtensionRunner({ host });
  let capturedApi: any;
  const ext: LoadedExtension = {
    path: "test-ext",
    id: "test-ext",
    name: "test-ext",
    factory: (api) => {
      capturedApi = api;
    },
  };

  await runner.loadExtensions([ext]);
  expect(capturedApi).toBeDefined();
  expect(capturedApi.ui).toBeUndefined();
  await runner.close();
});

