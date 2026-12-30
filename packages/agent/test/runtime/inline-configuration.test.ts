import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LlmRequest, StreamFn } from "@rowan-agent/models";
import {
  AgentRuntime,
  InMemoryConfigProvider,
  InMemoryStore,
  ResourceRegistry,
  SqliteStore,
  brandConfigToken,
  resolveConfigurationSnapshot,
  validateAgentConfiguration,
  type AgentConfiguration,
  type ConfigProvider,
} from "../../src/runtime/index";
import type { AgentId, ConfigToken } from "../../src/runtime-events";
import { stopResponse } from "./route-test-utils";

const model = { provider: "test", id: "inline-model" } as const;

function capturingStream(requests: LlmRequest[]): StreamFn {
  return async function* (request) {
    requests.push(request);
    yield {
      type: "text_delta",
      text: "inline ok",
      partial: { role: "assistant", contentBlocks: [{ type: "text", text: "inline ok" }] },
    };
    yield { type: "done", response: stopResponse("inline ok") };
  };
}

async function expectMinimalInlineRuntime(store: InMemoryStore | SqliteStore): Promise<void> {
  const requests: LlmRequest[] = [];
  const stream = capturingStream(requests);
  const config = (): AgentConfiguration => ({
    prompt: "Inline runtime prompt.",
    model,
    stream,
  });
  const runtime = await AgentRuntime.init({ store, concurrency: 1 });
  try {
    const firstId = await runtime.createAgent(config(), { idempotencyKey: "inline-idempotent" });
    const replayId = await runtime.createAgent(config(), { idempotencyKey: "inline-idempotent" });
    expect(replayId).toBe(firstId);

    const secondId = await runtime.createAgent(config(), { idempotencyKey: "inline-distinct" });
    expect(secondId).not.toBe(firstId);

    const summaries = (await runtime.listAgents()).items;
    const first = summaries.find(({ id }) => id === firstId);
    const second = summaries.find(({ id }) => id === secondId);
    expect(first?.currentConfigIdentity).toMatch(/^auto:[0-9a-f]{32}$/);
    expect(second?.currentConfigIdentity).toBe(first?.currentConfigIdentity);

    const run = await runtime.start(firstId, "hello inline", { idempotencyKey: "inline-run" });
    await expect(run.wait()).resolves.toMatchObject({ type: "completed" });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.system).toContain("Inline runtime prompt.");
  } finally {
    await runtime.close();
  }
}

test("minimal inline configuration runs with InMemoryStore and deterministic auto identity", async () => {
  await expectMinimalInlineRuntime(new InMemoryStore());
});

