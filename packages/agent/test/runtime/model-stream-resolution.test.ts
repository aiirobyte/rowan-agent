import { expect, spyOn, test } from "bun:test";
import type { ModelRef, ProviderStreamFn, StreamFn } from "@rowan-agent/models";
import { AgentRuntime, InMemoryStore } from "@rowan-agent/agent/runtime";
import { loadExtensionFromFactory } from "../../src/extensions/loader";
import { configuration, seedResources, testDefinition } from "../fixtures/configuration";
import { stopResponse } from "./route-test-utils";

function responseStream(text: string): StreamFn {
  return async function* () {
    yield {
      type: "text_delta",
      text,
      partial: { role: "assistant", contentBlocks: [{ type: "text", text }] },
    };
    yield { type: "done", response: stopResponse(text) };
  };
}

async function configFor(
  runtime: AgentRuntime,
  identity: string,
  model: ModelRef = { provider: "test", id: "model" },
  stream?: StreamFn,
) {
  const view = await seedResources(runtime, { agents: [testDefinition()] });
  return configuration({
    identity,
    definition: "test",
    view,
    model,
    ...(stream === undefined ? {} : { stream }),
  });
}

test("durable model resolution supplies contextWindow to automatic compaction", async () => {
  const store = new InMemoryStore();
  const contextWindows: number[] = [];
  const runMetadata: unknown[] = [];
  const resolverEphemeralValues: boolean[] = [];
  const originalContextStatus = store.contextStatus.bind(store);
  const originalCreateRun = store.createRun.bind(store);
  store.contextStatus = (lease, agentId, contextWindow) => {
    contextWindows.push(contextWindow);
    return originalContextStatus(lease, agentId, contextWindow);
  };
  store.createRun = (lease, input) => {
    runMetadata.push(input.metadata);
    return originalCreateRun(lease, input);
  };
  const runtime = await AgentRuntime.init({
    store,
    concurrency: 1,
    resolveModelStream: (input) => {
      resolverEphemeralValues.push(input.ephemeral);
      return {
        kind: "available",
        model: { provider: "resolved-provider", id: "resolved-model" },
        stream: responseStream("resolved response"),
        contextWindow: 17_000,
      };
    },
  });
  try {
    const agentConfig = await configFor(runtime, "resolved-context-window");
    const agentId = await runtime.createAgent(agentConfig, { idempotencyKey: "resolved-context-window-agent" });
    const run = await runtime.run(agentId, "prompt ".repeat(450), { idempotencyKey: "resolved-context-window-run" });
    await expect(run.wait()).resolves.toMatchObject({ type: "completed" });
    expect(contextWindows).toContain(17_000);
    expect(runMetadata).toContainEqual(expect.objectContaining({
      rowan: expect.objectContaining({ kind: "phase", phase: "compact" }),
    }));
    expect(resolverEphemeralValues.length).toBeGreaterThanOrEqual(2);
    expect(resolverEphemeralValues.every((ephemeral) => !ephemeral)).toBe(true);
  } finally {
    await runtime.close();
  }
});

test("durable model resolution retries deferred availability", async () => {
  let calls = 0;
  const runtime = await AgentRuntime.init({
    store: new InMemoryStore(),
    concurrency: 1,
    resolveModelStream: () => {
      calls += 1;
      return calls === 1
        ? { kind: "deferred", retryAfterMs: 5 }
        : {
            kind: "available",
            model: { provider: "resolved-provider", id: "resolved-model" },
            stream: responseStream("retry succeeded"),
          };
    },
  });
  try {
    const agentConfig = await configFor(runtime, "deferred-model-resolution");
    const agentId = await runtime.createAgent(agentConfig, { idempotencyKey: "deferred-model-agent" });
    const run = await runtime.run(agentId, "hello", { idempotencyKey: "deferred-model-run" });
    await expect(run.wait()).resolves.toMatchObject({ type: "completed" });
    expect(calls).toBe(2);
  } finally {
    await runtime.close();
  }
});

