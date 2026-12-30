import { expect, test } from "bun:test";
import type { LlmRequest, ProviderCallContext, ProviderStreamFn, StreamFn } from "@rowan-agent/models";
import {
  AgentRuntime,
  InMemoryStore,
  SqliteStore,
  type AgentConfiguration,
  type DurableStore,
  type RunOnceResult,
} from "@rowan-agent/agent/runtime";
import type { AgentId } from "../../src/runtime-events";
import { loadExtensionFromFactory } from "../../src/extensions/loader";
import { configuration, seedResources, testDefinition } from "../fixtures/configuration";
import { stopResponse } from "./route-test-utils";

const scope = [{ kind: "tenant", id: "run-once" }] as const;

async function persistedCounts(store: DurableStore): Promise<Readonly<{ agents: number; runs: number; events: number }>> {
  const owned = await store.openOwner({ ownerId: "run-once-verify", leaseMs: 5_000 });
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

function runOnceConfig(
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

test("runOnce runs an ephemeral agent end-to-end and leaves durable stores untouched", async () => {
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
          text: "ephemeral hello",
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
      const agentId = `agent_run_once_${name}` as AgentId;
      const config: AgentConfiguration = {
        ...runOnceConfig(`run-once-${name}`, view, stream),
        generation: { temperature: 0.25, maxTokens: 128, providerOptions: { trace: "run-once" } },
      };

      const result: RunOnceResult = await runtime.runOnce(config, "say hello", {
        agentId,
        metadata: { tenant: "acme" },
        scope: [...scope],
        cwd: "/tmp/run-once-worktree",
      });

      expect(result.agentId).toBe(agentId);
      expect(result.runId).toMatch(/^run_/);
      expect(result.outcome.message).toBe("ephemeral hello");
      expect(result.output).toMatchObject({
        role: "assistant",
        agentId,
        runId: result.runId,
        content: "ephemeral hello",
      });
      expect(result.messages[0]).toMatchObject({ role: "user", content: "say hello" });
      expect(result.messages.some((message) => message.role === "assistant" && message.content === "ephemeral hello")).toBe(true);
      expect(result.usage).toEqual({ inputTokens: 3, outputTokens: 4, totalTokens: 7 });

      expect(observedContext?.run).toMatchObject({
        id: result.runId,
        agentId,
        cwd: "/tmp/run-once-worktree",
        scope: [...scope],
      });
      expect(observedRequest).toMatchObject({
        temperature: 0.25,
        maxTokens: 128,
        providerOptions: { trace: "run-once" },
      });

      expect((await runtime.listAgents()).items).toEqual([]);
      expect((await runtime.listRuns()).items).toEqual([]);
      await expect(runtime.history(agentId)).rejects.toMatchObject({ code: "agent_not_found" });
    } finally {
      await runtime.close();
    }

    expect(await persistedCounts(store)).toEqual({ agents: 0, runs: 0, events: 0 });
  }
});

test("runOnce dispatches registered custom providers and forwards the caller agentId", async () => {
  let observedAgentId: string | undefined;
  let observedCwd: string | undefined;
  const providerStream: ProviderStreamFn = async function* (_model, _request, ctx) {
    observedAgentId = ctx.run.agentId;
    observedCwd = ctx.run.cwd;
    yield {
      type: "text_delta",
      text: "from leaf acp provider",
      partial: { role: "assistant", contentBlocks: [{ type: "text", text: "from leaf acp provider" }] },
    };
    yield { type: "done", response: stopResponse("from leaf acp provider") };
  };

  const extension = loadExtensionFromFactory((api) => {
    api.models.registerProvider({
      id: "leaf-acp-provider",
      displayName: "Leaf ACP Provider",
      baseUrl: "http://127.0.0.1:0",
      protocol: "leaf-acp",
      stream: providerStream,
      models: [
        {
          id: "leaf-acp-model",
          protocol: "leaf-acp",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 16_384,
          maxTokens: 4_096,
        },
      ],
    });
  }, process.cwd(), "<test:run-once-provider>");

  const runtime = await AgentRuntime.init({
    store: new InMemoryStore(),
    bootstrap: async (registry) => {
      await registry.loadExtensions([extension]);
    },
  });

  try {
    const definition = testDefinition();
    const view = await seedResources(runtime, { agents: [definition] });
    const agentId = "agent_leaf_acp_ephemeral" as AgentId;
    const result = await runtime.runOnce(
      runOnceConfig("run-once-custom-provider", view, undefined, {
        provider: "leaf-acp-provider",
        id: "leaf-acp-model",
      }),
      "use the registered provider",
      { agentId, cwd: "/tmp/leaf-acp-workspace" },
    );

    expect(result.agentId).toBe(agentId);
    expect(result.output?.content).toBe("from leaf acp provider");
    expect(observedAgentId).toBe(agentId);
    expect(observedCwd).toBe("/tmp/leaf-acp-workspace");
  } finally {
    await runtime.close();
  }
});

