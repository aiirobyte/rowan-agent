import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryStore, SqliteStore } from "../../src/runtime/index";
import type { AgentConfiguration, ExecutionCheckpoint } from "../../src/runtime/index";
import type { EventCursor, MessageId, OutcomeId } from "../../src/runtime-events";

function cursorSeq(cursor: EventCursor): number {
  return Number(String(cursor).split(":")[1]);
}

type StoreFactory = () => Promise<{
  store: InMemoryStore | SqliteStore;
  cleanup: () => Promise<void>;
}>;

const CANONICAL_TABLES = [
  "agents",
  "blob_refs",
  "blobs",
  "config_operations",
  "config_snapshots",
  "consumer_checkpoints",
  "context_compactions",
  "history_seeds",
  "idempotency",
  "input_requests",
  "messages",
  "operation_receipts",
  "run_events",
  "runs",
  "runtime_meta",
  "runtime_owner",
  "tool_calls",
] as const;

function makeConfig(identity: string, prompt = "You are concise."): AgentConfiguration {
  return {
    identity,
    model: { provider: "openai", id: "gpt-4.1-mini" },
    name: "contract-assistant",
    description: "Store contract test agent.",
    prompt,
    tools: [],
    skills: [],
  };
}

function makeCheckpoint(): ExecutionCheckpoint {
  const startedAtMs = Date.parse("2026-01-01T00:00:00.000Z");
  return {
    codec: "rowan.agent.execution",
    version: 1,
    mode: "phase",
    state: {
      currentPhase: "default",
      attempt: 1,
      metrics: {
        iterations: 1,
        phaseTransitions: [],
        compactionCount: 0,
        retryCount: 0,
        startedAt: "2026-01-01T00:00:00.000Z",
        startedAtMs,
      },
    },
  };
}

const stores: readonly { name: string; create: StoreFactory }[] = [
  {
    name: "InMemoryStore",
    create: async () => ({
      store: new InMemoryStore(),
      cleanup: async () => {},
    }),
  },
  {
    name: "SqliteStore",
    create: async () => {
      const dir = await mkdtemp(join(tmpdir(), "rowan-store-contract-"));
      const dbPath = join(dir, "runtime.sqlite");
      const store = new SqliteStore(dbPath);
      return {
        store,
        cleanup: async () => {
          store.close();
          await rm(dir, { recursive: true, force: true });
        },
      };
    },
  },
];

