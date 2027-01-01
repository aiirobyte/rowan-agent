import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LlmRequest, StreamFn } from "@mori-ai/models";
import {
  AgentRuntime,
  InMemoryStore,
  ResourceRegistry,
  SqliteStore,
  parseAgentConfig,
  resolveConfigurationSnapshot,
  type AgentConfig,
} from "../../src/runtime/index";
import { canonicalAgentConfigDigest } from "../../src/runtime/configuration-snapshot";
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
  const config = (): AgentConfig => ({
    definition: { prompt: "Inline runtime prompt." },
    model,
  });
  const runtime = await AgentRuntime.init({
    store,
    concurrency: 1,
    resolveModelStream: ({ model: m }) => ({ kind: "available", model: m, stream }),
  });
  try {
    const firstId = await runtime.createAgent(config(), { idempotencyKey: "inline-idempotent" });
    const replayId = await runtime.createAgent(config(), { idempotencyKey: "inline-idempotent" });
    expect(replayId).toBe(firstId);

    const secondId = await runtime.createAgent(config(), { idempotencyKey: "inline-distinct" });
    expect(secondId).not.toBe(firstId);

    const run = await runtime.run(firstId, "hello inline", { idempotencyKey: "inline-run" });
    await expect(run.wait()).resolves.toMatchObject({ type: "completed" });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.system).toContain("Inline runtime prompt.");
  } finally {
    await runtime.close();
  }
}

test("minimal inline configuration runs with InMemoryStore", async () => {
  await expectMinimalInlineRuntime(new InMemoryStore());
});

test("minimal inline configuration runs with SqliteStore", async () => {
  const directory = await mkdtemp(join(tmpdir(), "rowan-inline-config-"));
  const store = new SqliteStore(join(directory, "store.sqlite"));
  try {
    await expectMinimalInlineRuntime(store);
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("resolveConfigurationSnapshot normalizes inline definitions and honors grants", () => {
  const registry = new ResourceRegistry();
  const { snapshot: minimal } = resolveConfigurationSnapshot(registry, {
    definition: { prompt: "Resolve inline." },
    model,
  });
  expect(minimal.version).toBe(1);
  expect(minimal.definition).toEqual({
    name: "inline",
    description: "inline",
    prompt: "Resolve inline.",
  });
  expect(minimal.resources.agent).toBeUndefined();

  const { snapshot: explicit } = resolveConfigurationSnapshot(registry, {
    definition: {
      name: "custom",
      prompt: "Custom inline.",
      tools: ["project-tools"],
      skills: ["project-skills"],
      phases: { entry: null, select: [] },
    },
    contexts: [{ name: "project-context", value: { id: "project-context" } }],
    model,
  }, { grants: [{ sourceId: "project-tools", kinds: ["tool"] }] });
  expect(explicit.definition).toEqual({
    name: "custom",
    description: "custom",
    prompt: "Custom inline.",
  });

  expect(() => parseAgentConfig({
    definition: { prompt: "   " },
    model,
  })).toThrow(/prompt/);
  expect(() => parseAgentConfig({
    definition: { prompt: "Invalid tools", tools: "not-an-array" as never },
    model,
  })).toThrow(/tools/);
  expect(() => parseAgentConfig({
    definition: { prompt: "Invalid phases", phases: { entry: 4, select: [] } as never },
    model,
  })).toThrow(/phase/);
});

test("canonical digest treats omitted and default inline definition fields identically", () => {
  const bare = canonicalAgentConfigDigest({
    definition: { prompt: "P" },
    model,
  });
  const explicit = canonicalAgentConfigDigest({
    definition: { name: "inline", description: "inline", prompt: "P" },
    model,
  });
  expect(explicit).toBe(bare);
});

test("unqualified string and qualified sourceId references resolve equivalently when first winner matches", async () => {
  const registry = new ResourceRegistry();
  await registry.load({
    kind: "agent",
    sourceId: "definitions",
    values: [{ name: "x", description: "X", prompt: "X prompt." }],
  });
  const unqualified = resolveConfigurationSnapshot(registry, {
    definition: "x",
    model,
  }, { grants: ["definitions"] });
  const qualified = resolveConfigurationSnapshot(registry, {
    definition: { sourceId: "definitions", name: "x" },
    model,
  }, { grants: ["definitions"] });
  expect(unqualified.snapshot).toEqual(qualified.snapshot);
});

test("parseAgentConfig rejects mixed reference/prompt and legacy keys", () => {
  expect(() => parseAgentConfig({
    definition: "x",
    prompt: "Mixed configuration.",
    model,
  })).toThrow(/unsupported key/);
  expect(() => parseAgentConfig({
    definition: { sourceId: "defs", name: "x", prompt: "Mixed" },
    model,
  })).toThrow(/mix/);
  for (const invalidModel of [null, 42, "no-provider", { provider: "p", id: "m", protocol: "openai", baseUrl: "https://example.com" }]) {
    expect(() => parseAgentConfig({
      definition: { prompt: "Invalid model." },
      model: invalidModel,
    })).toThrow(/config\.model/);
  }
  expect(parseAgentConfig({
    definition: { prompt: "String model reference." },
    model: "test/string-model",
  })).toMatchObject({
    model: { provider: "test", id: "string-model" },
  });
});

test("model resolves in request -> Definition -> Runtime default order", async () => {
  const registry = new ResourceRegistry();
  const preferred = { provider: "test", id: "preferred" } as const;
  const runtimeDefault = { provider: "test", id: "default" } as const;
  await registry.load({
    kind: "agent",
    sourceId: "definitions",
    values: [
      { name: "preferred", description: "Preferred.", prompt: "Preferred.", model: preferred },
      { name: "no-model", description: "No model.", prompt: "No model." },
    ],
  });
  expect(resolveConfigurationSnapshot(registry, { definition: "preferred", model }, { grants: ["definitions"], defaultModel: runtimeDefault }).snapshot.model).toEqual(model);
  expect(resolveConfigurationSnapshot(registry, { definition: "preferred" }, { grants: ["definitions"], defaultModel: runtimeDefault }).snapshot.model).toEqual(preferred);
  expect(resolveConfigurationSnapshot(registry, { definition: "no-model" }, { grants: ["definitions"], defaultModel: runtimeDefault }).snapshot.model).toEqual(runtimeDefault);
  expect(() => resolveConfigurationSnapshot(registry, { definition: "no-model" }, { grants: ["definitions"] })).toThrow(/No model/);
});

test("AgentRuntime.deleteAgent removes Agent and its retained snapshots", async () => {
  const store = new InMemoryStore();
  const runtime = await AgentRuntime.init({
    store,
    concurrency: 1,
    resolveModelStream: ({ model: m }) => ({ kind: "available", model: m, stream: capturingStream([]) }),
  });
  try {
    const agentId = await runtime.createAgent({
      definition: { prompt: "Deletable inline agent." },
      model,
    }, { idempotencyKey: "delete-runtime-agent" });
    const run = await runtime.run(agentId, "hi", { idempotencyKey: "delete-run" });
    await expect(run.wait()).resolves.toMatchObject({ type: "completed" });
    await runtime.deleteAgent({
      agentId,
      expectedRunIds: [run.id],
      confirmation: "agent-delete-v1",
    });
    expect((await runtime.listAgents()).items).toHaveLength(0);
    expect(store.exportState().configSnapshots).toEqual([]);
  } finally {
    await runtime.close();
  }
});