test("unavailable durable model resolution fails before claimRun or history commit", async () => {
  const store = new InMemoryStore();
  const claimRun = spyOn(store, "claimRun");
  const runtime = await AgentRuntime.init({
    store,
    concurrency: 1,
    resolveModelStream: () => ({ kind: "unavailable", reason: "provider credentials are missing" }),
  });
  try {
    const agentConfig = await configFor(runtime, "unavailable-model-resolution");
    const agentId = await runtime.createAgent(agentConfig, { idempotencyKey: "unavailable-model-agent" });
    const run = await runtime.run(agentId, "must not commit", { idempotencyKey: "unavailable-model-run" });
    await expect(run.wait()).resolves.toMatchObject({ type: "failed" });
    expect(claimRun).not.toHaveBeenCalled();
    expect(await runtime.history(agentId)).toHaveLength(0);
  } finally {
    await runtime.close();
  }
});

test("explicit snapshot stream takes precedence over the resolver", async () => {
  let resolverCalls = 0;
  const runtime = await AgentRuntime.init({
    store: new InMemoryStore(),
    concurrency: 1,
    resolveModelStream: () => {
      resolverCalls += 1;
      return { kind: "unavailable", reason: "resolver should not be used" };
    },
  });
  try {
    const agentConfig = await configFor(runtime, "explicit-snapshot-stream", { provider: "test", id: "model" }, responseStream("snapshot stream"));
    const agentId = await runtime.createAgent(agentConfig, { idempotencyKey: "snapshot-stream-agent" });
    const run = await runtime.run(agentId, "hello", { idempotencyKey: "snapshot-stream-run" });
    await expect(run.wait()).resolves.toMatchObject({ type: "completed" });
    expect(resolverCalls).toBe(0);
  } finally {
    await runtime.close();
  }
});

test("undefined durable and ephemeral resolutions fall back to the model catalog", async () => {
  let providerCalls = 0;
  const resolverEphemeralValues: boolean[] = [];
  const providerStream: ProviderStreamFn = async function* () {
    providerCalls += 1;
    yield {
      type: "text_delta",
      text: "catalog response",
      partial: { role: "assistant", contentBlocks: [{ type: "text", text: "catalog response" }] },
    };
    yield { type: "done", response: stopResponse("catalog response") };
  };
  const extension = loadExtensionFromFactory((api) => {
    api.models.registerProvider({
      id: "slice-3a-catalog-provider",
      displayName: "Slice 3A Catalog Provider",
      baseUrl: "http://127.0.0.1:0",
      protocol: "leaf-acp",
      stream: providerStream,
      models: [{
        id: "slice-3a-catalog-model",
        protocol: "leaf-acp",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 100_000,
        maxTokens: 4_096,
      }],
    });
  }, process.cwd(), "<test:slice-3a-model-catalog>");
  const runtime = await AgentRuntime.init({
    store: new InMemoryStore(),
    concurrency: 1,
    bootstrap: async (registry) => { await registry.loadExtensions([extension]); },
    resolveModelStream: (input) => {
      resolverEphemeralValues.push(input.ephemeral);
      return undefined;
    },
  });
  try {
    const model = { provider: "slice-3a-catalog-provider", id: "slice-3a-catalog-model" };
    const durableConfig = await configFor(runtime, "durable-catalog-fallback", model);
    const agentId = await runtime.createAgent(durableConfig, { idempotencyKey: "catalog-fallback-agent" });
    const run = await runtime.run(agentId, "hello", { idempotencyKey: "catalog-fallback-run" });
    await expect(run.wait()).resolves.toMatchObject({ type: "completed" });

    const ephemeralConfig = await configFor(runtime, "ephemeral-catalog-fallback", model);
    const ephemeralRun = await runtime.run(ephemeralConfig, "hello");
    const ephemeralBoundary = await ephemeralRun.wait();
    expect(ephemeralBoundary).toMatchObject({ type: "completed", output: { content: "catalog response" } });
    expect(providerCalls).toBe(2);
    expect(resolverEphemeralValues).toEqual([false, true]);
  } finally {
    await runtime.close();
  }
});

