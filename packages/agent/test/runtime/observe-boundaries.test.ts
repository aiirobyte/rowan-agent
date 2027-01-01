import { expect, test } from "bun:test";
import type { StreamFn } from "@mori-ai/models";
import type { TestPhase as Phase } from "../fixtures/configuration";
import Type from "typebox";
import {
  AgentRuntime,
  InMemoryStore,
} from "@mori-ai/rowan-agent/runtime";
import type {
  EventCursor,
  RunEvent,
  Tool,
  ToolInvocationContext,
} from "@mori-ai/rowan-agent";
import { createAgentWith, initTestRuntime } from "../fixtures/configuration";
import { stopResponse } from "./route-test-utils";

function observeAgent(
  runtime: AgentRuntime,
  stream: StreamFn,
  input: Readonly<{ phases?: Map<string, Phase>; entryPhaseId?: string | null; tools?: readonly Tool[] }> = {},
  options: { idempotencyKey?: string } = {},
) {
  const phases = input.phases ? [...input.phases.values()] : [];
  return createAgentWith(runtime, {
    identity: "observe-boundaries-v1",
    stream,
    ...(input.phases ? { phases } : {}),
    ...(input.tools ? { tools: input.tools } : {}),
    ...(input.phases ? {
      definition: {
        phases: { entry: input.entryPhaseId ?? null, select: phases.map(({ name }) => name) },
      },
    } : {}),
    options,
  });
}

function cursorAfter(cursor: EventCursor): EventCursor {
  const value = String(cursor);
  const separator = value.lastIndexOf(":");
  return `${value.slice(0, separator)}:${Number(value.slice(separator + 1)) + 1}` as EventCursor;
}

test("AgentRun.observe rejects an Event cursor beyond the Store waterline", async () => {
  const stream: StreamFn = async function* () {
    yield {
      type: "text_delta",
      text: "done",
      partial: { role: "assistant", contentBlocks: [{ type: "text", text: "done" }] },
    };
    yield { type: "done", response: stopResponse("done") };
  };
  const runtime = await initTestRuntime({ store: new InMemoryStore(), concurrency: 1 });
  try {
    const agentId = await observeAgent(runtime, stream, {}, { idempotencyKey: "cursor-agent" });
    const run = await runtime.run(agentId, "hello", { idempotencyKey: "cursor-run" });
    await run.wait();

    const observed: RunEvent[] = [];
    for await (const event of run.observe()) observed.push(event);
    const terminal = observed.find(
      (event): event is Extract<RunEvent, { kind: "run_state_changed" }> =>
        event.kind === "run_state_changed" && ["completed", "failed", "cancelled"].includes(event.to),
    );
    expect(terminal).toBeDefined();

    const iterator = run.observe({ after: cursorAfter(terminal!.cursor) })[Symbol.asyncIterator]();
    await expect(iterator.next()).rejects.toMatchObject({
      code: "invalid_cursor",
      details: { cursorType: "event", reason: "beyond_waterline" },
    });
  } finally {
    await runtime.close();
  }
});

test("AgentRun.observe drains final Phase.Status before the terminal Run event", async () => {
  let releasePhase!: () => void;
  const phaseReady = new Promise<void>((resolve) => { releasePhase = resolve; });
  const phase: Phase = {
    name: "status",
    description: "Status",
    filePath: "<test>",
    baseDir: "<test>",
    content: "Status",
    isolated: false,
    run: async (_context, execution) => {
      await phaseReady;
      await execution.reportStatus({ state: "completed", kind: "finished", message: "Finished." });
      return { route: "stop", phase: "status" };
    },
  };
  const stream: StreamFn = async function* () {
    yield { type: "done", response: stopResponse("unused") };
  };
  const runtime = await initTestRuntime({ store: new InMemoryStore(), concurrency: 1 });
  try {
    const agentId = await observeAgent(runtime, stream, {
      phases: new Map([[phase.name, phase]]),
      entryPhaseId: phase.name,
    });
    const run = await runtime.run(agentId, "hello", { idempotencyKey: "phase-status-terminal-run" });
    const iterator = run.observe()[Symbol.asyncIterator]();
    await nextMatching(iterator, (event) =>
      event.kind === "run_state_changed" && event.to === "running");

    releasePhase();
    await expect(run.wait()).resolves.toMatchObject({ type: "completed" });
    const remaining: RunEvent[] = [];
    for await (const event of { [Symbol.asyncIterator]: () => iterator }) remaining.push(event);

    expect(remaining.map((event) => event.kind)).toEqual([
      "phase_status",
      "phase_entered",
      "message_committed",
      "run_state_changed",
    ]);
    expect(remaining).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "phase_status",
        status: expect.objectContaining({ state: "completed", kind: "finished" }),
      }),
    ]));
  } finally {
    releasePhase();
    await runtime.close();
  }
});

