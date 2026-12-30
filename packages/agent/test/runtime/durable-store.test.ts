import { expect, test } from "bun:test";
import {
  InMemoryStore,
  RuntimeError,
} from "../../src/runtime/index";
import type {
  AgentId,
  AssistantMessage,
  ConfigToken,
  MessageId,
  RunId,
} from "../../src/runtime-events";
import type { ExecutionCheckpoint, RunInteraction } from "../../src/runtime/contracts";

const token = "config-1" as ConfigToken;

test("Memory DurableStore keeps queued input out of canonical history until claim", async () => {
  const store = new InMemoryStore();
  const owner = await store.openOwner({ ownerId: "owner-1", leaseMs: 10_000 });
  const agent = await owner.createAgentWithConfiguration({ idempotencyKey: "agent-1", metadata: { name: "demo" }, configToken: token });
  await owner.updateAgentConfigToken({ agentId: agent.id, token, idempotencyKey: "config-1" });

  const run = await owner.createRun({ agentId: agent.id, input: "hello", idempotencyKey: "run-1" });
  expect(run.state).toBe("queued");
  expect((await owner.listEvents()).map((event) => event.kind)).toEqual(["run_state_changed"]);

  const claimed = await owner.claimRun({ runId: run.id, expectedRevision: run.revision });
  expect(claimed.run.state).toBe("running");
  expect(claimed.history).toHaveLength(1);
  expect(claimed.history[0]?.role).toBe("user");
  expect((await owner.listEvents()).map((event) => event.kind)).toEqual([
    "run_state_changed",
    "message_committed",
    "run_state_changed",
  ]);
});

test("Memory DurableStore keeps manual input for every Control Run and skips empty system input", async () => {
  const store = new InMemoryStore();
  const owner = await store.openOwner({ ownerId: "owner-control", leaseMs: 10_000 });
  const agent = await owner.createAgentWithConfiguration({ idempotencyKey: "agent-control", configToken: token });
  await owner.updateAgentConfigToken({ agentId: agent.id, token, idempotencyKey: "config-control" });

  const manual = await owner.createRun({
    agentId: agent.id,
    input: "manual control input",
    metadata: { rowan: { kind: "custom-control" } },
    idempotencyKey: "run-manual-control",
  });
  const claimed = await owner.claimRun({ runId: manual.id, expectedRevision: manual.revision });
  expect(claimed.history.at(-1)).toMatchObject({
    role: "user",
    content: "manual control input",
  });
  await owner.commitOutcome({
    runId: manual.id,
    execution: claimed.execution,
    expectedRevision: claimed.run.revision,
    outcome: { id: "outcome-control" as never, message: "done" },
  });

  const system = await owner.createRun({
    agentId: agent.id,
    input: "",
    metadata: { rowan: { kind: "custom-control" } },
    idempotencyKey: "run-system-control",
  });
  const systemClaim = await owner.claimRun({ runId: system.id, expectedRevision: system.revision });
  expect((await owner.snapshotRun(system.id)).messageCount).toBe(0);
  expect(systemClaim.history.at(-1)).toMatchObject({
    role: "user",
    content: "manual control input",
  });
});

test("Memory DurableStore replays a claim without duplicating the canonical input or events", async () => {
  const store = new InMemoryStore();
  const owner = await store.openOwner({ ownerId: "owner-1", leaseMs: 10_000 });
  const agent = await owner.createAgentWithConfiguration({ idempotencyKey: "agent" });
  const run = await owner.createRun({ agentId: agent.id, input: "hello", idempotencyKey: "run" });
  const first = await owner.claimRun({
    runId: run.id,
    expectedRevision: run.revision,
    executionId: "execution-1" as never,
    messageId: "message-1" as never,
  });
  const replay = await owner.claimRun({
    runId: run.id,
    expectedRevision: run.revision,
    executionId: "execution-1" as never,
    messageId: "message-1" as never,
  });
  expect(replay.run).toEqual(first.run);
  expect((await owner.listEvents()).filter((event) => event.kind === "message_committed")).toHaveLength(1);
});

test("Memory DurableStore replays idempotent writes and rejects changed payloads", async () => {
  const store = new InMemoryStore();
  const owner = await store.openOwner({ ownerId: "owner-1", leaseMs: 10_000 });
  const first = await owner.createAgentWithConfiguration({ idempotencyKey: "same", metadata: { a: 1 } });
  const replay = await owner.createAgentWithConfiguration({ idempotencyKey: "same", metadata: { a: 1 } });
  expect(replay.id).toBe(first.id);
  await expect(owner.createAgentWithConfiguration({ idempotencyKey: "same", metadata: { a: 2 } })).rejects.toMatchObject({ code: "idempotency_conflict" });
});

