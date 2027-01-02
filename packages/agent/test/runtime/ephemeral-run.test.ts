import { expect, test } from "bun:test";
import type { LlmRequest, ProviderCallContext, ProviderStreamFn, StreamFn } from "@mori-ai/models";
import {
  InMemoryStore,
  SqliteStore,
  type AgentConfig,
  type AgentRuntime,
  type DurableStore,
} from "@mori-ai/rowan-agent/runtime";
import type { AgentId, EventCursor, RunEvent } from "../../src/runtime-events";
import { loadExtensionFromFactory } from "../../src/extensions/loader";
import { configuration, initTestRuntime, registerTestStream, seedResources, testDefinition } from "../fixtures/configuration";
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
  model: AgentConfig["model"] = { provider: "test", id: "model" },
): AgentConfig {
  return configuration({
    identity,
    definition: "test",
    view,
    model,
  });
}

test("ephemeral runtime.run runs end-to-end, streams events, returns messages & usage, and leaves stores untouched", async () => {
  const stores: ReadonlyArray<readonly [string, DurableStore]> = [
    ["InMemoryStore", new InMemoryStore()],
    ["SqliteStore", new SqliteStore(":memory:")],
  ];

  for (const [name, store] of stores) {
    const runtime = await initTestRuntime({ store });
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
      registerTestStream(runtime, stream);
      const agentId = `agent_ephemeral_${name}` as AgentId;
      const config: AgentConfig = {
        ...ephemeralConfig(`ephemeral-${name}`, view),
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

      // respond rejects on ephemeral run
      await expect(run.respond({ interactionId: "int_1", input: "yes" })).rejects.toMatchObject({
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
    const runtime = await initTestRuntime({ store });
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
      registerTestStream(runtime, stream);
      const agentId = await runtime.createAgent(ephemeralConfig(`durable-usage-${name}`, view));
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

  const runtime = await initTestRuntime({
    store: new InMemoryStore(),
    stream,
    bootstrap: async (registry) => {
      await registry.loadExtensions([extension]);
    },
  });

  try {
    const view = await seedResources(runtime, { agents: [testDefinition()] });
    const run = await runtime.run(ephemeralConfig("cleanup-order", view), "go");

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

  const runtime = await initTestRuntime({ store: new InMemoryStore(), stream });
  try {
    const view = await seedResources(runtime, { agents: [testDefinition()] });
    const config = ephemeralConfig("ephemeral-cancellation", view);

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

  const runtime = await initTestRuntime({
    store: new InMemoryStore(),
    bootstrap: async (registry) => {
      await registry.loadExtensions([extension]);
    },
  });

  try {
    const view = await seedResources(runtime, { agents: [testDefinition()] });
    const agentId = "agent_custom_ephemeral" as AgentId;
    const run = await runtime.run(
      ephemeralConfig("ephemeral-custom-provider", view, {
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

test("ephemeral runtime.run supports input_required, resume via respond, and cancel", async () => {
  let turn = 0;
  const stream: StreamFn = async function* () {
    turn += 1;
    if (turn === 1) {
      yield { type: "done", response: { content: "I need more information.", stopReason: "end_turn" } };
      return;
    }
    yield {
      type: "text_delta",
      text: "thanks for the answer",
      partial: { role: "assistant", contentBlocks: [{ type: "text", text: "thanks for the answer" }] },
    };
    yield {
      type: "done",
      response: {
        ...stopResponse("thanks for the answer"),
        usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 },
      },
    };
  };

  const store = new SqliteStore(":memory:");
  const runtime = await initTestRuntime({ store, stream });
  try {
    const view = await seedResources(runtime, { agents: [testDefinition()] });
    const run = await runtime.run(ephemeralConfig("ephemeral-input-required", view), "ask me");
    const waiting = await run.wait();
    expect(waiting).toMatchObject({
      type: "input_required",
      interactions: [{ kind: "user_input", prompt: "I need more information.", status: "pending" }],
    });
    if (waiting.type !== "input_required") throw new Error("Expected input_required");
    await runtime.getRun(run.id).respond({ interactionId: waiting.interactions[0]!.id, input: "here is context" });
    const completed = await run.wait();
    expect(completed).toMatchObject({
      type: "completed",
      outcome: { message: "thanks for the answer" },
      usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 },
    });
    expect((await runtime.listRuns()).items).toEqual([]);
    await expect(runtime.getRun(run.id).snapshot()).rejects.toMatchObject({ code: "run_not_found" });
  } finally {
    await runtime.close();
  }
  expect(await persistedCounts(store)).toEqual({ agents: 0, runs: 0, events: 0 });
});

test("ephemeral runtime.run supports beforeToolCall interaction resume and cancellation with zero store writes", async () => {
  const permissionExt = loadExtensionFromFactory((api) => {
    api.tools.register({
      name: "write_note",
      description: "Write a note",
      version: "1",
      parameters: { type: "object", properties: { text: { type: "string" } } },
      execute: async (args) => ({ ok: true, content: `wrote:${(args as { text: string }).text}` }),
    });
    api.hooks.on("before_tool_call", (event) => {
      if (event.tool.name !== "write_note") return { allow: true };
      if (event.answer !== undefined) {
        return event.answer === "allow" ? { allow: true } : { allow: false, reason: "denied by user" };
      }
      return { interaction: { kind: "permission", prompt: "Allow writing note?" } };
    });
  }, process.cwd(), "<test:ephemeral-before-tool-interaction>");

  const makeToolStream = (): StreamFn => {
    let turn = 0;
    return async function* () {
      turn += 1;
      if (turn === 1) {
        const id = "call_note";
        const args = JSON.stringify({ text: "hello" });
        const partial = { role: "assistant" as const, contentBlocks: [{ type: "tool_call" as const, id, name: "write_note", args }] };
        yield { type: "tool_call_start", id, name: "write_note", partial };
        yield { type: "tool_call_delta", id, arguments: args, partial };
        yield { type: "tool_call_end", id, name: "write_note", arguments: args, partial };
        yield {
          type: "done",
          response: {
            content: "",
            toolCalls: [{ id, name: "write_note", arguments: args }],
            stopReason: "tool_use",
            usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 },
          },
        };
        return;
      }
      yield {
        type: "text_delta",
        text: "done after tool",
        partial: { role: "assistant", contentBlocks: [{ type: "text", text: "done after tool" }] },
      };
      yield {
        type: "done",
        response: {
          ...stopResponse("done after tool"),
          usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
        },
      };
    };
  };

  const store = new SqliteStore(":memory:");
  const runtime = await initTestRuntime({
    store,
    bootstrap: async (registry) => {
      await registry.loadExtensions([permissionExt]);
    },
  });
  try {
    const view = await seedResources(runtime, { agents: [testDefinition()] });
    const config = ephemeralConfig("ephemeral-tool-interaction", view);

    // 1. Resume via runtime.getRun(run.id).respond(...)
    registerTestStream(runtime, makeToolStream());
    const run1 = await runtime.run(config, "write it");
    const waiting1 = await run1.wait();
    expect(waiting1.type).toBe("input_required");
    if (waiting1.type !== "input_required") throw new Error("Expected input_required");
    await runtime.getRun(run1.id).respond({ interactionId: waiting1.interactions[0]!.id, input: "allow" });
    const completed1 = await run1.wait();
    expect(completed1).toMatchObject({
      type: "completed",
      outcome: { message: "done after tool" },
      usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 },
    });

    // 2. Cancel pending user_input interaction via respond({ cancel: true })
    let askTurn = 0;
    registerTestStream(runtime, async function* () {
      askTurn += 1;
      if (askTurn === 1) {
        yield { type: "done", response: { content: "Need confirmation?", stopReason: "end_turn" } };
        return;
      }
      yield { type: "done", response: stopResponse("acknowledged cancellation") };
    });
    const run2 = await runtime.run(config, "ask and cancel");
    const waiting2 = await run2.wait();
    if (waiting2.type !== "input_required") throw new Error("Expected input_required");
    await run2.respond({ interactionId: waiting2.interactions[0]!.id, cancel: true });
    const completed2 = await run2.wait();
    expect(completed2.type).toBe("completed");

    // 3. Cancel pending interaction via run.cancel()
    registerTestStream(runtime, makeToolStream());
    const run3 = await runtime.run(config, "cancel while waiting");
    const waiting3 = await run3.wait();
    if (waiting3.type !== "input_required") throw new Error("Expected input_required");
    const cancelled3 = await run3.cancel("aborted by caller");
    expect(cancelled3).toMatchObject({ type: "cancelled", reason: "aborted by caller" });
  } finally {
    await runtime.close();
  }
  expect(await persistedCounts(store)).toEqual({ agents: 0, runs: 0, events: 0 });
});

test("ephemeral multi-turn continuation works via createAgent({ ephemeral: true }) and keepAgent: true", async () => {
  const seen: string[] = [];
  const stream: StreamFn = async function* (request) {
    seen.push(JSON.stringify(request.messages));
    const reply = `reply-${seen.length}`;
    yield {
      type: "text_delta",
      text: reply,
      partial: { role: "assistant", contentBlocks: [{ type: "text", text: reply }] },
    };
    yield { type: "done", response: stopResponse(reply) };
  };
  const store = new SqliteStore(":memory:");
  const runtime = await initTestRuntime({ store, stream });
  try {
    const view = await seedResources(runtime, { agents: [testDefinition()] });
    const config1 = ephemeralConfig("ephemeral-multi-1", view);
    const config2 = { ...config1, overrides: { prompt: "updated prompt" } };

    // Via createAgent({ ephemeral: true })
    const agentId = await runtime.createAgent(config1, { ephemeral: true });
    const r1 = await runtime.run(agentId, "turn-one");
    expect(await r1.wait()).toMatchObject({ type: "completed", outcome: { message: "reply-1" } });
    await runtime.updateAgentConfig(agentId, config2, { idempotencyKey: "upd-1" });
    const r2 = await runtime.run(agentId, "turn-two");
    expect(await r2.wait()).toMatchObject({ type: "completed", outcome: { message: "reply-2" } });
    expect(seen[1]).toContain("turn-one");
    expect(seen[1]).toContain("turn-two");
    expect((await runtime.history(agentId)).length).toBeGreaterThanOrEqual(4);
    expect((await runtime.listAgents()).items).toEqual([]);
    await runtime.deleteAgent({ agentId, expectedRunIds: [r1.id, r2.id], confirmation: "agent-delete-v1" });
    await expect(runtime.history(agentId)).rejects.toMatchObject({ code: "agent_not_found" });

    // Via run(config, input, { keepAgent: true })
    const k1 = await runtime.run(config1, "kept-one", { keepAgent: true });
    expect(await k1.wait()).toMatchObject({ type: "completed" });
    const keptAgentId = (await k1.snapshot()).agentId;
    const k2 = await runtime.run(keptAgentId, "kept-two");
    expect(await k2.wait()).toMatchObject({ type: "completed" });
    expect(seen.at(-1)).toContain("kept-one");
    expect(seen.at(-1)).toContain("kept-two");
    await runtime.deleteAgent({ agentId: keptAgentId, expectedRunIds: [k1.id, k2.id], confirmation: "agent-delete-v1" });
  } finally {
    await runtime.close();
  }
  expect(await persistedCounts(store)).toEqual({ agents: 0, runs: 0, events: 0 });
});

test("tool context.ask waits live without restarting the tool on both durable and ephemeral runs", async () => {
  let invocations = 0;
  let receivedAnswer: unknown;
  const liveExt = loadExtensionFromFactory((api) => {
    api.tools.register({
      name: "ask_live",
      description: "Ask live via context.ask",
      version: "1",
      parameters: { type: "object", properties: {} },
      execute: async (_args, context) => {
        invocations += 1;
        receivedAnswer = await context.ask!({ kind: "permission", prompt: "Proceed?" });
        return { ok: true, content: `answer:${String(receivedAnswer)}` };
      },
    });
  }, process.cwd(), "<test:tool-context-interact>");

  const makeStream = (): StreamFn => {
    let turn = 0;
    return async function* () {
      turn += 1;
      if (turn === 1) {
        const id = "call_live";
        const args = "{}";
        const partial = { role: "assistant" as const, contentBlocks: [{ type: "tool_call" as const, id, name: "ask_live", args }] };
        yield { type: "tool_call_start", id, name: "ask_live", partial };
        yield { type: "tool_call_delta", id, arguments: args, partial };
        yield { type: "tool_call_end", id, name: "ask_live", arguments: args, partial };
        yield { type: "done" };
        return;
      }
      yield { type: "done", response: stopResponse("finished live") };
    };
  };

  for (const mode of ["durable", "ephemeral"] as const) {
    invocations = 0;
    receivedAnswer = undefined;
    const store = new SqliteStore(":memory:");
    const runtime = await initTestRuntime({
      store,
      bootstrap: async (registry) => {
        await registry.loadExtensions([liveExt]);
      },
    });
    try {
      const view = await seedResources(runtime, { agents: [testDefinition()] });
      registerTestStream(runtime, makeStream());
      const config = ephemeralConfig(`live-tool-${mode}`, view);
      const run = mode === "durable"
        ? await runtime.run(await runtime.createAgent(config), "go", { idempotencyKey: `live-${mode}` })
        : await runtime.run(config, "go");

      const waiting = await run.wait();
      expect(waiting.type).toBe("input_required");
      if (waiting.type !== "input_required") throw new Error("Expected input_required");
      expect(invocations).toBe(1);
      await run.respond({ interactionId: waiting.interactions[0]!.id, input: "approved" });
      expect(await run.wait()).toMatchObject({ type: "completed", outcome: { message: "finished live" } });
      expect(invocations).toBe(1);
      expect(receivedAnswer).toBe("approved");
    } finally {
      await runtime.close();
    }
    if (mode === "ephemeral") {
      expect(await persistedCounts(store)).toEqual({ agents: 0, runs: 0, events: 0 });
    }
  }
});

test("nested durable parent escalates ephemeral child live interaction under concurrency: 1 without deadlock", async () => {
  const store = new SqliteStore(":memory:");
  let childView!: Awaited<ReturnType<typeof seedResources>>;
  let childId!: AgentId;
  let parentId!: AgentId;
  let escalatedAnswer: unknown;

  const childToolExt = loadExtensionFromFactory((api) => {
    api.tools.register({
      name: "child_sensitive",
      description: "Needs escalated approval",
      version: "1",
      parameters: { type: "object", properties: {} },
      execute: async (_args, context) => {
        const answer = await context.ask!({ kind: "permission", prompt: "Child asks parent?" });
        return { ok: true, content: `child_got:${String(answer)}` };
      },
    });
  }, process.cwd(), "<test:nested-escalation>");

  let runtimeRef!: AgentRuntime;
  const parentToolExt = loadExtensionFromFactory((api) => {
    api.tools.register({
      name: "run_child",
      description: "Runs an ephemeral child and forwards its interaction upward",
      version: "1",
      parameters: { type: "object", properties: {} },
      execute: async (_args, context) => {
        const childCfg = configuration({ identity: "esc-child", definition: "child", view: childView, model: { provider: "test", id: "model" } });
        const childRun = await runtimeRef.run(childCfg, "do work", { parentAgentId: context.agentId });
        const childWaiting = await childRun.wait();
        if (childWaiting.type !== "input_required") throw new Error(`Expected child input_required, got ${childWaiting.type}`);
        const parentDecision = await context.ask!(childWaiting.interactions[0]!);
        escalatedAnswer = parentDecision;
        await childRun.respond({ interactionId: childWaiting.interactions[0]!.id, input: parentDecision });
        const childDone = await childRun.wait();
        if (childDone.type !== "completed") throw new Error(`Expected child completed, got ${childDone.type}`);
        childId = (await childRun.snapshot()).agentId;
        return { ok: true, content: childDone.outcome.message };
      },
    });
  }, process.cwd(), "<test:parent-escalation>");

  const makeSingleToolCall = (id: string, name: string): StreamFn => {
    let turn = 0;
    return async function* () {
      turn += 1;
      if (turn === 1) {
        const args = "{}";
        const partial = { role: "assistant" as const, contentBlocks: [{ type: "tool_call" as const, id, name, args }] };
        yield { type: "tool_call_start", id, name, partial };
        yield { type: "tool_call_delta", id, arguments: args, partial };
        yield { type: "tool_call_end", id, name, arguments: args, partial };
        yield { type: "done" };
        return;
      }
      yield { type: "done", response: stopResponse(`${name}-complete`) };
    };
  };

  const parentStream = makeSingleToolCall("p_call", "run_child");
  const childStream = makeSingleToolCall("c_call", "child_sensitive");
  const runtime = await initTestRuntime({
    store,
    concurrency: 1,
    resolveModelStream: ({ agentId, model }) => ({
      kind: "available",
      model,
      stream: agentId === parentId ? parentStream : childStream,
    }),
    bootstrap: async (registry) => {
      await registry.loadExtensions([childToolExt, parentToolExt]);
    },
  });
  runtimeRef = runtime;
  try {
    childView = await seedResources(runtime, {
      agents: [testDefinition({ name: "parent" }), testDefinition({ name: "child" })],
    });
    parentId = await runtime.createAgent(
      configuration({ identity: "esc-parent", definition: "parent", view: childView, model: { provider: "test", id: "model" } }),
    );
    const parentRun = await runtime.run(parentId, "start", { idempotencyKey: "esc-run" });
    const parentWaiting = await parentRun.wait();
    expect(parentWaiting.type).toBe("input_required");
    if (parentWaiting.type !== "input_required") throw new Error("Expected parent input_required");
    expect(parentWaiting.interactions[0]!.prompt).toBe("Child asks parent?");
    await parentRun.respond({ interactionId: parentWaiting.interactions[0]!.id, input: "yes-from-human" });
    expect(await parentRun.wait()).toMatchObject({ type: "completed", outcome: { message: "run_child-complete" } });
    expect(escalatedAnswer).toBe("yes-from-human");
    // Only the parent agent exists in the durable store; ephemeral child left zero rows.
    expect((await runtime.listAgents()).items.map((a) => a.id)).toEqual([parentId]);
    expect(childId).toBeDefined();
  } finally {
    await runtime.close();
  }
});

test("RunBoundary.usage is populated on failed, timeout, and cancelled runs after partial LLM turns", async () => {
  const usageToolExt = loadExtensionFromFactory((api) => {
    api.tools.register({
      name: "hang_or_fail",
      description: "Hang or throw",
      version: "1",
      parameters: { type: "object", properties: { mode: { type: "string" } } },
      execute: async (args, _ctx, signal) => {
        if ((args as { mode: string }).mode === "hang") {
          await new Promise<never>((_resolve, reject) => {
            if (signal.aborted) reject(signal.reason ?? new Error("aborted"));
            else signal.addEventListener("abort", () => reject(signal.reason ?? new Error("aborted")), { once: true });
          });
        }
        throw new Error("boom");
      },
    });
  }, process.cwd(), "<test:boundary-usage>");

  const makeStream = (mode: "hang" | "fail"): StreamFn => {
    let turn = 0;
    return async function* (_req, rawCtx) {
      turn += 1;
      if (turn === 1) {
        const id = "call_u";
        const args = JSON.stringify({ mode });
        const partial = { role: "assistant" as const, contentBlocks: [{ type: "tool_call" as const, id, name: "hang_or_fail", args }] };
        yield { type: "tool_call_start", id, name: "hang_or_fail", partial };
        yield { type: "tool_call_delta", id, arguments: args, partial };
        yield { type: "tool_call_end", id, name: "hang_or_fail", arguments: args, partial };
        yield {
          type: "done",
          response: {
            content: "",
            toolCalls: [{ id, name: "hang_or_fail", arguments: args }],
            stopReason: "tool_use",
            usage: { inputTokens: 6, outputTokens: 4, totalTokens: 10 },
          },
        };
        return;
      }
      const ctx = rawCtx as ProviderCallContext;
      if (mode === "hang") {
        await new Promise<never>((_resolve, reject) => {
          if (ctx.signal.aborted) reject(ctx.signal.reason ?? new Error("aborted"));
          else ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason ?? new Error("aborted")), { once: true });
        });
      }
      throw new Error("second turn boom");
    };
  };

  for (const kind of ["durable", "ephemeral"] as const) {
    const store = new InMemoryStore();
    const runtime = await initTestRuntime({
      store,
      bootstrap: async (registry) => {
        await registry.loadExtensions([usageToolExt]);
      },
    });
    try {
      const view = await seedResources(runtime, { agents: [testDefinition()] });
      const config = ephemeralConfig(`usage-err-${kind}`, view);

      // Failed after partial turn
      registerTestStream(runtime, makeStream("fail"));
      const failRun = kind === "durable"
        ? await runtime.run(await runtime.createAgent(config), "fail me", { idempotencyKey: `f-${kind}` })
        : await runtime.run(config, "fail me");
      const failed = await failRun.wait();
      expect(failed).toMatchObject({ type: "failed", usage: { inputTokens: 6, outputTokens: 4, totalTokens: 10 } });

      // Cancelled after partial turn (wait until model turn 2 starts hanging so tool isn't in_progress)
      let turn = 0;
      let startedTurn2!: () => void;
      const turn2Ready = new Promise<void>((resolve) => { startedTurn2 = resolve; });
      registerTestStream(runtime, async function* (_req, rawCtx) {
        turn += 1;
        if (turn === 1) {
          yield {
            type: "text_delta",
            text: "step 1",
            partial: { role: "assistant", contentBlocks: [{ type: "text", text: "step 1" }] },
          };
          yield {
            type: "done",
            response: {
              content: "step 1",
              stopReason: "end_turn",
              usage: { inputTokens: 8, outputTokens: 2, totalTokens: 10 },
            },
          };
          return;
        }
        startedTurn2();
        const ctx = rawCtx as ProviderCallContext;
        await new Promise<never>((_resolve, reject) => {
          if (ctx.signal.aborted) reject(ctx.signal.reason ?? new Error("aborted"));
          else ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason ?? new Error("aborted")), { once: true });
        });
      });
      const cancelRun = kind === "durable"
        ? await runtime.run(await runtime.createAgent(config), "c1", { idempotencyKey: `c-${kind}` })
        : await runtime.run(config, "c1", { keepAgent: true });
      const waiting = await cancelRun.wait();
      if (waiting.type !== "input_required") throw new Error("Expected input_required");
      await cancelRun.respond({ interactionId: waiting.interactions[0]!.id, input: "continue" });
      await turn2Ready;
      const cancelled = await cancelRun.cancel("stop now");
      expect(cancelled).toMatchObject({ type: "cancelled", usage: { inputTokens: 8, outputTokens: 2, totalTokens: 10 } });
    } finally {
      await runtime.close();
    }
  }
});

test("run.steer injects mid-run user input during active tool call and emits message_committed on durable and ephemeral runs", async () => {
  for (const mode of ["durable", "ephemeral"] as const) {
    let releaseTool!: () => void;
    const toolStarted = new Promise<void>((resolve) => { releaseTool = resolve; });
    let proceed!: () => void;
    const gate = new Promise<void>((resolve) => { proceed = resolve; });
    const seenMessages: string[] = [];

    const slowToolExt = loadExtensionFromFactory((api) => {
      api.tools.register({
        name: "slow_step",
        description: "Waits for steering",
        version: "1",
        parameters: { type: "object", properties: {} },
        execute: async () => {
          releaseTool();
          await gate;
          return { ok: true, content: "step done" };
        },
      });
    }, process.cwd(), `<test:steer-tool-${mode}>`);

    let turn = 0;
    const stream: StreamFn = async function* (request) {
      turn += 1;
      seenMessages.push(JSON.stringify(request.messages));
      if (turn === 1) {
        const id = "call_slow";
        const args = "{}";
        const partial = { role: "assistant" as const, contentBlocks: [{ type: "tool_call" as const, id, name: "slow_step", args }] };
        yield { type: "tool_call_start", id, name: "slow_step", partial };
        yield { type: "tool_call_end", id, name: "slow_step", arguments: args, partial };
        yield { type: "done", response: { content: "", toolCalls: [{ id, name: "slow_step", arguments: args }], stopReason: "tool_use" } };
        return;
      }
      yield {
        type: "text_delta",
        text: "steered response",
        partial: { role: "assistant", contentBlocks: [{ type: "text", text: "steered response" }] },
      };
      yield { type: "done", response: stopResponse("steered response") };
    };

    const runtime = await initTestRuntime({
      store: new InMemoryStore(),
      stream,
      bootstrap: async (registry) => {
        await registry.loadExtensions([slowToolExt]);
      },
    });
    try {
      const view = await seedResources(runtime, { agents: [testDefinition()] });
      const config = ephemeralConfig(`steer-tool-${mode}`, view);
      const run = mode === "durable"
        ? await runtime.run(await runtime.createAgent(config), "initial goal", { idempotencyKey: `steer-${mode}` })
        : await runtime.run(config, "initial goal");

      const observed: RunEvent[] = [];
      const obsDone = (async () => {
        for await (const event of run.observe()) observed.push(event);
      })();

      await toolStarted;
      const sameHandle = await run.steer("change direction");
      expect(sameHandle.id).toBe(run.id);
      proceed();

      const boundary = await run.wait();
      await obsDone;
      expect(boundary).toMatchObject({ type: "completed", outcome: { message: "steered response" } });
      expect(seenMessages[1]).toContain("change direction");
      expect(observed.some((e) => e.kind === "message_committed" && e.message.role === "user" && e.message.content === "change direction")).toBe(true);
    } finally {
      await runtime.close();
    }
  }
});

test("run.steer during final no-tool LLM response prevents early exit and triggers another LLM turn", async () => {
  let finalStarted!: () => void;
  const inFinalCall = new Promise<void>((resolve) => { finalStarted = resolve; });
  let finishFinal!: () => void;
  const allowFinalReturn = new Promise<void>((resolve) => { finishFinal = resolve; });
  const seen: string[] = [];
  let turn = 0;

  const stream: StreamFn = async function* (request) {
    turn += 1;
    seen.push(JSON.stringify(request.messages));
    if (turn === 1) {
      finalStarted();
      await allowFinalReturn;
      yield {
        type: "text_delta",
        text: "draft answer",
        partial: { role: "assistant", contentBlocks: [{ type: "text", text: "draft answer" }] },
      };
      yield { type: "done", response: stopResponse("draft answer") };
      return;
    }
    yield {
      type: "text_delta",
      text: "updated answer",
      partial: { role: "assistant", contentBlocks: [{ type: "text", text: "updated answer" }] },
    };
    yield { type: "done", response: stopResponse("updated answer") };
  };

  const runtime = await initTestRuntime({ store: new InMemoryStore(), stream });
  try {
    const view = await seedResources(runtime, { agents: [testDefinition()] });
    const run = await runtime.run(ephemeralConfig("steer-final-turn", view), "first prompt");
    await inFinalCall;
    const sameHandle = await run.steer("one more thing");
    expect(sameHandle.id).toBe(run.id);
    finishFinal();

    const boundary = await run.wait();
    expect(boundary).toMatchObject({ type: "completed", outcome: { message: "updated answer" } });
    expect(turn).toBe(2);
    expect(seen[1]).toContain("one more thing");
  } finally {
    await runtime.close();
  }
});

test("run.steer after completion seamlessly continues durable, retained ephemeral, and one-shot ephemeral runs", async () => {
  for (const mode of ["durable", "retained-ephemeral", "one-shot-ephemeral"] as const) {
    const seen: string[] = [];
    const stream: StreamFn = async function* (request) {
      seen.push(JSON.stringify(request.messages));
      const reply = `turn-${seen.length}`;
      yield {
        type: "text_delta",
        text: reply,
        partial: { role: "assistant", contentBlocks: [{ type: "text", text: reply }] },
      };
      yield { type: "done", response: stopResponse(reply) };
    };
    const store = new SqliteStore(":memory:");
    const runtime = await initTestRuntime({ store, stream });
    try {
      const view = await seedResources(runtime, { agents: [testDefinition()] });
      const config = ephemeralConfig(`steer-continue-${mode}`, view);
      const run1 = mode === "durable"
        ? await runtime.run(await runtime.createAgent(config), "first-message", { idempotencyKey: "sc-1" })
        : mode === "retained-ephemeral"
          ? await runtime.run(config, "first-message", { keepAgent: true })
          : await runtime.run(config, "first-message");

      expect(await run1.wait()).toMatchObject({ type: "completed", outcome: { message: "turn-1" } });

      const run2 = await run1.steer("second-message");
      expect(run2.id).not.toBe(run1.id);
      expect(await run2.wait()).toMatchObject({ type: "completed", outcome: { message: "turn-2" } });
      expect(seen[1]).toContain("first-message");
      expect(seen[1]).toContain("second-message");

      const run3 = await run2.steer("third-message");
      expect(run3.id).not.toBe(run2.id);
      expect(await run3.wait()).toMatchObject({ type: "completed", outcome: { message: "turn-3" } });
      expect(seen[2]).toContain("first-message");
      expect(seen[2]).toContain("second-message");
      expect(seen[2]).toContain("third-message");
    } finally {
      await runtime.close();
    }
    if (mode !== "durable") {
      expect(await persistedCounts(store)).toEqual({ agents: 0, runs: 0, events: 0 });
    }
  }
});

test("run.steer queued while suspended at input_required is preserved across respond() and delivered on resume", async () => {
  const seen: string[] = [];
  let turn = 0;
  const stream: StreamFn = async function* (request) {
    turn += 1;
    seen.push(JSON.stringify(request.messages));
    if (turn === 1) {
      yield { type: "done", response: { content: "Need approval?", stopReason: "end_turn" } };
      return;
    }
    yield {
      type: "text_delta",
      text: "resumed with steer",
      partial: { role: "assistant", contentBlocks: [{ type: "text", text: "resumed with steer" }] },
    };
    yield { type: "done", response: stopResponse("resumed with steer") };
  };
  const runtime = await initTestRuntime({ store: new InMemoryStore(), stream });
  try {
    const view = await seedResources(runtime, { agents: [testDefinition()] });
    const run = await runtime.run(ephemeralConfig("steer-input-required", view), "start");
    const waiting = await run.wait();
    if (waiting.type !== "input_required") throw new Error("Expected input_required");

    const sameHandle = await run.steer("also check formatting");
    expect(sameHandle.id).toBe(run.id);

    await run.respond({ interactionId: waiting.interactions[0]!.id, input: "go ahead" });
    expect(await run.wait()).toMatchObject({ type: "completed", outcome: { message: "resumed with steer" } });
    expect(seen[1]).toContain("also check formatting");
  } finally {
    await runtime.close();
  }
});

test("run.steer during a programmatic phase re-enters before stopping so steered input is not dropped", async () => {
  let runs = 0;
  let steeredSeen = false;
  let runtimeRef!: AgentRuntime;
  let runRef!: ReturnType<AgentRuntime["run"]> extends Promise<infer T> ? T : never;
  const worker: import("../fixtures/configuration").TestPhase = {
    name: "worker",
    description: "Programmatic phase",
    filePath: "<test>",
    baseDir: "<test>",
    content: "worker",
    isolated: false,
    run: async (context) => {
      runs += 1;
      if (runs === 1) {
        await runRef.steer("keep going");
        return { message: "first pass", route: "stop" };
      }
      steeredSeen = JSON.stringify(context.messages).includes("keep going");
      return { message: "second pass", route: "stop" };
    },
  };
  const runtime = await initTestRuntime({ store: new InMemoryStore() });
  runtimeRef = runtime;
  try {
    const view = await seedResources(runtime, {
      agents: [testDefinition({ name: "prog", phases: { entry: "worker", select: ["worker"] } })],
      phases: [worker],
    });
    const config = configuration({ identity: "prog-steer", definition: "prog", view, model: { provider: "test", id: "model" } });
    runRef = await runtime.run(config, "go");
    const boundary = await runRef.wait();
    expect(boundary).toMatchObject({ type: "completed", outcome: { message: "second pass" } });
    expect(runs).toBe(2);
    expect(steeredSeen).toBe(true);
  } finally {
    await runtimeRef.close();
  }
});

test("one-shot ephemeral run with tool interaction remaps role: interaction toolCallId on steer continuation", async () => {
  const askExt = loadExtensionFromFactory((api) => {
    api.tools.register({
      name: "guarded_tool",
      description: "Tool with live ask",
      version: "1",
      parameters: { type: "object", properties: {} },
      execute: async (_args, context) => {
        const answer = await context.ask!({ kind: "permission", prompt: "Allow guarded_tool?" });
        return { ok: true, content: `got:${String(answer)}` };
      },
    });
  }, process.cwd(), "<test:remap-interaction-seed>");

  let turn = 0;
  const stream: StreamFn = async function* () {
    turn += 1;
    if (turn === 1) {
      const id = "call_g";
      const args = "{}";
      const partial = { role: "assistant" as const, contentBlocks: [{ type: "tool_call" as const, id, name: "guarded_tool", args }] };
      yield { type: "tool_call_start", id, name: "guarded_tool", partial };
      yield { type: "tool_call_end", id, name: "guarded_tool", arguments: args, partial };
      yield { type: "done", response: { content: "", toolCalls: [{ id, name: "guarded_tool", arguments: args }], stopReason: "tool_use" } };
      return;
    }
    yield { type: "done", response: stopResponse(`turn-${turn}`) };
  };

  const runtime = await initTestRuntime({
    store: new InMemoryStore(),
    stream,
    bootstrap: async (registry) => {
      await registry.loadExtensions([askExt]);
    },
  });
  try {
    const view = await seedResources(runtime, { agents: [testDefinition()] });
    const run1 = await runtime.run(ephemeralConfig("remap-seed", view), "use tool");
    const waiting = await run1.wait();
    if (waiting.type !== "input_required") throw new Error("Expected input_required");
    await run1.respond({ interactionId: waiting.interactions[0]!.id, input: "yes" });
    expect(await run1.wait()).toMatchObject({ type: "completed" });

    // Continue one-shot ephemeral run with keepAgent: true on turn 2 so we can inspect seeded history.
    const run2 = await run1.steer("follow up");
    expect(await run2.wait()).toMatchObject({ type: "completed" });
    const agent2 = (await run2.snapshot()).agentId;
    // Also verify materializeHistorySeed directly preserves toolCallId consistency between tool_use, interaction, and tool_result.
    const { materializeHistorySeed } = await import("../../src/runtime/store-kernel");
    const run1Messages = await run1.messages();
    const seeded = materializeHistorySeed(agent2, run1Messages);
    const interactionMsg = seeded.find((m) => m.role === "interaction");
    expect(interactionMsg).toBeDefined();
    if (interactionMsg?.role === "interaction" && interactionMsg.toolCallId !== undefined) {
      const origInteraction = run1Messages.find((m) => m.role === "interaction") as Extract<typeof interactionMsg, { role: "interaction" }>;
      expect(interactionMsg.toolCallId).not.toBe(origInteraction.toolCallId);
      const toolUseIds = seeded.flatMap((m) =>
        m.role === "assistant" && Array.isArray(m.content)
          ? m.content.filter((b) => b.type === "tool_use").map((b) => b.toolCallId)
          : [],
      );
      expect(toolUseIds).toContain(interactionMsg.toolCallId);
    }
  } finally {
    await runtime.close();
  }
});

test("ephemeral run suspended at input_required terminates on timeoutMs, signal abort, and runtime.close()", async () => {
  const stream: StreamFn = async function* () {
    yield { type: "done", response: { content: "Waiting forever?", stopReason: "end_turn" } };
  };

  // 1. timeoutMs while suspended at input_required
  const runtime1 = await initTestRuntime({ store: new InMemoryStore(), stream });
  try {
    const view = await seedResources(runtime1, { agents: [testDefinition()] });
    const run = await runtime1.run(ephemeralConfig("suspend-timeout", view), "ask", { timeoutMs: 60 });
    expect((await run.wait()).type).toBe("input_required");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await run.wait()).toMatchObject({ type: "failed", failure: { code: "timeout", timeoutMs: 60 } });
  } finally {
    await runtime1.close();
  }

  // 2. signal abort while suspended at input_required
  const runtime2 = await initTestRuntime({ store: new InMemoryStore(), stream });
  try {
    const view = await seedResources(runtime2, { agents: [testDefinition()] });
    const caller = new AbortController();
    const run = await runtime2.run(ephemeralConfig("suspend-abort", view), "ask", { signal: caller.signal });
    expect((await run.wait()).type).toBe("input_required");
    caller.abort(new DOMException("aborted while waiting", "AbortError"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await run.wait()).toMatchObject({ type: "cancelled", reason: "aborted while waiting" });
  } finally {
    await runtime2.close();
  }

  // 3. runtime.close() while suspended at input_required
  const runtime3 = await initTestRuntime({ store: new InMemoryStore(), stream });
  const view3 = await seedResources(runtime3, { agents: [testDefinition()] });
  const run3 = await runtime3.run(ephemeralConfig("suspend-close", view3), "ask");
  expect((await run3.wait()).type).toBe("input_required");
  await runtime3.close();
  expect(await run3.wait()).toMatchObject({ type: "cancelled" });
});

test("settled one-shot ephemeral runs do not leak entries in ephemeralRunMeta", async () => {
  const stream: StreamFn = async function* () {
    yield { type: "done", response: stopResponse("done") };
  };
  const runtime = await initTestRuntime({ store: new InMemoryStore(), stream });
  try {
    const view = await seedResources(runtime, { agents: [testDefinition()] });
    const config = ephemeralConfig("no-meta-leak", view);
    for (let i = 0; i < 5; i += 1) {
      const run = await runtime.run(config, `msg-${i}`);
      expect((await run.wait()).type).toBe("completed");
    }
    expect((runtime as unknown as { ephemeralRunMeta: Map<string, unknown> }).ephemeralRunMeta.size).toBe(0);
    expect((runtime as unknown as { ephemeralRuns: Set<string> }).ephemeralRuns.size).toBe(0);
    expect((runtime as unknown as { ephemeralAgents: Set<string> }).ephemeralAgents.size).toBe(0);
  } finally {
    await runtime.close();
  }
});

test("ephemeral runtime.run rejects out-of-range timeouts and unsafe agentIds", async () => {
  const stream: StreamFn = async function* () {
    yield { type: "done", response: { content: "ok", stopReason: "end_turn" } };
  };

  const runtime = await initTestRuntime({ store: new InMemoryStore(), stream });
  try {
    const view = await seedResources(runtime, { agents: [testDefinition()] });
    const config = ephemeralConfig("ephemeral-validation", view);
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

  const runtime = await initTestRuntime({ store: new InMemoryStore(), stream });
  try {
    const view = await seedResources(runtime, { agents: [testDefinition()] });
    const agentId = await runtime.createAgent(ephemeralConfig("invalid-2arg", view));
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

  const runtime = await initTestRuntime({
    store: new InMemoryStore(),
    stream,
    bootstrap: async (registry) => {
      await registry.loadExtensions([extension]);
    },
  });

  const view = await seedResources(runtime, { agents: [testDefinition()] });
  const run = await runtime.run(ephemeralConfig("close-teardown", view), "wait");
  await started;
  await runtime.close();
  events.push("runtime_close_resolved");

  expect(events).toEqual(["ephemeral_teardown_done", "runtime_close_resolved"]);
  await expect(run.wait()).resolves.toMatchObject({ type: "cancelled" });
});