test("AgentRun.observe keeps the next Execution Attempt's deltas across input_required", async () => {
  let releaseFirstAttempt!: () => void;
  const firstAttempt = new Promise<void>((resolve) => { releaseFirstAttempt = resolve; });
  let releaseProbeDelta!: () => void;
  const probeDelta = new Promise<void>((resolve) => { releaseProbeDelta = resolve; });
  let releaseCompletion!: () => void;
  const completion = new Promise<void>((resolve) => { releaseCompletion = resolve; });
  let resolveEarlyDeltaPublished!: () => void;
  const earlyDeltaPublished = new Promise<void>((resolve) => { resolveEarlyDeltaPublished = resolve; });
  let modelCalls = 0;
  const stream: StreamFn = async function* () {
    modelCalls += 1;
    if (modelCalls === 1) {
      await firstAttempt;
      const text = "Which target?";
      yield {
        type: "text_delta",
        text,
        partial: { role: "assistant", contentBlocks: [{ type: "text", text }] },
      };
      yield { type: "done", response: { content: text, stopReason: "stop" } };
      return;
    }

    yield {
      type: "text_delta",
      text: "early",
      partial: { role: "assistant", contentBlocks: [{ type: "text", text: "early" }] },
    };
    resolveEarlyDeltaPublished();
    await probeDelta;
    const routeArguments = JSON.stringify({ decision: [{ phase: "stop" }] });
    const partial = {
      role: "assistant" as const,
      contentBlocks: [
        { type: "text" as const, text: "earlylate" },
        { type: "tool_call" as const, id: "route-next", name: "route", args: routeArguments },
      ],
    };
    yield { type: "text_delta", text: "late", partial };
    yield { type: "tool_call_start", id: "route-next", name: "route", partial };
    yield { type: "tool_call_end", id: "route-next", name: "route", arguments: routeArguments, partial };
    await completion;
    yield { type: "done" };
  };
  const phases = new Map<string, Phase>([
    ["plan", {
      name: "plan",
      description: "Plan",
      filePath: "<test>",
      baseDir: "<test>",
      content: "Plan",
      isolated: false,
    }],
    ["unused", {
      name: "unused",
      description: "Unused",
      filePath: "<test>",
      baseDir: "<test>",
      content: "Unused",
      isolated: false,
    }],
  ]);
  const runtime = await initTestRuntime({ store: new InMemoryStore(), concurrency: 1 });
  try {
    const agentId = await observeAgent(
      runtime,
      stream,
      { phases, entryPhaseId: "plan" },
      { idempotencyKey: "attempt-agent" },
    );
    const run = await runtime.run(agentId, "hello", { idempotencyKey: "attempt-run" });
    const iterator = run.observe()[Symbol.asyncIterator]();

    const firstRunning = await nextMatching(
      iterator,
      (event) => event.kind === "run_state_changed" && event.to === "running",
    );
    expect(firstRunning.kind).toBe("run_state_changed");
    releaseFirstAttempt();
    const boundary = await run.wait();
    expect(boundary.type).toBe("input_required");
    if (boundary.type !== "input_required") return;

    const promptCommitted = await nextMatching(
      iterator,
      (event) => event.kind === "message_committed"
        && event.message.role === "assistant"
        && event.message.content === "Which target?",
    );
    expect(promptCommitted.kind).toBe("message_committed");

    await run.respondInteraction({ interactionId: boundary.interactions[0]!.id, input: "production" });
    await earlyDeltaPublished;
    const beforeInputRequired: RunEvent[] = [];
    let inputRequired: IteratorResult<RunEvent>;
    do {
      inputRequired = await iterator.next();
      if (!inputRequired.done && inputRequired.value.kind !== "run_state_changed") beforeInputRequired.push(inputRequired.value);
    } while (!inputRequired.done && !(inputRequired.value.kind === "run_state_changed" && inputRequired.value.to === "input_required"));
    expect(inputRequired.value).toMatchObject({
      kind: "run_state_changed",
      to: "input_required",
      interactions: [expect.objectContaining({ phase: "plan" })],
    });

    releaseProbeDelta();
    const secondAttemptDeltas: string[] = [];
    let observed: IteratorResult<RunEvent>;
    do {
      observed = await iterator.next();
      if (!observed.done && observed.value.kind === "message_delta") secondAttemptDeltas.push(observed.value.text);
    } while (!observed.done && (observed.value.kind !== "message_delta" || !observed.value.text.includes("late")));
    expect([...beforeInputRequired.filter((event): event is Extract<RunEvent, { kind: "message_delta" }> => event.kind === "message_delta").map(({ text }) => text), ...secondAttemptDeltas].join("")).toContain("earlylate");
    expect(observed.done).toBe(false);
    expect(observed.value).toMatchObject({
      kind: "message_delta",
      text: expect.stringContaining("late"),
    });

    releaseCompletion();
    await run.wait();
    const remaining: RunEvent[] = [];
    for await (const event of { [Symbol.asyncIterator]: () => iterator }) remaining.push(event);
    expect(remaining.at(-1)).toMatchObject({ kind: "run_state_changed", to: "completed" });
  } finally {
    releaseFirstAttempt();
    releaseProbeDelta();
    releaseCompletion();
    await runtime.close();
  }
});