test("Memory DurableStore physically deletes an Agent and all owned Run data", async () => {
  const store = new InMemoryStore();
  const owner = await store.openOwner({ ownerId: "owner-delete", leaseMs: 10_000 });
  const agent = await owner.createAgentWithConfiguration({ idempotencyKey: "agent-delete" });
  const run = await owner.createRun({ agentId: agent.id, input: "remove me", idempotencyKey: "run-delete" });

  await owner.deleteAgent({
    agentId: agent.id,
    expectedRunIds: [run.id],
    confirmation: "agent-delete-v1",
  });

  expect(await owner.listAgents()).toEqual([]);
  expect(await owner.listRuns()).toEqual([]);
  expect(await owner.listEvents()).toEqual([]);
  await expect(owner.snapshotRun(run.id)).rejects.toMatchObject({ code: "run_not_found" });
});

test("Memory DurableStore keeps an interrupted assistant output on cancellation", async () => {
  const store = new InMemoryStore();
  const owner = await store.openOwner({ ownerId: "owner-partial", leaseMs: 10_000 });
  const agent = await owner.createAgentWithConfiguration({ idempotencyKey: "agent-partial" });
  const run = await owner.createRun({ agentId: agent.id, input: "continue later", idempotencyKey: "run-partial" });
  const claim = await owner.claimRun({ runId: run.id, expectedRevision: run.revision });
  const output: AssistantMessage = {
    id: "assistant-partial" as MessageId,
    agentId: agent.id,
    runId: run.id,
    role: "assistant",
    content: "Draft retained before stop.",
    interrupted: true,
    sequenceWithinRun: 1,
    createdAt: "2026-08-13T00:00:00.000Z",
  };

  const cancelled = await owner.cancelRun({
    runId: run.id,
    expectedRevision: claim.run.revision,
    reason: "user stopped",
    output,
  });

  expect(cancelled.state).toBe("cancelled");
  expect(await owner.listEvents()).toContainEqual(expect.objectContaining({
    kind: "message_committed",
    message: expect.objectContaining({ id: output.id, interrupted: true, content: output.content }),
  }));
});

test("Memory DurableStore rejects cancelled output whose message id belongs to another Run", async () => {
  const store = new InMemoryStore();
  const owner = await store.openOwner({ ownerId: "owner-cross-run", leaseMs: 10_000 });
  const agent = await owner.createAgentWithConfiguration({ idempotencyKey: "agent-cross-run", configToken: token });
  await owner.updateAgentConfigToken({ agentId: agent.id, token, idempotencyKey: "config-cross-run" });
  const run1 = await owner.createRun({ agentId: agent.id, input: "first", idempotencyKey: "run-cross-run-1" });
  const claim1 = await owner.claimRun({ runId: run1.id, expectedRevision: run1.revision });
  const output1: AssistantMessage = {
    id: "msg-shared-id" as MessageId,
    agentId: agent.id,
    runId: run1.id,
    role: "assistant",
    content: "Run 1 output",
    sequenceWithinRun: 1,
    createdAt: new Date().toISOString(),
  };
  await owner.commitOutcome({
    runId: run1.id,
    execution: claim1.execution,
    expectedRevision: claim1.run.revision,
    outcome: { id: "out-1" as never, message: "done" },
    output: output1,
  });

  const run2 = await owner.createRun({ agentId: agent.id, input: "second", idempotencyKey: "run-cross-run-2" });
  const claim2 = await owner.claimRun({ runId: run2.id, expectedRevision: run2.revision });
  const staleOutput: AssistantMessage = {
    id: "msg-shared-id" as MessageId,
    agentId: agent.id,
    runId: run2.id,
    role: "assistant",
    content: "Run 2 output",
    interrupted: true,
    sequenceWithinRun: 1,
    createdAt: new Date().toISOString(),
  };

  expect(() => owner.cancelRun({
    runId: run2.id,
    expectedRevision: claim2.run.revision,
    output: staleOutput,
  })).toThrow("cancelled output message id belongs to another Run");
});