test("runOnce honors timeoutMs, caller abort signals, and runtime.close cancellation", async () => {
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
    const definition = testDefinition();
    const view = await seedResources(runtime, { agents: [definition] });
    const config = runOnceConfig("run-once-cancellation", view, stream);

    const timeoutResult = runtime.runOnce(config, "hang until timeout", { timeoutMs: 25 });
    await expect(timeoutResult).rejects.toMatchObject({ name: "TimeoutError" });
    await expect(runtime.runOnce(config, "invalid timeout", { timeoutMs: 0 })).rejects.toThrow(
      "timeoutMs must be a positive finite number",
    );

    const caller = new AbortController();
    const abortResult = runtime.runOnce(config, "hang until aborted", { signal: caller.signal });
    setTimeout(() => caller.abort(new DOMException("caller stopped the run", "AbortError")), 15);
    await expect(abortResult).rejects.toMatchObject({ name: "AbortError", message: "caller stopped the run" });
    expect(providerSignal?.aborted).toBe(true);

    const preAborted = new AbortController();
    preAborted.abort(new DOMException("already stopped", "AbortError"));
    await expect(runtime.runOnce(config, "never start", { signal: preAborted.signal })).rejects.toMatchObject({
      name: "AbortError",
      message: "already stopped",
    });

    const startedAgain = new Promise<void>((resolve) => {
      streamStarted = resolve;
    });
    const closeResult = runtime.runOnce(config, "hang until runtime closes");
    await startedAgain;
    await runtime.close();
    await expect(closeResult).rejects.toMatchObject({ code: "runtime_closed" });
    await expect(runtime.runOnce(config, "after close")).rejects.toMatchObject({ code: "runtime_closed" });
  } finally {
    await runtime.close();
  }
});

test("runOnce executes tools through extension before_tool_call hooks", async () => {
  let toolExecutions = 0;
  const hookCalls: Array<Readonly<{ name: string; args: unknown }>> = [];

  const extension = loadExtensionFromFactory((api) => {
    api.tools.register({
      name: "double_text",
      description: "Prefix text and return it",
      parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
      execute: async (args: unknown) => {
        toolExecutions += 1;
        const value = (args as { text?: string }).text ?? "";
        return { content: [{ type: "text", text: `doubled:${value}${value}` }] };
      },
    });
    api.hooks.on("before_tool_call", (event) => {
      hookCalls.push({ name: event.tool.name, args: event.args });
      return { allow: true };
    });
  }, process.cwd(), "<test:run-once-tools>");

  let modelCalls = 0;
  const stream: StreamFn = async function* () {
    modelCalls += 1;
    if (modelCalls === 1) {
      const id = "call_double_text";
      const args = JSON.stringify({ text: "hi" });
      const partial = {
        role: "assistant" as const,
        contentBlocks: [{ type: "tool_call" as const, id, name: "double_text", args }],
      };
      yield { type: "tool_call_start", id, name: "double_text", partial };
      yield { type: "tool_call_delta", id, arguments: args, partial };
      yield { type: "tool_call_end", id, name: "double_text", arguments: args, partial };
      yield {
        type: "done",
        response: {
          content: "",
          toolCalls: [{ id, name: "double_text", arguments: args }],
          usage: { inputTokens: 2, outputTokens: 1 },
        },
      };
      return;
    }
    yield {
      type: "text_delta",
      text: "tool finished",
      partial: { role: "assistant", contentBlocks: [{ type: "text", text: "tool finished" }] },
    };
    yield {
      type: "done",
      response: {
        ...stopResponse("tool finished"),
        usage: { inputTokens: 4, outputTokens: 5 },
      },
    };
  };

  const runtime = await AgentRuntime.init({
    store: new InMemoryStore(),
    bootstrap: async (registry) => {
      await registry.loadExtensions([extension]);
    },
  });

  try {
    const definition = testDefinition();
    const view = await seedResources(runtime, { agents: [definition] });
    const result = await runtime.runOnce(runOnceConfig("run-once-tools", view, stream), "double hi");

    expect(modelCalls).toBe(2);
    expect(toolExecutions).toBe(1);
    expect(hookCalls).toEqual([{ name: "double_text", args: { text: "hi" } }]);
    expect(result.outcome.message).toBe("tool finished");
    expect(result.output?.content).toBe("tool finished");
    expect(result.usage).toEqual({ inputTokens: 6, outputTokens: 6, totalTokens: 12 });
    const toolMessage = result.messages.find((message) => message.role === "tool");
    expect(toolMessage).toBeDefined();
    if (toolMessage?.role === "tool") {
      expect(toolMessage.content[0]?.result).toMatchObject({
        ok: true,
        content: [{ type: "text", text: "doubled:hihi" }],
      });
    }
    expect((await runtime.listAgents()).items).toEqual([]);
    expect((await runtime.listRuns()).items).toEqual([]);
  } finally {
    await runtime.close();
  }
});

