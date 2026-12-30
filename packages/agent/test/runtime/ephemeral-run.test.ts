import { expect, test } from "bun:test";
import type { LlmRequest, ProviderCallContext, ProviderStreamFn, StreamFn } from "@rowan-agent/models";
import {
  AgentRuntime,
  InMemoryStore,
  SqliteStore,
  type AgentConfiguration,
  type DurableStore,
} from "@rowan-agent/agent/runtime";
import type { AgentId, EventCursor, RunEvent } from "../../src/runtime-events";
import { loadExtensionFromFactory } from "../../src/extensions/loader";
import { configuration, seedResources, testDefinition } from "../fixtures/configuration";
import { stopResponse } from "./route-test-utils";

const scope = [{ kind: "tenant", id: "ephemeral-run" }] as const;

async function persistedCounts(store: DurableStore): Promise<Readonly<{ agents: number; runs: number; events: number }>> {
  const owned = await store.openOwner({ ownerId: "ephemeral-verify", leaseMs: 5_000 });
  try {
    return {
      agents: (await owned.listAgents()).length,
      runs: (await owned.listRuns()).length,
      events: (await owned.listEvents()).length,
    };
  } finally {
    await owned.sealAndReleaseOwner();
  }
}

function ephemeralConfig(
  identity: string,
  view: Awaited<ReturnType<typeof seedResources>>,
  stream?: StreamFn,
  model: AgentConfiguration["model"] = { provider: "test", id: "model" },
): AgentConfiguration {
  return configuration({
    identity,
    definition: "test",
    view,
    model,
    ...(stream === undefined ? {} : { stream }),
  });
}

test("ephemeral runtime.run runs end-to-end, streams events, returns messages & usage, and leaves stores untouched", async () => {
  const stores: ReadonlyArray<readonly [string, DurableStore]> = [
    ["InMemoryStore", new InMemoryStore()],
    ["SqliteStore", new SqliteStore(":memory:")],
  ];

  for (const [name, store] of stores) {
    const runtime = await AgentRuntime.init({ store });
    try {
      const definition = testDefinition();
      const view = await seedResources(runtime, { agents: [definition] });
      let observedRequest: LlmRequest | undefined;
      let observedContext: ProviderCallContext | undefined;
      const stream: StreamFn = async function* (request, rawCtx) {
        observedRequest = request;
        observedContext = rawCtx as ProviderCallContext;
        yield {
          type: "text_delta",
          text: "ephemeral ",
          partial: { role: "assistant", contentBlocks: [{ type: "text", text: "ephemeral " }] },
        };
        yield {
          type: "text_delta",
          text: "hello",
          partial: { role: "assistant", contentBlocks: [{ type: "text", text: "ephemeral hello" }] },
        };
        yield {
          type: "done",
          response: {
            ...stopResponse("ephemeral hello"),
            usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7 },
          },
        };
      };
      const agentId = `agent_ephemeral_${name}` as AgentId;
      const config: AgentConfiguration = {
        ...ephemeralConfig(`ephemeral-${name}`, view, stream),
        generation: { temperature: 0.25, maxTokens: 128, providerOptions: { trace: "ephemeral" } },
      };

      const run = await runtime.run(config, "say hello", {
        agentId,
        metadata: { tenant: "acme" },
        scope: [...scope],
        cwd: "/tmp/ephemeral-worktree",
      });

      expect(run.id).toMatch(/^run_/);

      // Observe rejects durable cursor
      await expect((async () => {
        for await (const _event of run.observe({ after: "store:1" as EventCursor })) {
          // unreachable
        }
      })()).rejects.toBeInstanceOf(TypeError);

      // respondInteraction rejects on ephemeral run
      await expect(run.respondInteraction({ interactionId: "int_1", input: "yes" })).rejects.toMatchObject({
        code: "input_request_conflict",
      });

      const events: RunEvent[] = [];
      for await (const event of run.observe()) {
        events.push(event);
      }

      const boundary = await run.wait();
      expect(boundary).toMatchObject({
        type: "completed",
        outcome: { message: "ephemeral hello" },
        output: { role: "assistant", agentId, runId: run.id, content: "ephemeral hello" },
        usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7 },
      });

      expect(events.some((e) => e.kind === "message_delta")).toBe(true);
      expect(events.some((e) => e.kind === "message_committed" && e.message.role === "assistant")).toBe(true);
      expect(events.some((e) => e.kind === "run_state_changed" && e.to === "running")).toBe(true);
      expect(events.at(-1)).toMatchObject({ kind: "run_state_changed", to: "completed" });

      const messages = await run.messages();
      expect(messages[0]).toMatchObject({ role: "user", content: "say hello" });
      expect(messages.some((message) => message.role === "assistant" && message.content === "ephemeral hello")).toBe(true);

      const snapshot = await run.snapshot();
      expect(snapshot).toMatchObject({
        runId: run.id,
        agentId,
        state: "completed",
        messageCount: messages.length,
        outcome: { message: "ephemeral hello" },
        output: { role: "assistant", content: "ephemeral hello" },
      });

      expect(observedContext?.run).toMatchObject({
        id: run.id,
        agentId,
        cwd: "/tmp/ephemeral-worktree",
        scope: [...scope],
      });
      expect(observedRequest).toMatchObject({
        temperature: 0.25,
        maxTokens: 128,
        providerOptions: { trace: "ephemeral" },
      });

      // getRun only resolves durable runs, not ephemeral ones
      await expect(runtime.getRun(run.id).snapshot()).rejects.toMatchObject({ code: "run_not_found" });
      expect((await runtime.listAgents()).items).toEqual([]);
      expect((await runtime.listRuns()).items).toEqual([]);
      await expect(runtime.history(agentId)).rejects.toMatchObject({ code: "agent_not_found" });
    } finally {
      await runtime.close();
    }

    expect(await persistedCounts(store)).toEqual({ agents: 0, runs: 0, events: 0 });
  }
});