test("minimal inline configuration runs with SqliteStore and deterministic auto identity", async () => {
  const directory = await mkdtemp(join(tmpdir(), "rowan-inline-config-"));
  const store = new SqliteStore(join(directory, "store.sqlite"));
  try {
    await expectMinimalInlineRuntime(store);
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("resolveConfigurationSnapshot normalizes inline definitions and partial resource views", () => {
  const registry = new ResourceRegistry();
  const minimal = resolveConfigurationSnapshot(registry, {
    prompt: "Resolve inline.",
    model,
  });
  expect(minimal.definition).toMatchObject({
    name: "inline",
    description: "inline",
    prompt: "Resolve inline.",
  });
  expect(minimal.resourceView).toEqual({ agents: [], tools: [], skills: [], phases: [] });
  expect(minimal.resources.refs.agent).toEqual([]);
  expect(minimal.identity).toMatch(/^auto:[0-9a-f]{32}$/);

  const changed = resolveConfigurationSnapshot(registry, {
    prompt: "Resolve inline.",
    model,
    stream: async function* () {},
  });
  expect(changed.identity).toBe(minimal.identity);

  const different = resolveConfigurationSnapshot(registry, {
    prompt: "Different prompt.",
    model,
  });
  expect(different.identity).not.toBe(minimal.identity);

  const explicit = resolveConfigurationSnapshot(registry, {
    identity: "explicit-inline-v1",
    name: "custom",
    prompt: "Custom inline.",
    tools: ["project-tools"],
    skills: ["project-skills"],
    phases: { entryPhaseId: null, phaseIds: [] },
    contexts: [{ name: "project-context", value: { id: "project-context" } }],
    resourceView: { tools: ["project-tools"] },
    model,
  });
  expect(explicit.identity).toBe("explicit-inline-v1");
  expect(explicit.definition).toMatchObject({
    name: "custom",
    description: "custom",
    prompt: "Custom inline.",
  });
  expect(explicit.resourceView).toEqual({
    agents: [],
    tools: ["project-tools"],
    skills: [],
    phases: [],
  });

  expect(() => resolveConfigurationSnapshot(registry, {
    prompt: "   ",
    model,
  })).toThrow(/prompt/);
  expect(() => resolveConfigurationSnapshot(registry, {
    prompt: "Invalid tools",
    tools: "not-an-array" as never,
    model,
  })).toThrow(/tools/);
  expect(() => resolveConfigurationSnapshot(registry, {
    prompt: "Invalid phases",
    phases: { entryPhaseId: 4, phaseIds: [] } as never,
    model,
  })).toThrow(/phase/);
});

test("auto identity treats omitted and default inline definition fields identically", () => {
  const registry = new ResourceRegistry();
  const bare = resolveConfigurationSnapshot(registry, {
    prompt: "P",
    model,
  });
  const explicit = resolveConfigurationSnapshot(registry, {
    name: "inline",
    description: "inline",
    prompt: "P",
    model,
  });
  const explicitView = resolveConfigurationSnapshot(registry, {
    prompt: "P",
    resourceView: { agents: [], tools: [], skills: [], phases: [] },
    model,
  });
  expect(bare.identity).toMatch(/^auto:[0-9a-f]{32}$/);
  expect(explicit.identity).toBe(bare.identity);
  expect(explicitView.identity).toBe(bare.identity);
});

test("registered definition strings normalize like name objects", async () => {
  const registry = new ResourceRegistry();
  await registry.load({
    kind: "agent",
    sourceId: "definitions",
    values: [{ name: "x", description: "X", prompt: "X prompt." }],
  });
  const stringDefinition = resolveConfigurationSnapshot(registry, {
    definition: "x",
    resourceView: { agents: ["definitions"] },
    model,
  });
  const namedDefinition = resolveConfigurationSnapshot(registry, {
    definition: { name: "x" },
    resourceView: { agents: ["definitions"] },
    model,
  });
  expect(stringDefinition.identity).toBe(namedDefinition.identity);
  expect(stringDefinition.definition).toEqual(namedDefinition.definition);
});

test("validateAgentConfiguration rejects mixed definition and inline fields", () => {
  expect(() => validateAgentConfiguration({
    definition: "x",
    prompt: "Mixed configuration.",
    model,
  } as never)).toThrow(/inline-only fields/);
});

test("validateAgentConfiguration validates model references and configurations", () => {
  for (const invalidModel of [null, 42]) {
    expect(() => validateAgentConfiguration({
      prompt: "Invalid model.",
      model: invalidModel,
    } as never)).toThrow(/config\.model/);
  }

  expect(validateAgentConfiguration({
    prompt: "String model reference.",
    model: "test/string-model",
  } as never)).toMatchObject({
    model: { provider: "test", id: "string-model" },
  });
  expect(validateAgentConfiguration({
    prompt: "Model reference metadata.",
    model: { provider: "test", id: "context-model", contextWindow: 20_000 },
  } as never)).toMatchObject({
    model: { provider: "test", id: "context-model", contextWindow: 20_000 },
  });
});

test("definition model stays preferred metadata while config.model is host-selected unless a Layer overrides it", async () => {
  const registry = new ResourceRegistry();
  const preferred = { provider: "test", id: "preferred" } as const;
  const layerModel = { provider: "test", id: "layer-override" } as const;
  await registry.load({
    kind: "agent",
    sourceId: "definitions",
    values: [{ name: "preferred", description: "Preferred.", prompt: "Preferred.", model: preferred }],
  });
  const registered = resolveConfigurationSnapshot(registry, {
    definition: { name: "preferred" },
    resourceView: { agents: ["definitions"] },
    model,
  });
  expect(registered.definition.model).toEqual(preferred);
  expect(registered.model).toEqual(model);

  const layered = resolveConfigurationSnapshot(registry, {
    definition: { name: "preferred", layer: { model: layerModel } },
    resourceView: { agents: ["definitions"] },
    model,
  });
  expect(layered.model).toEqual(layerModel);
});

test("InMemoryConfigProvider.delete removes only the deleted Agent's entries and operations", async () => {
  const provider = new InMemoryConfigProvider();
  const signal = new AbortController().signal;
  const config = (identity: string): AgentConfiguration => ({
    identity,
    prompt: identity,
    model,
  });
  const agentA = "delete-agent-a" as AgentId;
  const agentB = "delete-agent-b" as AgentId;
  const putA = await provider.put({ agentId: agentA, config: config("a"), operationId: "op-a", signal });
  const putB = await provider.put({ agentId: agentB, config: config("b"), operationId: "op-b", signal });
  if (putA.kind !== "stored" || putB.kind !== "stored") throw new Error("Expected stored config");
  const tokenA = brandConfigToken(putA.token);
  const tokenB = brandConfigToken(putB.token);

  await provider.delete({ agentId: agentA, signal });
  await expect(provider.resolve({ agentId: agentA, token: tokenA, signal })).resolves.toEqual({
    kind: "unavailable",
    reason: "Config Token is not retained.",
  });
  await expect(provider.resolve({ agentId: agentB, token: tokenB, signal })).resolves.toMatchObject({
    kind: "available",
  });

  const replayedA = await provider.put({ agentId: agentA, config: config("a"), operationId: "op-a", signal });
  expect(replayedA.kind).toBe("stored");
  if (replayedA.kind === "stored") expect(replayedA.token).not.toBe(tokenA);
  await expect(provider.put({ agentId: agentB, config: config("b"), operationId: "op-b", signal })).resolves.toEqual({
    kind: "stored",
    token: tokenB,
  });
});

test("AgentRuntime.deleteAgent invokes ConfigProvider.delete and frees old tokens", async () => {
  const inner = new InMemoryConfigProvider();
  const tokens = new Map<AgentId, ConfigToken[]>();
  const deleteCalls: Array<{ agentId: AgentId; signal: AbortSignal }> = [];
  const provider: ConfigProvider = {
    async put(input) {
      const result = await inner.put(input);
      if (result.kind === "stored") {
        const list = tokens.get(input.agentId) ?? [];
        list.push(brandConfigToken(result.token));
        tokens.set(input.agentId, list);
      }
      return result;
    },
    resolve: (input) => inner.resolve(input),
    delete: async (input) => {
      deleteCalls.push(input);
      await inner.delete?.(input);
    },
  };
  const runtime = await AgentRuntime.init({
    store: new InMemoryStore(),
    configs: provider,
    concurrency: 1,
  });
  try {
    const agentId = await runtime.createAgent({
      prompt: "Deletable inline agent.",
      model,
    }, { idempotencyKey: "delete-runtime-agent" });
    const token = tokens.get(agentId)?.[0];
    expect(token).toBeDefined();

    await runtime.deleteAgent({
      agentId,
      expectedRunIds: [],
      confirmation: "agent-delete-v1",
    });
    expect(deleteCalls).toHaveLength(1);
    expect(deleteCalls[0]?.agentId).toBe(agentId);
    expect(deleteCalls[0]?.signal).toBeInstanceOf(AbortSignal);
    expect((await runtime.listAgents()).items).toHaveLength(0);
    await expect(provider.resolve({
      agentId,
      token: token!,
      signal: new AbortController().signal,
    })).resolves.toEqual({
      kind: "unavailable",
      reason: "Config Token is not retained.",
    });
  } finally {
    await runtime.close();
  }
});

test("AgentRuntime.deleteAgent tolerates void and failing ConfigProvider.delete hooks", async () => {
  for (const mode of ["void", "failing", "missing"] as const) {
    const inner = new InMemoryConfigProvider();
    let calls = 0;
    const provider: ConfigProvider = {
      put: (input) => inner.put(input),
      resolve: (input) => inner.resolve(input),
      ...(mode === "missing" ? {} : {
        delete: mode === "void"
          ? () => { calls += 1; }
          : async () => { calls += 1; throw new Error("provider offline"); },
      }),
    };
    const runtime = await AgentRuntime.init({
      store: new InMemoryStore(),
      configs: provider,
      concurrency: 1,
    });
    try {
      const agentId = await runtime.createAgent({
        prompt: `Delete hook ${mode}.`,
        model,
      }, { idempotencyKey: `delete-hook-${mode}` });
      await expect(runtime.deleteAgent({
        agentId,
        expectedRunIds: [],
        confirmation: "agent-delete-v1",
      })).resolves.toBeUndefined();
      expect(calls).toBe(mode === "missing" ? 0 : 1);
      expect((await runtime.listAgents()).items).toHaveLength(0);
    } finally {
      await runtime.close();
    }
  }
});