test("Memory DurableStore commits input boundaries and terminal outcomes atomically", async () => {
  const store = new InMemoryStore();
  const owner = await store.openOwner({ ownerId: "owner-1", leaseMs: 10_000 });
  const agent = await owner.createAgentWithConfiguration({ idempotencyKey: "agent" });
  const run = await owner.createRun({ agentId: agent.id, input: "deploy", idempotencyKey: "run" });
  const claimed = await owner.claimRun({ runId: run.id, expectedRevision: 0 });
  const prompt: AssistantMessage = {
    id: "prompt-1" as MessageId,
    agentId: agent.id,
    runId: run.id,
    role: "assistant",
    content: "Which target?",
    sequenceWithinRun: 1,
    createdAt: "2026-07-23T00:00:00.000Z",
  };
  const interaction: RunInteraction = {
    id: "interaction-1",
    phase: "plan",
    kind: "user_input",
    prompt: "Which target?",
    createdAt: "2026-07-23T00:00:00.000Z",
    status: "pending",
  };
  const checkpoint: ExecutionCheckpoint = {
    codec: "rowan.agent.execution",
    version: 1,
    mode: "phase",
    state: {
      currentPhase: "plan",
      attempt: 1,
      metrics: { iterations: 1, phaseTransitions: [], compactionCount: 0, retryCount: 0, startedAt: "2026-07-23T00:00:00.000Z", startedAtMs: 0 },
    },
  };
  const inputRequired = {
    runId: run.id,
    execution: claimed.execution,
    expectedRevision: claimed.run.revision,
    prompt,
    checkpoint,
    interactions: [interaction],
  };
  await expect(owner.commitInputRequired({ ...inputRequired, phase: "" })).rejects.toBeInstanceOf(TypeError);
  const waitingRun = await owner.commitInputRequired({ ...inputRequired, phase: "plan" });
  expect(waitingRun.state).toBe("input_required");
  const snapshot = await owner.snapshotRun(run.id);
  expect(snapshot.state).toBe("input_required");
  if (snapshot.state === "input_required") expect(snapshot.interactions[0]?.id).toBe("interaction-1");

  const queued = await owner.answerInteraction({
    runId: run.id,
    interactionId: "interaction-1",
    expectedRevision: waitingRun.revision,
    input: "production",
  });
  expect(queued.state).toBe("queued");
  const resumed = await owner.claimRun({ runId: run.id, expectedRevision: queued.revision });
  const completed = await owner.commitOutcome({
    runId: run.id,
    execution: resumed.execution,
    expectedRevision: resumed.run.revision,
    outcome: { id: "outcome-1" as never, message: "done" },
  });
  expect(completed.state).toBe("completed");
  expect((await owner.snapshotRun(run.id)).state).toBe("completed");
});

test("Memory DurableStore drops a Claim receipt when its Execution Attempt ends", async () => {
  const store = new InMemoryStore();
  const owner = await store.openOwner({ ownerId: "owner-claim-receipts", leaseMs: 10_000 });
  const agent = await owner.createAgentWithConfiguration({ idempotencyKey: "agent-claim-receipts", configToken: token });
  await owner.updateAgentConfigToken({ agentId: agent.id, token, idempotencyKey: "config-claim-receipts" });
  const run = await owner.createRun({ agentId: agent.id, input: "deploy", idempotencyKey: "run-claim-receipts" });
  const claimReceiptKeys = () => store.exportState().operationReceipts
    .map(([key]) => key)
    .filter((key) => key.startsWith("claim:"));

  const claimed = await owner.claimRun({ runId: run.id, expectedRevision: run.revision });
  expect(claimReceiptKeys()).toEqual([`claim:${claimed.execution.executionId}`]);

  const interactionClaim: RunInteraction = {
    id: "interaction-claim-receipts",
    phase: "plan",
    kind: "user_input",
    prompt: "Which target?",
    createdAt: "2026-07-23T00:00:00.000Z",
    status: "pending",
  };
  const waitingRun = await owner.commitInputRequired({
    runId: run.id,
    execution: claimed.execution,
    expectedRevision: claimed.run.revision,
    phase: "plan",
    prompt: {
      id: "prompt-claim-receipts" as MessageId,
      agentId: agent.id,
      runId: run.id,
      role: "assistant",
      content: "Which target?",
      sequenceWithinRun: 1,
      createdAt: "2026-07-23T00:00:00.000Z",
    },
    checkpoint: {
      codec: "rowan.agent.execution",
      version: 1,
      mode: "phase",
      state: {
        currentPhase: "plan",
        attempt: 1,
        metrics: { iterations: 1, phaseTransitions: [], compactionCount: 0, retryCount: 0, startedAt: "2026-07-23T00:00:00.000Z", startedAtMs: 0 },
      },
    },
    interactions: [interactionClaim],
  });
  expect(claimReceiptKeys()).toEqual([]);

  const queued = await owner.answerInteraction({
    runId: run.id,
    interactionId: "interaction-claim-receipts",
    expectedRevision: waitingRun.revision,
    input: "production",
  });
  const resumed = await owner.claimRun({ runId: run.id, expectedRevision: queued.revision });
  expect(claimReceiptKeys()).toEqual([`claim:${resumed.execution.executionId}`]);

  await owner.commitOutcome({
    runId: run.id,
    execution: resumed.execution,
    expectedRevision: resumed.run.revision,
    outcome: { id: "outcome-claim-receipts" as never, message: "done" },
  });
  expect(claimReceiptKeys()).toEqual([]);
});