test("durable runs expose messages() and completed RunBoundary.usage on both stores", async () => {
  const stores: ReadonlyArray<readonly [string, DurableStore]> = [
    ["InMemoryStore", new InMemoryStore()],
    ["SqliteStore", new SqliteStore(":memory:")],
  ];

  for (const [name, store] of stores) {
    const runtime = await AgentRuntime.init({ store });
    try {
      const view = await seedResources(runtime, { agents: [testDefinition()] });
      let call = 0;
      const stream: StreamFn = async function* () {
        call += 1;
        if (call === 1) {
          yield {
            type: "text_delta",
            text: "first",
            partial: { role: "assistant", contentBlocks: [{ type: "text", text: "first" }] },
          };
          yield {
            type: "done",
            response: {
              ...stopResponse("first"),
              usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
            },
          };
          return;
        }
        yield {
          type: "text_delta",
          text: "second",
          partial: { role: "assistant", contentBlocks: [{ type: "text", text: "second" }] },
        };
        yield {
          type: "done",
          response: {
            ...stopResponse("second"),
            usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 },
          },
        };
      };
      const agentId = await runtime.createAgent(ephemeralConfig(`durable-usage-${name}`, view, stream));
      const run1 = await runtime.run(agentId, "hi 1", { idempotencyKey: `u1-${name}` });
      const b1 = await run1.wait();
      expect(b1).toMatchObject({
        type: "completed",
        output: { content: "first" },
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      });
      const m1 = await run1.messages();
      expect(m1.some((m) => m.role === "user" && m.content === "hi 1")).toBe(true);
      expect(m1.some((m) => m.role === "assistant" && m.content === "first")).toBe(true);

      const run2 = await runtime.run(agentId, "hi 2", { idempotencyKey: `u2-${name}` });
      const b2 = await run2.wait();
      expect(b2).toMatchObject({
        type: "completed",
        output: { content: "second" },
        usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 },
      });
      // messages() returns only this run's messages
      const m2 = await run2.messages();
      expect(m2.some((m) => m.role === "user" && m.content === "hi 1")).toBe(false);
      expect(m2.some((m) => m.role === "user" && m.content === "hi 2")).toBe(true);
      expect(m2.every((m) => m.runId === run2.id)).toBe(true);
    } finally {
      await runtime.close();
    }
  }
});