test("Tool progress reporter retained after Tool terminal state is inert", async () => {
  let releaseToolRequest!: () => void;
  const toolRequest = new Promise<void>((resolve) => { releaseToolRequest = resolve; });
  let releaseTool!: () => void;
  const toolCompletion = new Promise<void>((resolve) => { releaseTool = resolve; });
  let releaseFinalModel!: () => void;
  const finalModel = new Promise<void>((resolve) => { releaseFinalModel = resolve; });
  let resolveSecondModelStarted!: () => void;
  const secondModelStarted = new Promise<void>((resolve) => { resolveSecondModelStarted = resolve; });
  let retainedReporter: ToolInvocationContext["reportProgress"] | undefined;
  let modelCalls = 0;
  const stream: StreamFn = async function* () {
    modelCalls += 1;
    if (modelCalls === 1) {
      await toolRequest;
      const partial = {
        role: "assistant" as const,
        contentBlocks: [{ type: "tool_call" as const, id: "lookup-call", name: "lookup", args: "{}" }],
      };
      yield { type: "tool_call_start", id: "lookup-call", name: "lookup", partial };
      yield { type: "tool_call_end", id: "lookup-call", name: "lookup", arguments: "{}", partial };
      yield { type: "done" };
      return;
    }
    resolveSecondModelStarted();
    await finalModel;
    yield {
      type: "text_delta",
      text: "done",
      partial: { role: "assistant", contentBlocks: [{ type: "text", text: "done" }] },
    };
    yield { type: "done", response: stopResponse("done") };
  };
  const tool = {
    name: "lookup",
    description: "Look up a value.",
    version: "1",
    parameters: Type.Object({}),
    present(call: any) {
      if (call.status === "in_progress" && call.progress) {
        return {
          title: `Lookup (${(call.progress?._meta as any)?.stage})`,
          _meta: { stage: (call.progress?._meta as any)?.stage },
        };
      }
      return undefined;
    },
    async execute(_args: unknown, context: ToolInvocationContext) {
      retainedReporter = context.reportProgress;
      context.reportProgress({ progress: 10, _meta: { stage: "active" } });
      await toolCompletion;
      return { ok: true as const, content: { value: 42 } };
    },
  };
  const runtime = await initTestRuntime({ store: new InMemoryStore(), concurrency: 1 });
  try {
    const agentId = await observeAgent(runtime, stream, { tools: [tool] }, { idempotencyKey: "reporter-agent" });
    const run = await runtime.run(agentId, "use lookup", { idempotencyKey: "reporter-run" });
    const iterator = run.observe()[Symbol.asyncIterator]();

    await nextMatching(iterator, (event) => event.kind === "run_state_changed" && event.to === "running");
    releaseToolRequest();
    const activeProgress = await nextMatching(
      iterator,
      (event) => event.kind === "tool_state_changed" && event.durability === "transient" && event.toolCall.title === "Lookup (active)",
    );
    expect(activeProgress).toMatchObject({
      kind: "tool_state_changed",
      durability: "transient",
      transition: { from: "in_progress", to: "in_progress" },
      toolCall: expect.objectContaining({
        title: "Lookup (active)",
        _meta: { stage: "active" },
      }),
    });
    releaseTool();
    await nextMatching(
      iterator,
      (event) => event.kind === "tool_state_changed" && ["completed", "failed", "indeterminate"].includes(event.transition.to),
    );
    await secondModelStarted;

    retainedReporter?.({ progress: 100, _meta: { stage: "late" } });
    releaseFinalModel();
    await run.wait();
    const remaining: RunEvent[] = [];
    for await (const event of { [Symbol.asyncIterator]: () => iterator }) remaining.push(event);

    expect(remaining.some(
      (event) => event.kind === "tool_state_changed"
        && (event.toolCall as any)?._meta?.stage === "late",
    )).toBe(false);
    expect(remaining.at(-1)).toMatchObject({ kind: "run_state_changed", to: "completed" });
  } finally {
    releaseToolRequest();
    releaseTool();
    releaseFinalModel();
    await runtime.close();
  }
});