for (const { name, create } of stores) {
  describe(`DurableStore contract (${name})`, () => {
    test("owner lease acquisition, renewal, fencing, and release", async () => {
      const { store, cleanup } = await create();
      try {
        const ownerA = await store.openOwner({ ownerId: "owner-a", leaseMs: 10_000 });
        expect(ownerA.lease.ownerId).toBe("owner-a");
        expect(ownerA.lease.epoch).toBe(1);

        const renewed = await ownerA.renewOwner(20_000);
        expect(renewed.ownerId).toBe("owner-a");
        expect(renewed.epoch).toBe(1);
        expect(renewed.token).toBe(ownerA.lease.token);
        expect(Date.parse(renewed.expiresAt)).toBeGreaterThanOrEqual(Date.parse(ownerA.lease.expiresAt));

        // Active lease rejects a competing owner.
        await expect(
          store.openOwner({ ownerId: "owner-b", leaseMs: 10_000 }),
        ).rejects.toMatchObject({ code: "runtime_already_owned" });

        // Release owner A, then open owner B at epoch 2 and verify owner A is fenced.
        await ownerA.sealAndReleaseOwner();
        const ownerB = await store.openOwner({ ownerId: "owner-b", leaseMs: 10_000 });
        expect(ownerB.lease.ownerId).toBe("owner-b");
        expect(ownerB.lease.epoch).toBe(2);

        await expect(ownerA.renewOwner(10_000)).rejects.toMatchObject({ code: "runtime_ownership_lost" });
        await expect(
          ownerA.createAgentWithConfiguration({
            idempotencyKey: "stale-owner",
            configuration: makeConfig("stale:v1"),
            configOperationId: "stale-op",
          }),
        ).rejects.toMatchObject({ code: "runtime_ownership_lost" });

        await ownerB.sealAndReleaseOwner();
        await expect(
          ownerB.createAgentWithConfiguration({
            idempotencyKey: "released-owner",
            configuration: makeConfig("released:v1"),
            configOperationId: "released-op",
          }),
        ).rejects.toMatchObject({ code: "runtime_ownership_lost" });
      } finally {
        await cleanup();
      }
    });

    test("atomic createAgentWithConfiguration, replay, conflict, and deleteAgent cleanup", async () => {
      const { store, cleanup } = await create();
      try {
        const owner = await store.openOwner({ ownerId: "config-owner", leaseMs: 10_000 });
        const provider = store.defaultConfigProvider!();
        const signal = new AbortController().signal;

        const created = await owner.createAgentWithConfiguration({
          idempotencyKey: "agent-key-1",
          metadata: { role: "assistant" },
          configuration: makeConfig("contract:v1"),
          configOperationId: "cfg-op-1",
        });
        expect(created.currentConfigToken).toBeDefined();
        expect(created.currentConfigIdentity).toBe("contract:v1");

        const replay = await owner.createAgentWithConfiguration({
          idempotencyKey: "agent-key-1",
          metadata: { role: "assistant" },
          configuration: makeConfig("contract:v1"),
          configOperationId: "cfg-op-1",
        });
        expect(replay.id).toBe(created.id);
        expect(replay.currentConfigToken).toBe(created.currentConfigToken);

        await expect(
          owner.createAgentWithConfiguration({
            idempotencyKey: "agent-key-1",
            metadata: { role: "other" },
            configuration: makeConfig("contract:v1"),
            configOperationId: "cfg-op-1",
          }),
        ).rejects.toMatchObject({ code: "idempotency_conflict" });

        const token = created.currentConfigToken!;
        await expect(provider.resolve({ agentId: created.id, token, signal })).resolves.toMatchObject({
          kind: "available",
          config: { identity: "contract:v1" },
        });
        expect((await owner.listAgents()).map((a) => a.id)).toEqual([created.id]);

        await owner.deleteAgent({
          agentId: created.id,
          expectedRunIds: [],
          confirmation: "agent-delete-v1",
        });
        expect(await owner.listAgents()).toEqual([]);
        await expect(provider.resolve({ agentId: created.id, token, signal })).resolves.toMatchObject({
          kind: "unavailable",
        });

        await owner.sealAndReleaseOwner();
      } finally {
        await cleanup();
      }
    });

    test("full run lifecycle, message ordering, history, and listing filters", async () => {
      const { store, cleanup } = await create();
      try {
        const owner = await store.openOwner({ ownerId: "lifecycle-owner", leaseMs: 10_000 });
        const agent = await owner.createAgentWithConfiguration({
          idempotencyKey: "agent-lifecycle",
          configuration: makeConfig("lifecycle:v1"),
          configOperationId: "lifecycle-cfg-op",
        });
        const token = agent.currentConfigToken!;

        // Run 1: queued -> running -> input_required -> queued -> running -> completed
        const run1 = await owner.createRun({
          agentId: agent.id,
          input: "first question",
          idempotencyKey: "run-1",
          pinnedConfigToken: token,
        });
        expect(run1.state).toBe("queued");

        const claim1 = await owner.claimRun({ runId: run1.id, expectedRevision: run1.revision, configToken: token });
        expect(claim1.run.state).toBe("running");

        const waiting = await owner.commitInputRequired({
          runId: run1.id,
          execution: claim1.execution,
          expectedRevision: claim1.run.revision,
          phase: "default",
          checkpoint: makeCheckpoint(),
          prompt: {
            id: "msg-prompt-1" as MessageId,
            agentId: agent.id,
            runId: run1.id,
            role: "assistant",
            content: "Please clarify.",
            sequenceWithinRun: 1,
            createdAt: "2026-01-01T00:00:01.000Z",
          },
          interactions: [{ id: "ix-1", kind: "question", prompt: "Which format?" } as never],
        });
        expect(waiting.state).toBe("input_required");

        const requeued = await owner.answerInteraction({
          runId: run1.id,
          interactionId: "ix-1",
          expectedRevision: waiting.revision,
          input: "bullet points",
          pinnedConfigToken: token,
        });
        expect(requeued.state).toBe("queued");

        const claim1b = await owner.claimRun({ runId: run1.id, expectedRevision: requeued.revision, configToken: token });
        const withOutput = await owner.commitPhaseOutput({
          runId: run1.id,
          execution: claim1b.execution,
          expectedRevision: claim1b.run.revision,
          message: {
            id: "msg-output-1" as MessageId,
            agentId: agent.id,
            runId: run1.id,
            role: "assistant",
            content: "Here are the bullets.",
            sequenceWithinRun: 2,
            createdAt: "2026-01-01T00:00:02.000Z",
          },
        });
        const completed = await owner.commitOutcome({
          runId: run1.id,
          execution: claim1b.execution,
          expectedRevision: withOutput.revision,
          outcome: { id: "out-1" as OutcomeId, message: "Here are the bullets." },
        });
        expect(completed.state).toBe("completed");

        const run1Messages = await owner.runMessages(run1.id);
        expect(run1Messages.map((m) => [m.role, m.sequenceWithinRun])).toEqual([
          ["user", 0],
          ["assistant", 1],
          ["interaction", 2],
          ["assistant", 3],
        ]);

        // Run 2: queued -> running -> failed
        const run2 = await owner.createRun({
          agentId: agent.id,
          input: "second question",
          idempotencyKey: "run-2",
          pinnedConfigToken: token,
        });
        const claim2 = await owner.claimRun({ runId: run2.id, expectedRevision: run2.revision, configToken: token });
        const failed = await owner.commitOutcome({
          runId: run2.id,
          execution: claim2.execution,
          expectedRevision: claim2.run.revision,
          failure: { code: "execution_failed", message: "boom" },
        });
        expect(failed.state).toBe("failed");

        // Run 3: queued -> cancelled
        const run3 = await owner.createRun({
          agentId: agent.id,
          input: "third question",
          idempotencyKey: "run-3",
          pinnedConfigToken: token,
        });
        const cancelled = await owner.cancelRun({ runId: run3.id, expectedRevision: run3.revision, reason: "user_cancelled" });
        expect(cancelled.state).toBe("cancelled");

        const history = await owner.history(agent.id);
        expect(history.length).toBeGreaterThanOrEqual(4);
        expect(history[0]).toMatchObject({ role: "user", content: "first question" });

        const allRuns = await owner.listRuns({ agentId: agent.id });
        expect(allRuns.map((r) => [r.id, r.state])).toEqual([
          [run1.id, "completed"],
          [run2.id, "failed"],
          [run3.id, "cancelled"],
        ]);
        expect((await owner.listRuns({ agentId: agent.id, states: ["failed"] })).map((r) => r.id)).toEqual([run2.id]);
        expect((await owner.listRuns({ agentId: agent.id, states: ["cancelled"] })).map((r) => r.id)).toEqual([run3.id]);

        await owner.sealAndReleaseOwner();
      } finally {
        await cleanup();
      }
    });

    test("reviseMessage creates replacement run and compact advances retention floor", async () => {
      const { store, cleanup } = await create();
      try {
        const owner = await store.openOwner({ ownerId: "revise-compact-owner", leaseMs: 10_000 });
        const agent = await owner.createAgentWithConfiguration({
          idempotencyKey: "agent-revise",
          configuration: makeConfig("revise:v1"),
          configOperationId: "revise-cfg-op",
        });
        const token = agent.currentConfigToken!;

        const first = await owner.createRun({ agentId: agent.id, input: "draft v1", idempotencyKey: "r-first", pinnedConfigToken: token });
        const claim1 = await owner.claimRun({ runId: first.id, expectedRevision: first.revision, configToken: token });
        const target = claim1.history[0]!;
        await owner.commitOutcome({
          runId: first.id,
          execution: claim1.execution,
          expectedRevision: claim1.run.revision,
          outcome: { id: "out-r1" as OutcomeId, message: "answer v1" },
        });

        const revised = await owner.reviseMessage({
          agentId: agent.id,
          messageId: target.id,
          expectedMessageRevision: 0,
          content: "draft v2",
          operationId: "revise-op-1",
        });
        expect(revised.message.id).toBe(target.id);
        expect(revised.message.messageRevision).toBe(1);
        expect(revised.message.content).toBe("draft v2");
        expect(revised.invalidatedRunIds).toEqual([first.id]);
        expect(revised.replacementRun.state).toBe("queued");

        // Idempotent replay
        const replay = await owner.reviseMessage({
          agentId: agent.id,
          messageId: target.id,
          expectedMessageRevision: 0,
          content: "draft v2",
          operationId: "revise-op-1",
        });
        expect(replay.replacementRun.id).toBe(revised.replacementRun.id);

        const claimReplacement = await owner.claimRun({
          runId: revised.replacementRun.id,
          expectedRevision: revised.replacementRun.revision,
          configToken: token,
        });
        expect(claimReplacement.history).toHaveLength(1);
        expect(claimReplacement.history[0]).toMatchObject({ id: target.id, content: "draft v2", messageRevision: 1 });

        await owner.commitOutcome({
          runId: revised.replacementRun.id,
          execution: claimReplacement.execution,
          expectedRevision: claimReplacement.run.revision,
          outcome: { id: "out-r2" as OutcomeId, message: "answer v2" },
        });

        const events = await owner.listEvents();
        const lastCursor = events.at(-1)!.cursor;
        await owner.advanceConsumerCheckpoint({ consumerId: "compactor", cursor: lastCursor });

        const compacted = await owner.compact({
          now: new Date(Date.now() + 60_000).toISOString(),
          retentionMs: 0,
        });
        expect(cursorSeq(compacted.retentionFloor)).toBeGreaterThanOrEqual(1);
        expect(compacted.deletedEventCount).toBeGreaterThanOrEqual(0);

        await owner.sealAndReleaseOwner();
      } finally {
        await cleanup();
      }
    });

    test("consumer checkpoints and event cursor ordering", async () => {
      const { store, cleanup } = await create();
      try {
        const owner = await store.openOwner({ ownerId: "consumer-owner", leaseMs: 10_000 });
        const agent = await owner.createAgentWithConfiguration({
          idempotencyKey: "agent-consumer",
          configuration: makeConfig("consumer:v1"),
          configOperationId: "consumer-cfg-op",
        });
        const token = agent.currentConfigToken!;

        const run = await owner.createRun({ agentId: agent.id, input: "hello", idempotencyKey: "c-run", pinnedConfigToken: token });
        const claim = await owner.claimRun({ runId: run.id, expectedRevision: run.revision, configToken: token });
        await owner.commitOutcome({
          runId: run.id,
          execution: claim.execution,
          expectedRevision: claim.run.revision,
          outcome: { id: "out-c1" as OutcomeId, message: "world" },
        });

        const events = await owner.listEvents();
        expect(events.length).toBeGreaterThanOrEqual(3);
        for (let i = 1; i < events.length; i += 1) {
          expect(cursorSeq(events[i]!.cursor)).toBeGreaterThan(cursorSeq(events[i - 1]!.cursor));
        }

        const firstCursor = events[0]!.cursor;
        const afterFirst = await owner.listEvents({ after: firstCursor });
        expect(afterFirst.map((e) => cursorSeq(e.cursor))).toEqual(events.slice(1).map((e) => cursorSeq(e.cursor)));

        const initial = await owner.openConsumer("consumer-alpha");
        expect(initial.cursor).toBeUndefined();
        expect(cursorSeq(initial.waterline)).toBe(cursorSeq(events.at(-1)!.cursor));

        await owner.advanceConsumerCheckpoint({ consumerId: "consumer-alpha", cursor: firstCursor });
        const reopened = await owner.openConsumer("consumer-alpha");
        expect(reopened.cursor).toEqual(firstCursor);
        expect(cursorSeq(reopened.waterline)).toBe(cursorSeq(events.at(-1)!.cursor));

        await owner.sealAndReleaseOwner();
      } finally {
        await cleanup();
      }
    });
  });
}

test("SqliteStore initializes rowan:1 canonical tables without runtime_state", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rowan-schema-smoke-"));
  const dbPath = join(dir, "runtime.sqlite");
  const store = new SqliteStore(dbPath);
  try {
    const owner = await store.openOwner({ ownerId: "schema-owner", leaseMs: 10_000 });
    await owner.sealAndReleaseOwner();
    store.close();

    const db = new Database(dbPath, { readonly: true });
    try {
      const meta = db.query("SELECT value FROM runtime_meta WHERE key = 'schema'").get() as { value: string } | null;
      expect(meta?.value).toBe("rowan:1");

      const tableRows = db
        .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        .all() as { name: string }[];
      const tables = new Set(tableRows.map((r) => r.name));
      for (const table of CANONICAL_TABLES) {
        expect(tables.has(table)).toBe(true);
      }
      expect(tables.has("runtime_state")).toBe(false);
    } finally {
      db.close();
    }
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