test("Memory DurableStore drops a Claim receipt for an interrupted Execution Attempt", async () => {
  const store = new InMemoryStore();
  const owner = await store.openOwner({ ownerId: "owner-interrupt", leaseMs: 10_000 });
  const agent = await owner.createAgentWithConfiguration({ idempotencyKey: "agent-interrupt" });
  const run = await owner.createRun({ agentId: agent.id, input: "deploy", idempotencyKey: "run-interrupt" });
  const claimed = await owner.claimRun({ runId: run.id, expectedRevision: run.revision });
  expect(store.exportState().operationReceipts.map(([key]) => key))
    .toContain(`claim:${claimed.execution.executionId}`);

  // Sealing fences this Attempt the same way a takeover from an expired owner does.
  await owner.sealAndReleaseOwner();

  const state = store.exportState();
  expect(state.operationReceipts.map(([key]) => key))
    .not.toContain(`claim:${claimed.execution.executionId}`);
  expect(state.runs.find((candidate) => candidate.id === run.id)?.state).toBe("failed");
});

test("Memory DurableStore drops Claim receipts left by a previous owner", async () => {
  const seededStore = new InMemoryStore();
  const seeded = await seededStore.openOwner({ ownerId: "owner-before", leaseMs: 10_000 });
  const agent = await seeded.createAgentWithConfiguration({ idempotencyKey: "agent-before", configToken: token });
  await seeded.updateAgentConfigToken({ agentId: agent.id, token, idempotencyKey: "config-before" });
  const run = await seeded.createRun({ agentId: agent.id, input: "deploy", idempotencyKey: "run-before" });
  const claimed = await seeded.claimRun({ runId: run.id, expectedRevision: run.revision });
  await seeded.commitOutcome({
    runId: run.id,
    execution: claimed.execution,
    expectedRevision: claimed.run.revision,
    outcome: { id: "outcome-before" as never, message: "done" },
  });
  // An earlier Rowan release left the settled Attempt's receipt behind.
  const claimKey = `claim:${claimed.execution.executionId}`;
  const seededState = seededStore.exportState();
  const store = InMemoryStore.fromState({
    ...seededState,
    operationReceipts: [
      ...seededState.operationReceipts,
      [claimKey, { payload: "{}", result: null }],
    ],
  });
  expect(store.exportState().operationReceipts.map(([key]) => key)).toContain(claimKey);

  await store.openOwner({ ownerId: "owner-after", leaseMs: 10_000 });

  expect(store.exportState().operationReceipts.map(([key]) => key)).not.toContain(claimKey);
});

test("Memory DurableStore fences an owner after release", async () => {
  const store = new InMemoryStore();
  const first = await store.openOwner({ ownerId: "owner-1", leaseMs: 10_000 });
  await first.sealAndReleaseOwner();
  const second = await store.openOwner({ ownerId: "owner-2", leaseMs: 10_000 });
  expect(second.lease.epoch).toBe(2);
  await expect(first.listAgents()).rejects.toBeInstanceOf(RuntimeError);
});

test("Memory DurableStore renews an expired lease until another owner claims it", async () => {
  const store = new InMemoryStore();
  const owner = await store.openOwner({ ownerId: "owner-1", leaseMs: 20 });
  await new Promise((resolve) => setTimeout(resolve, 40));

  const renewed = await owner.renewOwner(10_000);

  expect(renewed).toMatchObject({
    ownerId: "owner-1",
    epoch: owner.lease.epoch,
    token: owner.lease.token,
  });
  await expect(owner.listAgents()).resolves.toEqual([]);
});