test("a slow AgentRun observer does not backpressure execution and terminal is last", async () => {
  let releaseDeltas!: () => void;
  const deltas = new Promise<void>((resolve) => { releaseDeltas = resolve; });
  let resolveAllDeltasPublished!: () => void;
  const allDeltasPublished = new Promise<void>((resolve) => { resolveAllDeltasPublished = resolve; });
  let releaseCompletion!: () => void;
  const completion = new Promise<void>((resolve) => { releaseCompletion = resolve; });
  const output = "x".repeat(256);
  const stream: StreamFn = async function* () {
    await deltas;
    for (let index = 0; index < output.length; index += 1) {
      const text = output.slice(0, index + 1);
      yield {
        type: "text_delta",
        text: "x",
        partial: { role: "assistant", contentBlocks: [{ type: "text", text }] },
      };
    }
    resolveAllDeltasPublished();
    await completion;
    yield { type: "done", response: stopResponse(output) };
  };
  const runtime = await initTestRuntime({ store: new InMemoryStore(), concurrency: 1 });
  try {
    const agentId = await observeAgent(runtime, stream, {}, { idempotencyKey: "slow-agent" });
    const run = await runtime.run(agentId, "hello", { idempotencyKey: "slow-run" });
    const iterator = run.observe()[Symbol.asyncIterator]();

    await nextMatching(iterator, (event) => event.kind === "run_state_changed" && event.to === "running");
    const firstTransient = (async () => {
      while (true) {
        const event = await iterator.next();
        if (event.done || event.value.kind === "message_delta" || event.value.kind === "thinking_delta" || event.value.kind === "phase_status") return event;
      }
    })();
    releaseDeltas();
    await expect(firstTransient).resolves.toMatchObject({
      done: false,
      value: { kind: "message_delta" },
    });

    const modelWasNotBackpressured = await Promise.race([
      allDeltasPublished.then(() => true),
      new Promise<false>((resolve) => setTimeout(() => resolve(false), 250)),
    ]);
    expect(modelWasNotBackpressured).toBe(true);
    releaseCompletion();
    await expect(run.wait()).resolves.toMatchObject({ type: "completed" });

    const remaining: RunEvent[] = [];
    for await (const event of { [Symbol.asyncIterator]: () => iterator }) remaining.push(event);
    expect(remaining.at(-1)).toMatchObject({ kind: "run_state_changed", to: "completed" });
    await expect(iterator.next()).resolves.toEqual({ done: true, value: undefined });
  } finally {
    releaseDeltas();
    releaseCompletion();
    await runtime.close();
  }
});

test("AgentRun.observe does not read a Run snapshot per streamed delta", async () => {
  const deltas = 60;
  const output = "x".repeat(deltas);
  const stream: StreamFn = async function* () {
    for (let index = 0; index < deltas; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      yield {
        type: "text_delta" as const,
        text: "x",
        partial: { role: "assistant" as const, contentBlocks: [{ type: "text" as const, text: output.slice(0, index + 1) }] },
      };
    }
    yield { type: "done", response: stopResponse(output) };
  };
  const counted = countingStore();
  const runtime = await initTestRuntime({ store: counted.store, concurrency: 1 });
  try {
    const agentId = await observeAgent(runtime, stream, {}, { idempotencyKey: "streaming-observer-agent" });
    const run = await runtime.run(agentId, "hello", { idempotencyKey: "streaming-observer-run" });

    // A queued delta may coalesce with the previous one, so the observation is
    // checked for the text it published rather than for one event per delta.
    let published = "";
    for await (const event of run.observe()) {
      if (event.kind === "message_delta") published += event.text;
    }

    expect(published).toBe(output);
    // A Run snapshot is the expensive read of the observation loop. Reading it
    // per delta and per poll turn cost one snapshot every few milliseconds of a
    // streaming Run; the durable event log covers delivery instead.
    expect(counted.snapshotRuns()).toBeLessThan(10);
  } finally {
    await runtime.close();
  }
});

function countingStore(): {
  store: InMemoryStore;
  snapshotRuns: () => number;
} {
  const base = new InMemoryStore();
  let snapshotRuns = 0;
  const store = {
    async openOwner(input: { ownerId: string; leaseMs: number }) {
      const owner = await base.openOwner(input);
      return new Proxy(owner, {
        get(target, property, receiver) {
          const value: unknown = Reflect.get(target, property, receiver);
          if (typeof value !== "function") return value;
          return (...args: unknown[]) => {
            if (property === "snapshotRun") snapshotRuns += 1;
            return Reflect.apply(value, target, args);
          };
        },
      });
    },
  } as InMemoryStore;
  return { store, snapshotRuns: () => snapshotRuns };
}

async function nextMatching(
  iterator: AsyncIterator<RunEvent>,
  predicate: (event: RunEvent) => boolean,
): Promise<RunEvent> {
  while (true) {
    const next = await iterator.next();
    if (next.done) throw new Error("Run observation ended before the expected event.");
    if (predicate(next.value)) return next.value;
  }
}