test("runOnce rejects when an execution would suspend for input_required", async () => {
  const stream: StreamFn = async function* () {
    yield {
      type: "text_delta",
      text: "I need more information.",
      partial: { role: "assistant", contentBlocks: [{ type: "text", text: "I need more information." }] },
    };
    yield { type: "done", response: { content: "I need more information.", stopReason: "end_turn" } };
  };

  const runtime = await AgentRuntime.init({ store: new InMemoryStore() });
  try {
    const definition = testDefinition();
    const view = await seedResources(runtime, { agents: [definition] });
    await expect(runtime.runOnce(runOnceConfig("run-once-input-required", view, stream), "ask me")).rejects.toThrow(
      /input_required/,
    );
    expect((await runtime.listRuns()).items).toEqual([]);
  } finally {
    await runtime.close();
  }
});

test("runOnce rejects when a Tool requests an interaction and suspends", async () => {
  let toolExecutions = 0;
  const extension = loadExtensionFromFactory((api) => {
    api.tools.register({
      name: "needs_approval",
      description: "Request approval and suspend",
      parameters: { type: "object", properties: {} },
      execute: async (_args, context) => {
        toolExecutions += 1;
        context.interaction.request({ kind: "permission", prompt: "Allow this tool?" });
        context.interaction.suspend();
        return { content: [{ type: "text", text: "unreachable" }] };
      },
    });
  }, process.cwd(), "<test:run-once-tool-interaction>");

  const id = "call_needs_approval";
  const args = "{}";
  const partial = {
    role: "assistant" as const,
    contentBlocks: [{ type: "tool_call" as const, id, name: "needs_approval", args }],
  };
  const stream: StreamFn = async function* () {
    yield { type: "tool_call_start", id, name: "needs_approval", partial };
    yield { type: "tool_call_delta", id, arguments: args, partial };
    yield { type: "tool_call_end", id, name: "needs_approval", arguments: args, partial };
    yield {
      type: "done",
      response: {
        content: "",
        toolCalls: [{ id, name: "needs_approval", arguments: args }],
      },
    };
  };

  const runtime = await AgentRuntime.init({
    store: new InMemoryStore(),
    bootstrap: async (registry) => {
      await registry.loadExtensions([extension]);
    },
  });

  try {
    const definition = testDefinition();
    const view = await seedResources(runtime, { agents: [definition] });
    await expect(runtime.runOnce(runOnceConfig("run-once-tool-interaction", view, stream), "needs approval")).rejects.toThrow(
      /input_required/,
    );
    expect(toolExecutions).toBe(1);
    expect((await runtime.listRuns()).items).toEqual([]);
  } finally {
    await runtime.close();
  }
});