test("available ephemeral model resolution receives ephemeral true", async () => {
  const resolverEphemeralValues: boolean[] = [];
  const runtime = await AgentRuntime.init({
    store: new InMemoryStore(),
    resolveModelStream: (input) => {
      resolverEphemeralValues.push(input.ephemeral);
      return {
        kind: "available",
        model: { provider: "resolved-provider", id: "resolved-model" },
        stream: responseStream("ephemeral resolved"),
      };
    },
  });
  try {
    const agentConfig = await configFor(runtime, "ephemeral-available");
    const run = await runtime.run(agentConfig, "hello");
    const boundary = await run.wait();
    expect(boundary).toMatchObject({ type: "completed", output: { content: "ephemeral resolved" } });
    expect(resolverEphemeralValues).toEqual([true]);
  } finally {
    await runtime.close();
  }
});

test("unavailable ephemeral model resolution returns a configuration error", async () => {
  const runtime = await AgentRuntime.init({
    store: new InMemoryStore(),
    resolveModelStream: () => ({ kind: "unavailable", reason: "provider credentials are missing" }),
  });
  try {
    const agentConfig = await configFor(runtime, "ephemeral-unavailable");
    const run = await runtime.run(agentConfig, "hello");
    await expect(run.wait()).resolves.toMatchObject({
      type: "failed",
      failure: { code: "configuration_unavailable", message: "provider credentials are missing" },
    });
  } finally {
    await runtime.close();
  }
});

test("cancelling a queued durable run aborts pending resolveModelStream", async () => {
  let resolverSignal: AbortSignal | undefined;
  let resolveStarted!: () => void;
  const started = new Promise<void>((resolve) => { resolveStarted = resolve; });
  const runtime = await AgentRuntime.init({
    store: new InMemoryStore(),
    concurrency: 1,
    resolveModelStream: ({ signal }) => new Promise((_, reject) => {
      resolverSignal = signal;
      resolveStarted();
      signal.addEventListener("abort", () => {
        const error = new Error("aborted");
        error.name = "AbortError";
        reject(error);
      }, { once: true });
    }),
  });
  try {
    const agentConfig = await configFor(runtime, "cancel-pending-model-resolution");
    const agentId = await runtime.createAgent(agentConfig, { idempotencyKey: "cancel-pending-agent" });
    const run = await runtime.run(agentId, "hello", { idempotencyKey: "cancel-pending-run" });
    await started;
    const boundary = await run.cancel("Cancelled while resolving model.");
    expect(resolverSignal?.aborted).toBe(true);
    expect(boundary).toMatchObject({ type: "cancelled", reason: "Cancelled while resolving model." });
  } finally {
    await runtime.close();
  }
});

test("closing the runtime aborts pending durable resolveModelStream", async () => {
  let resolverSignal: AbortSignal | undefined;
  let resolveStarted!: () => void;
  const started = new Promise<void>((resolve) => { resolveStarted = resolve; });
  const runtime = await AgentRuntime.init({
    store: new InMemoryStore(),
    concurrency: 1,
    resolveModelStream: ({ signal }) => new Promise((_, reject) => {
      resolverSignal = signal;
      resolveStarted();
      signal.addEventListener("abort", () => {
        const error = new Error("aborted");
        error.name = "AbortError";
        reject(error);
      }, { once: true });
    }),
  });
  const agentConfig = await configFor(runtime, "close-pending-model-resolution");
  const agentId = await runtime.createAgent(agentConfig, { idempotencyKey: "close-pending-agent" });
  await runtime.run(agentId, "hello", { idempotencyKey: "close-pending-run" });
  await started;
  await runtime.close();
  expect(resolverSignal?.aborted).toBe(true);
});