test("ephemeral runtime.run cleanup completes strictly before wait() resolves and observe() closes", async () => {
  const order: string[] = [];
  const extension = loadExtensionFromFactory((api) => {
    api.hooks.on("run_end", async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      order.push("run_end_done");
    });
  }, process.cwd(), "<test:ephemeral-cleanup-order>");

  const stream: StreamFn = async function* () {
    yield { type: "done", response: stopResponse("done") };
  };

  const runtime = await AgentRuntime.init({
    store: new InMemoryStore(),
    bootstrap: async (registry) => {
      await registry.loadExtensions([extension]);
    },
  });

  try {
    const view = await seedResources(runtime, { agents: [testDefinition()] });
    const run = await runtime.run(ephemeralConfig("cleanup-order", view, stream), "go");

    const observePromise = (async () => {
      for await (const _event of run.observe()) {
        // drain
      }
      order.push("observe_closed");
    })();

    const waitPromise = run.wait().then((boundary) => {
      order.push("wait_resolved");
      return boundary;
    });

    const [boundary] = await Promise.all([waitPromise, observePromise]);
    expect(boundary.type).toBe("completed");
    expect(order[0]).toBe("run_end_done");
    expect(order).toContain("observe_closed");
    expect(order).toContain("wait_resolved");
  } finally {
    await runtime.close();
  }
});