test("Memory DurableStore resumes a Consumer from its durable checkpoint", async () => {
  const store = new InMemoryStore();
  const owner = await store.openOwner({ ownerId: "owner-consumer", leaseMs: 10_000 });
  const first = await owner.openConsumer("consumer-1");
  expect(first.cursor).toBeUndefined();
  const agent = await owner.createAgentWithConfiguration({ idempotencyKey: "agent-consumer" });
  await owner.createRun({ agentId: agent.id, input: "hello", idempotencyKey: "run-consumer" });
  const events = await owner.listEvents();
  await owner.advanceConsumerCheckpoint({ consumerId: "consumer-1", cursor: events[0]!.cursor });
  expect((await owner.openConsumer("consumer-1")).cursor).toBe(events[0]!.cursor);
  await expect(owner.advanceConsumerCheckpoint({ consumerId: "consumer-1", cursor: `${storeIncarnation(events[0]!.cursor)}:999` as never })).rejects.toMatchObject({
    code: "invalid_cursor",
    details: { reason: "beyond_waterline" },
  });
  expect(agent.id).toMatch(/^agt_/);
});

function storeIncarnation(cursor: string): string {
  return cursor.split(":")[0]!;
}

test("InMemoryStore.fromState cancels open v0.12 Input Request runs with retirement reason", async () => {
  const store = InMemoryStore.fromState({
    incarnation: "v012-test",
    agents: [{
      id: "agt_1" as AgentId,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }],
    runs: [{
      id: "run_1" as RunId,
      agentId: "agt_1" as AgentId,
      agentSequence: 0,
      readySequence: 0,
      revision: 1,
      state: "input_required",
      input: "hello",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      openInputRequest: {
        id: "req_1",
        phase: "work",
        prompt: { id: "msg_1", content: "need input" },
      },
    } as any],
    messages: [],
    toolCalls: [],
    events: [],
    idempotency: [],
    operationReceipts: [],
    consumerCheckpoints: [],
    nextAgentSequence: [["agt_1" as AgentId, 1]],
    eventSequence: 0,
  });

  const owner = await store.openOwner({ ownerId: "owner-upgraded", leaseMs: 10_000 });
  const snapshot = await owner.snapshotRun("run_1" as RunId);
  expect(snapshot.state).toBe("cancelled");
  if (snapshot.state === "cancelled") {
    expect(snapshot.reason).toBe("Input Request retired in v0.13");
  }
});

test("Memory DurableStore validates entryPhases arguments", async () => {
  const store = new InMemoryStore();
  const owner = await store.openOwner({ ownerId: "owner-entry-phases", leaseMs: 10_000 });
  const agent = await owner.createAgentWithConfiguration({ idempotencyKey: "agent-entry-phases" });

  // Mutually exclusive with phasePayload
  await expect(owner.createRun({
    agentId: agent.id,
    input: "hello",
    phasePayload: { a: 1 },
    entryPhases: [{ phase: "review" }],
    idempotencyKey: "run-both",
  })).rejects.toThrow(TypeError);

  // Empty array
  await expect(owner.createRun({
    agentId: agent.id,
    input: "hello",
    entryPhases: [],
    idempotencyKey: "run-empty",
  })).rejects.toThrow(TypeError);

  // Blank phase name
  await expect(owner.createRun({
    agentId: agent.id,
    input: "hello",
    entryPhases: [{ phase: "" }],
    idempotencyKey: "run-blank-empty",
  })).rejects.toThrow(TypeError);

  await expect(owner.createRun({
    agentId: agent.id,
    input: "hello",
    entryPhases: [{ phase: "   " }],
    idempotencyKey: "run-blank-whitespace",
  })).rejects.toThrow(TypeError);

  // Invalid payload (function)
  await expect(owner.createRun({
    agentId: agent.id,
    input: "hello",
    entryPhases: [{ phase: "review", payload: (() => {}) as any }],
    idempotencyKey: "run-bad-payload",
  })).rejects.toThrow(TypeError);
});

test("Memory DurableStore persists entryPhases and exposes them on snapshot", async () => {
  const store = new InMemoryStore();
  const owner = await store.openOwner({ ownerId: "owner-entry-phases-snap", leaseMs: 10_000 });
  const agent = await owner.createAgentWithConfiguration({ idempotencyKey: "agent-entry-phases-snap" });

  const entryPhases = [
    { phase: "review", payload: { fast: true } },
    { phase: "plan" },
  ];
  const run = await owner.createRun({
    agentId: agent.id,
    input: "hello",
    entryPhases,
    idempotencyKey: "run-entry-phases-ok",
  });

  expect(run.entryPhases).toEqual(entryPhases);

  const snapshot = await owner.snapshotRun(run.id);
  expect(snapshot.entryPhases).toEqual(entryPhases);
});