test("runOnce rejects when before_tool_call requests an interaction", async () => {
  let toolExecutions = 0;
  const extension = loadExtensionFromFactory((api) => {
    api.tools.register({
      name: "guarded_tool",
      description: "Guarded tool",
      parameters: { type: "object", properties: {} },
      execute: async () => {
        toolExecutions += 1;
        return { content: [{ type: "text", text: "executed" }] };
      },
    });
    api.hooks.on("before_tool_call", () => ({
      interaction: { kind: "permission", prompt: "Allow guarded tool?" },
    }));
  }, process.cwd(), "<test:run-once-hook-interaction>");

  const id = "call_guarded_tool";
  const args = "{}";
  const partial = {
    role: "assistant" as const,
    contentBlocks: [{ type: "tool_call" as const, id, name: "guarded_tool", args }],
  };
  const stream: StreamFn = async function* () {
    yield { type: "tool_call_start", id, name: "guarded_tool", partial };
    yield { type: "tool_call_end", id, name: "guarded_tool", arguments: args, partial };
    yield {
      type: "done",
      response: {
        content: "",
        toolCalls: [{ id, name: "guarded_tool", arguments: args }],
      },
    };
  };

  const runtime = await AgentRuntime.init({
    store: new InMemoryStore(),
    bootstrap: async (registry) => {
      await registry.loadExtensions([extension]);
    },
  });

  try {
    const definition = testDefinition();
    const view = await seedResources(runtime, { agents: [definition] });
    await expect(runtime.runOnce(runOnceConfig("run-once-hook-interaction", view, stream), "guard")).rejects.toThrow(
      /input_required/,
    );
    expect(toolExecutions).toBe(0);
    expect((await runtime.listRuns()).items).toEqual([]);
  } finally {
    await runtime.close();
  }
});

test("runOnce rejects out-of-range timeouts and unsafe agentIds", async () => {
  const stream: StreamFn = async function* () {
    yield {
      type: "text_delta",
      text: "ok",
      partial: { role: "assistant", contentBlocks: [{ type: "text", text: "ok" }] },
    };
    yield { type: "done", response: { content: "ok", stopReason: "end_turn" } };
  };

  const runtime = await AgentRuntime.init({ store: new InMemoryStore() });
  try {
    const definition = testDefinition();
    const view = await seedResources(runtime, { agents: [definition] });
    const config = runOnceConfig("run-once-validation", view, stream);
    await expect(runtime.runOnce(config, "too long", { timeoutMs: 2_147_483_648 })).rejects.toBeInstanceOf(RangeError);
    for (const agentId of ["", "../escape", "a/b"]) {
      await expect(runtime.runOnce(config, "unsafe id", { agentId: agentId as AgentId })).rejects.toThrow(/agentId/);
    }
    expect((await runtime.listAgents()).items).toEqual([]);
    expect((await runtime.listRuns()).items).toEqual([]);
  } finally {
    await runtime.close();
  }
});

test("runOnce output has the projected assistant message's sequenceWithinRun", async () => {
  const extension = loadExtensionFromFactory((api) => {
    api.tools.register({
      name: "echo_text",
      description: "Return text",
      parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
      execute: async (args: unknown) => {
        const value = (args as { text?: string }).text ?? "";
        return { content: [{ type: "text", text: value }] };
      },
    });
  }, process.cwd(), "<test:run-once-sequence>");

  let modelCalls = 0;
  const stream: StreamFn = async function* () {
    modelCalls += 1;
    if (modelCalls === 1) {
      const id = "call_echo_text";
      const args = JSON.stringify({ text: "hi" });
      const partial = {
        role: "assistant" as const,
        contentBlocks: [{ type: "tool_call" as const, id, name: "echo_text", args }],
      };
      yield { type: "tool_call_start", id, name: "echo_text", partial };
      yield { type: "tool_call_delta", id, arguments: args, partial };
      yield { type: "tool_call_end", id, name: "echo_text", arguments: args, partial };
      yield {
        type: "done",
        response: {
          content: "",
          toolCalls: [{ id, name: "echo_text", arguments: args }],
        },
      };
      return;
    }
    yield {
      type: "text_delta",
      text: "final answer",
      partial: { role: "assistant", contentBlocks: [{ type: "text", text: "final answer" }] },
    };
    yield { type: "done", response: { ...stopResponse("final answer") } };
  };

  const runtime = await AgentRuntime.init({
    store: new InMemoryStore(),
    bootstrap: async (registry) => {
      await registry.loadExtensions([extension]);
    },
  });

  try {
    const definition = testDefinition();
    const view = await seedResources(runtime, { agents: [definition] });
    const result = await runtime.runOnce(runOnceConfig("run-once-sequence", view, stream), "echo hi");
    expect(modelCalls).toBe(2);
    expect(result.output).toBeDefined();
    const output = result.output!;
    expect(output.sequenceWithinRun).toBe(result.messages.findIndex((message) => message.id === output.id));
  } finally {
    await runtime.close();
  }
});