test("ephemeral runtime.run handles timeoutMs, signal abort, cancel(), wait({ signal }), and runtime.close()", async () => {
  const waitUntilAborted = (signal: AbortSignal): Promise<never> =>
    new Promise<never>((_resolve, reject) => {
      const rejectAbort = () => {
        reject(signal.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError"));
      };
      if (signal.aborted) rejectAbort();
      else signal.addEventListener("abort", rejectAbort, { once: true });
    });

  let providerSignal: AbortSignal | undefined;
  let streamStarted: (() => void) | undefined;
  const stream: StreamFn = async function* (_request, rawCtx) {
    const ctx = rawCtx as ProviderCallContext;
    providerSignal = ctx.signal;
    streamStarted?.();
    await waitUntilAborted(ctx.signal);
    yield { type: "done", response: stopResponse("never reached") };
  };

  const runtime = await AgentRuntime.init({ store: new InMemoryStore() });
  try {
    const view = await seedResources(runtime, { agents: [testDefinition()] });
    const config = ephemeralConfig("ephemeral-cancellation", view, stream);

    // timeoutMs -> failed with typed code: "timeout"
    const timeoutRun = await runtime.run(config, "hang until timeout", { timeoutMs: 25 });
    await expect(timeoutRun.wait()).resolves.toMatchObject({
      type: "failed",
      failure: { code: "timeout", timeoutMs: 25 },
    });

    // invalid timeout rejects synchronously before returning handle
    await expect(runtime.run(config, "invalid timeout", { timeoutMs: 0 })).rejects.toThrow(
      "timeoutMs must be a positive finite number",
    );

    // caller signal -> cancelled
    const caller = new AbortController();
    const abortRun = await runtime.run(config, "hang until aborted", { signal: caller.signal });
    setTimeout(() => caller.abort(new DOMException("caller stopped the run", "AbortError")), 15);
    await expect(abortRun.wait()).resolves.toMatchObject({
      type: "cancelled",
      reason: "caller stopped the run",
    });
    expect(providerSignal?.aborted).toBe(true);

    // pre-aborted signal rejects before returning handle
    const preAborted = new AbortController();
    preAborted.abort(new DOMException("already stopped", "AbortError"));
    await expect(runtime.run(config, "never start", { signal: preAborted.signal })).rejects.toMatchObject({
      name: "AbortError",
      message: "already stopped",
    });

    // run.cancel(reason) -> cancelled
    const startedCancel = new Promise<void>((resolve) => { streamStarted = resolve; });
    const cancelRun = await runtime.run(config, "hang until cancel");
    await startedCancel;
    await expect(cancelRun.cancel("user cancelled")).resolves.toMatchObject({
      type: "cancelled",
      reason: "user cancelled",
    });

    // wait({ signal }) only aborts the wait call, not the underlying run
    const startedWaitAbort = new Promise<void>((resolve) => { streamStarted = resolve; });
    const waitAbortRun = await runtime.run(config, "hang while wait aborts");
    await startedWaitAbort;
    const waitController = new AbortController();
    setTimeout(() => waitController.abort(), 10);
    await expect(waitAbortRun.wait({ signal: waitController.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect((await waitAbortRun.snapshot()).state).toBe("running");
    await waitAbortRun.cancel("done after wait abort");

    // runtime.close() aborts active ephemeral runs
    const startedClose = new Promise<void>((resolve) => { streamStarted = resolve; });
    const closeRun = await runtime.run(config, "hang until runtime closes");
    await startedClose;
    await runtime.close();
    await expect(closeRun.wait()).resolves.toMatchObject({ type: "cancelled" });
    await expect(runtime.run(config, "after close")).rejects.toMatchObject({ code: "runtime_closed" });
  } finally {
    await runtime.close();
  }
});

test("ephemeral runtime.run dispatches registered custom providers and forwards agentId", async () => {
  let observedAgentId: string | undefined;
  let observedCwd: string | undefined;
  const providerStream: ProviderStreamFn = async function* (_model, _request, ctx) {
    observedAgentId = ctx.run.agentId;
    observedCwd = ctx.run.cwd;
    yield {
      type: "text_delta",
      text: "from custom provider",
      partial: { role: "assistant", contentBlocks: [{ type: "text", text: "from custom provider" }] },
    };
    yield { type: "done", response: stopResponse("from custom provider") };
  };

  const extension = loadExtensionFromFactory((api) => {
    api.models.registerProvider({
      id: "custom-ephemeral-provider",
      displayName: "Custom Ephemeral Provider",
      baseUrl: "http://127.0.0.1:0",
      protocol: "custom-ephemeral",
      stream: providerStream,
      models: [
        {
          id: "custom-model",
          protocol: "custom-ephemeral",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 16_384,
          maxTokens: 4_096,
        },
      ],
    });
  }, process.cwd(), "<test:ephemeral-provider>");

  const runtime = await AgentRuntime.init({
    store: new InMemoryStore(),
    bootstrap: async (registry) => {
      await registry.loadExtensions([extension]);
    },
  });

  try {
    const view = await seedResources(runtime, { agents: [testDefinition()] });
    const agentId = "agent_custom_ephemeral" as AgentId;
    const run = await runtime.run(
      ephemeralConfig("ephemeral-custom-provider", view, undefined, {
        provider: "custom-ephemeral-provider",
        id: "custom-model",
      }),
      "use the registered provider",
      { agentId, cwd: "/tmp/custom-workspace" },
    );
    const boundary = await run.wait();
    expect(boundary).toMatchObject({ type: "completed", output: { content: "from custom provider" } });
    expect(observedAgentId).toBe(agentId);
    expect(observedCwd).toBe("/tmp/custom-workspace");
  } finally {
    await runtime.close();
  }
});

test("ephemeral runtime.run fails cleanly on input_required", async () => {
  const stream: StreamFn = async function* () {
    yield { type: "done", response: { content: "I need more information.", stopReason: "end_turn" } };
  };

  const runtime = await AgentRuntime.init({ store: new InMemoryStore() });
  try {
    const view = await seedResources(runtime, { agents: [testDefinition()] });
    const run = await runtime.run(ephemeralConfig("ephemeral-input-required", view, stream), "ask me");
    await expect(run.wait()).resolves.toMatchObject({
      type: "failed",
      failure: { code: "execution_failed", message: expect.stringMatching(/input_required/) },
    });
    expect((await runtime.listRuns()).items).toEqual([]);
  } finally {
    await runtime.close();
  }
});

test("ephemeral runtime.run rejects out-of-range timeouts and unsafe agentIds", async () => {
  const stream: StreamFn = async function* () {
    yield { type: "done", response: { content: "ok", stopReason: "end_turn" } };
  };

  const runtime = await AgentRuntime.init({ store: new InMemoryStore() });
  try {
    const view = await seedResources(runtime, { agents: [testDefinition()] });
    const config = ephemeralConfig("ephemeral-validation", view, stream);
    await expect(runtime.run(config, "too long", { timeoutMs: 2_147_483_648 })).rejects.toBeInstanceOf(RangeError);
    for (const agentId of ["", "../escape", "a/b"]) {
      await expect(runtime.run(config, "unsafe id", { agentId: agentId as AgentId })).rejects.toThrow(/agentId/);
    }
    expect((await runtime.listAgents()).items).toEqual([]);
    expect((await runtime.listRuns()).items).toEqual([]);
  } finally {
    await runtime.close();
  }
});

test("runtime.run rejects malformed 2-arg control phase calls with TypeError", async () => {
  const stream: StreamFn = async function* () {
    yield { type: "done", response: stopResponse("ok") };
  };

  const runtime = await AgentRuntime.init({ store: new InMemoryStore() });
  try {
    const view = await seedResources(runtime, { agents: [testDefinition()] });
    const agentId = await runtime.createAgent(ephemeralConfig("invalid-2arg", view, stream));
    await expect(async () => runtime.run(agentId, "hi" as never)).toThrow(TypeError);
    await expect(async () => runtime.run(agentId, {} as never)).toThrow(TypeError);
    await expect(async () => runtime.run(agentId, { phase: "   " } as never)).toThrow(TypeError);
    await expect(async () => runtime.run(agentId, null as never)).toThrow(TypeError);
    expect((await runtime.listRuns()).items).toEqual([]);
  } finally {
    await runtime.close();
  }
});

test("runtime.close awaits in-flight ephemeral run teardown before resolving", async () => {
  const events: string[] = [];
  let streamStarted: (() => void) | undefined;
  const started = new Promise<void>((resolve) => { streamStarted = resolve; });

  const extension = loadExtensionFromFactory((api) => {
    api.hooks.on("run_end", async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      events.push("ephemeral_teardown_done");
    });
  }, process.cwd(), "<test:close-awaits-ephemeral>");

  const stream: StreamFn = async function* (_request, rawCtx) {
    const ctx = rawCtx as ProviderCallContext;
    streamStarted?.();
    await new Promise<never>((_resolve, reject) => {
      if (ctx.signal.aborted) reject(ctx.signal.reason ?? new Error("aborted"));
      else ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason ?? new Error("aborted")), { once: true });
    });
    yield { type: "done", response: stopResponse("unreachable") };
  };

  const runtime = await AgentRuntime.init({
    store: new InMemoryStore(),
    bootstrap: async (registry) => {
      await registry.loadExtensions([extension]);
    },
  });

  const view = await seedResources(runtime, { agents: [testDefinition()] });
  const run = await runtime.run(ephemeralConfig("close-teardown", view, stream), "wait");
  await started;
  await runtime.close();
  events.push("runtime_close_resolved");

  expect(events).toEqual(["ephemeral_teardown_done", "runtime_close_resolved"]);
  await expect(run.wait()).resolves.toMatchObject({ type: "cancelled" });
});
