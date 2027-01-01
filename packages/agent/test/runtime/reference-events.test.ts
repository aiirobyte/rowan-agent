import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryStore, ResourceRegistry, SqliteStore } from "../../src/runtime/index";
import { canonicalAgentConfigDigest, resolveConfigurationSnapshot } from "../../src/runtime/configuration-snapshot";
import type { DurableRunEvent, ExecutionId, MessageId, OutcomeId, ToolCallId } from "../../src/runtime-events";

const defaultConfig = { definition: "test", model: { provider: "test", id: "model" } } as const;

function normId(value: unknown): unknown {
  return typeof value === "string" && /^msg_[0-9a-f]+$/.test(value) ? "<msg>" : value;
}

function normalizeEvents(events: readonly DurableRunEvent[]): unknown[] {
  return events.map((event) => {
    const { id: _id, cursor: _cursor, createdAt: _createdAt, runId: _runId, agentId: _agentId, ...rest } = event as Record<string, unknown>;
    if (rest.kind === "message_committed" && rest.message && typeof rest.message === "object") {
      const { createdAt: _mc, runId: _mr, agentId: _ma, id, ...msgRest } = rest.message as Record<string, unknown>;
      return { ...rest, message: { ...msgRest, id: normId(id) } };
    }
    if (rest.kind === "message_revised" && rest.message && typeof rest.message === "object") {
      const { createdAt: _mc, runId: _mr, agentId: _ma, id, ...msgRest } = rest.message as Record<string, unknown>;
      const { targetRunId: _etr, invalidatedRunIds: _inv, ...evRest } = rest;
      return { ...evRest, message: { ...msgRest, id: normId(id) }, invalidatedCount: Array.isArray(_inv) ? _inv.length : 0 };
    }
    if (rest.kind === "run_state_changed" && rest.output && typeof rest.output === "object") {
      const { createdAt: _oc, runId: _or, agentId: _oa, id, ...outRest } = rest.output as Record<string, unknown>;
      return { ...rest, output: { ...outRest, id: normId(id) } };
    }
    return rest;
  });
}

test("SqliteStore defaults archiveEvents to false and creates no session.jsonl", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rowan-no-archive-"));
  const dbPath = join(dir, "runtime.sqlite");
  const store = new SqliteStore(dbPath);
  try {
    const owner = await store.openOwner({ ownerId: "owner-1", leaseMs: 10_000 });
    const agent = await owner.createAgentWithConfiguration({ idempotencyKey: "agt-1", configuration: defaultConfig });
    const run = await owner.createRun({ agentId: agent.id, input: "hello world", idempotencyKey: "run-1" });
    const claim = await owner.claimRun({ runId: run.id, expectedRevision: run.revision });
    await owner.commitOutcome({
      runId: run.id,
      execution: claim.execution,
      expectedRevision: claim.run.revision,
      outcome: { id: "out-1" as OutcomeId, message: "done" },
    });
    expect(existsSync(join(dir, "context-archives", String(agent.id), "session.jsonl"))).toBeFalse();
    await owner.sealAndReleaseOwner();
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("SqliteStore enforces maxArchiveBytes when archiveEvents is enabled", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rowan-bounded-archive-"));
  const dbPath = join(dir, "runtime.sqlite");
  const maxArchiveBytes = 1024;
  const store = new SqliteStore(dbPath, { archiveEvents: true, maxArchiveBytes });
  try {
    const owner = await store.openOwner({ ownerId: "owner-1", leaseMs: 10_000 });
    const agent = await owner.createAgentWithConfiguration({ idempotencyKey: "agt-1", configuration: defaultConfig });
    for (let i = 0; i < 8; i++) {
      const run = await owner.createRun({
        agentId: agent.id,
        input: `payload-${i}-${"x".repeat(180)}`,
        idempotencyKey: `run-${i}`,
      });
      const claim = await owner.claimRun({ runId: run.id, expectedRevision: run.revision });
      await owner.commitOutcome({
        runId: run.id,
        execution: claim.execution,
        expectedRevision: claim.run.revision,
        outcome: { id: `out-${i}` as OutcomeId, message: "done" },
      });
    }
    const sessionPath = join(dir, "context-archives", String(agent.id), "session.jsonl");
    expect(existsSync(sessionPath)).toBeTrue();
    expect(statSync(sessionPath).size).toBeLessThanOrEqual(maxArchiveBytes);
    await owner.sealAndReleaseOwner();
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("SqliteStore stores reference run_events and replays deep-equal to InMemoryStore across lifecycle", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rowan-ref-events-"));
  const dbPath = join(dir, "runtime.sqlite");
  const sqliteStore = new SqliteStore(dbPath);
  const memoryStore = new InMemoryStore();

  const runScenario = async (store: SqliteStore | InMemoryStore, tag: string) => {
    const owner = await store.openOwner({ ownerId: `owner-${tag}`, leaseMs: 10_000 });
    const agent = await owner.createAgentWithConfiguration({ idempotencyKey: "agent-parity", configuration: defaultConfig });

    // 1. Multi-step tool call + committed output
    const run1 = await owner.createRun({ agentId: agent.id, input: "SEARCH_UNIQUE_USER_PAYLOAD_12345", idempotencyKey: "run-1" });
    const claim1 = await owner.claimRun({ runId: run1.id, expectedRevision: run1.revision, executionId: "exec-1" as ExecutionId });
    const reserved = await owner.reserveToolCall({
      runId: run1.id,
      execution: claim1.execution,
      expectedRevision: claim1.run.revision,
      requestMessageId: "msg-req-1" as MessageId,
      toolCallId: "tc-1" as ToolCallId,
      name: "lookup",
      args: { query: "test" },
    });
    const started = await owner.startToolCall({
      runId: run1.id,
      execution: claim1.execution,
      expectedRevision: reserved.run.revision,
      toolCallId: reserved.toolCall.id,
    });
    const completed = await owner.commitToolResult({
      runId: run1.id,
      execution: claim1.execution,
      expectedRevision: started.run.revision,
      toolCallId: reserved.toolCall.id,
      state: "completed",
      result: { ok: true, content: "TOOL_OUTPUT_UNIQUE_MARKER_67890" },
    });
    await owner.commitOutcome({
      runId: run1.id,
      execution: claim1.execution,
      expectedRevision: completed.run.revision,
      outcome: { id: "out-1" as OutcomeId, message: "finished" },
      output: {
        id: "msg-out-1" as MessageId,
        agentId: agent.id,
        runId: run1.id,
        role: "assistant",
        content: "ASSISTANT_OUTPUT_UNIQUE_MARKER_ABCDE",
        sequenceWithinRun: 0,
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    });

    // 2. Revise message (mutates & deletes prior messages)
    const msgToRevise = claim1.history[0]!.id;
    let effectDigestConfirmation: string | undefined;
    try {
      await owner.reviseMessage({
        agentId: agent.id,
        messageId: msgToRevise,
        expectedMessageRevision: 0,
        content: "REVISED_USER_PAYLOAD_99999",
        operationId: "op-revise-1",
      });
    } catch (error) {
      effectDigestConfirmation = (error as { details?: { effectDigest?: string } }).details?.effectDigest;
      if (!effectDigestConfirmation) throw error;
    }
    let replacementRunId: string | undefined;
    if (effectDigestConfirmation) {
      const revised = await owner.reviseMessage({
        agentId: agent.id,
        messageId: msgToRevise,
        expectedMessageRevision: 0,
        content: "REVISED_USER_PAYLOAD_99999",
        operationId: "op-revise-1",
        effectDigestConfirmation,
      });
      replacementRunId = revised.replacementRun.id;
    }

    // 3. Cancel the replacement run and a fresh run
    if (replacementRunId) {
      await owner.cancelRun({ runId: replacementRunId as never, reason: "clear queue" });
    }
    const run2 = await owner.createRun({ agentId: agent.id, input: "cancel me", idempotencyKey: "run-2" });
    await owner.cancelRun({ runId: run2.id, reason: "user cancelled" });

    // 4. Input required run
    const run3 = await owner.createRun({ agentId: agent.id, input: "ask me", idempotencyKey: "run-3" });
    const claim3 = await owner.claimRun({ runId: run3.id, expectedRevision: run3.revision, executionId: "exec-3" as ExecutionId });
    await owner.commitInputRequired({
      runId: run3.id,
      execution: claim3.execution,
      expectedRevision: claim3.run.revision,
      phase: "plan",
      prompt: {
        id: "msg-prompt-3" as MessageId,
        agentId: agent.id,
        runId: run3.id,
        role: "assistant",
        content: "Please confirm",
        sequenceWithinRun: 0,
        createdAt: "2026-01-01T00:00:01.000Z",
      },
      checkpoint: {
        codec: "rowan.agent.execution",
        version: 1,
        mode: "phase",
        state: {
          currentPhase: "plan",
          attempt: 1,
          metrics: { iterations: 1, phaseTransitions: [], compactionCount: 0, retryCount: 0, startedAt: "2026-01-01T00:00:01.000Z", startedAtMs: 0 },
        },
      },
    });

    const events = await owner.listEvents();
    await owner.sealAndReleaseOwner();
    return events;
  };

  try {
    const sqliteEvents = await runScenario(sqliteStore, "sqlite");
    const memoryEvents = await runScenario(memoryStore, "memory");

    expect(normalizeEvents(sqliteEvents)).toEqual(normalizeEvents(memoryEvents));

    // Verify raw run_events rows store messageId / outputMessageId refs instead of duplicating live messages
    const db = (sqliteStore as unknown as { database: Database }).database;
    const rawRows = db.query("SELECT payload_json FROM run_events ORDER BY sequence ASC").all() as Array<{ payload_json: string }>;
    const messageCommittedPrompt = rawRows.find((row) => row.payload_json.includes('"message_committed"') && row.payload_json.includes("msg-prompt-3"));
    expect(messageCommittedPrompt).toBeDefined();
    expect(messageCommittedPrompt!.payload_json).toContain('"messageId":"msg-prompt-3"');
    expect(messageCommittedPrompt!.payload_json).not.toContain("Please confirm");

    // Pre-mutation message_committed event for revised/deleted messages was materialized cleanly before mutation
    const originalUserMsg = sqliteEvents.find(
      (event) => event.kind === "message_committed" && event.message.role === "user" && event.message.content === "SEARCH_UNIQUE_USER_PAYLOAD_12345",
    );
    expect(originalUserMsg).toBeDefined();

    // Deleted tool result message was preserved on its message_committed event
    const toolResultEvent = sqliteEvents.find(
      (event) => event.kind === "message_committed" && event.message.role === "tool" && JSON.stringify(event.message.content).includes("TOOL_OUTPUT_UNIQUE_MARKER_67890"),
    );
    expect(toolResultEvent).toBeDefined();

    // Deleted output message was preserved on its run_state_changed event
    const completedEvent = sqliteEvents.find(
      (event) => event.kind === "run_state_changed" && event.to === "completed",
    );
    expect(completedEvent).toBeDefined();
    expect((completedEvent as { output?: { content?: unknown } }).output?.content).toBe("ASSISTANT_OUTPUT_UNIQUE_MARKER_ABCDE");
  } finally {
    sqliteStore.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("SqliteStore skips oversized single JSONL lines without wiping prior valid archive lines", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rowan-oversized-archive-"));
  const dbPath = join(dir, "runtime.sqlite");
  const maxArchiveBytes = 256;
  const store = new SqliteStore(dbPath, { archiveEvents: true, maxArchiveBytes });
  try {
    const owner = await store.openOwner({ ownerId: "owner-1", leaseMs: 10_000 });
    const agent = await owner.createAgentWithConfiguration({ idempotencyKey: "agt-1", configuration: defaultConfig });
    const repo = (store as unknown as {
      sqliteRepo: {
        appendSessionArchive(entries: readonly { agentId: typeof agent.id; value: unknown }[]): void;
      };
    }).sqliteRepo;
    repo.appendSessionArchive([{ agentId: agent.id, value: { kind: "ok", marker: "KEEP_ME" } }]);
    repo.appendSessionArchive([{ agentId: agent.id, value: { kind: "huge", data: "Z".repeat(400) } }]);

    const sessionPath = join(dir, "context-archives", String(agent.id), "session.jsonl");
    const content = await Bun.file(sessionPath).text();
    expect(statSync(sessionPath).size).toBeLessThanOrEqual(maxArchiveBytes);
    expect(content).toContain("KEEP_ME");
    expect(content).not.toContain("ZZZZZZZZ");
    await owner.sealAndReleaseOwner();
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("SqliteStore preserves >4 KiB message blob content on message_committed replay after reviseMessage", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rowan-large-msg-revise-"));
  const dbPath = join(dir, "runtime.sqlite");
  const store = new SqliteStore(dbPath);
  const largePayload = `LARGE_ORIG_${"A".repeat(4500)}_END`;
  try {
    const owner = await store.openOwner({ ownerId: "owner-1", leaseMs: 10_000 });
    const agent = await owner.createAgentWithConfiguration({ idempotencyKey: "agt-large", configuration: defaultConfig });
    const run = await owner.createRun({ agentId: agent.id, input: largePayload, idempotencyKey: "run-large" });
    const claim = await owner.claimRun({ runId: run.id, expectedRevision: run.revision });
    await owner.reviseMessage({
      agentId: agent.id,
      messageId: claim.history[0]!.id,
      expectedMessageRevision: 0,
      content: "short replacement",
      operationId: "op-revise-large",
    });

    const events = await owner.listEvents();
    const originalEvent = events.find(
      (event) => event.kind === "message_committed" && event.message.role === "user" && event.message.content === largePayload,
    );
    expect(originalEvent).toBeDefined();
    await owner.sealAndReleaseOwner();
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("SqliteStore deduplicates shared config snapshot blobs across revisions", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rowan-config-dedup-"));
  const dbPath = join(dir, "runtime.sqlite");
  const store = new SqliteStore(dbPath);
  try {
    const owner = await store.openOwner({ ownerId: "owner-cfg", leaseMs: 10_000 });
    const agent = await owner.createAgentWithConfiguration({ idempotencyKey: "agt-cfg", configuration: defaultConfig });
    const registry = new ResourceRegistry();

    const sharedSkill = "Skill instruction section. ".repeat(1000); // ~27 KiB
    const sharedPrompt = "System policy rule. ".repeat(1000); // ~20 KiB
    const sharedToolDesc = "Tool A description. ".repeat(200); // ~4 KiB
    await registry.load({
      kind: "skill",
      sourceId: "shared",
      values: [{
        name: "shared-skill",
        description: sharedToolDesc,
        content: sharedSkill,
        filePath: "SKILL.md",
        baseDir: ".",
      }],
    });

    const configDigest = canonicalAgentConfigDigest(defaultConfig);
    const tokens: string[] = [];
    for (let i = 0; i < 10; i++) {
      const { snapshot } = resolveConfigurationSnapshot(registry, {
        definition: { prompt: `${sharedPrompt}\nRevision ${i}` },
        model: { provider: "test", id: "model-a" },
      }, { grants: [{ sourceId: "shared", kinds: ["skill"] }] });
      const run = await owner.createRun({ agentId: agent.id, input: `rev-${i}`, idempotencyKey: `run-cfg-${i}` });
      const history = await owner.history(agent.id);
      const last = history.at(-1);
      const expectedHistoryHead = last ? { id: last.id, revision: last.messageRevision ?? 0 } : null;
      const claimed = await owner.claimRun({
        runId: run.id,
        expectedRevision: run.revision,
        turn: {
          snapshot,
          turnContexts: [],
          expectedConfigDigest: configDigest,
          expectedHistoryHead,
          expectedSourceRevisions: { agent: [], tool: [], skill: [], phase: [] },
        },
      });
      tokens.push(String(claimed.run.pinnedConfigToken));
      await owner.commitOutcome({
        runId: run.id,
        execution: claimed.execution,
        expectedRevision: claimed.run.revision,
        outcome: { id: `out-cfg-${i}` as OutcomeId, message: "ok" },
      });
    }

    // Every revision resolves cleanly via owner.getSnapshot
    for (let i = 0; i < 10; i++) {
      const resolved = await owner.getSnapshot(agent.id, tokens[i] as never);
      expect(resolved).toBeDefined();
      expect(resolved!.definition.prompt).toContain(`Revision ${i}`);
      expect(resolved!.resources.skills[0]?.content).toBe(sharedSkill);
    }

    // Shared 27 KiB skill blob should be stored ONCE across all 10 revisions
    const db = (store as unknown as { database: Database }).database;
    const blobStats = db.query("SELECT COUNT(*) AS cnt, COALESCE(SUM(LENGTH(data)), 0) AS bytes FROM blobs").get() as { cnt: number; bytes: number };
    const configStats = db.query("SELECT COALESCE(SUM(LENGTH(config_json)), 0) AS bytes FROM config_snapshots").get() as { bytes: number };
    // Total stored config bytes (compressed blobs + config_snapshots rows) must be far smaller than 10 x 50 KiB = 500 KiB
    expect(blobStats.bytes + configStats.bytes).toBeLessThan(50_000);
    expect(blobStats.cnt).toBeLessThanOrEqual(12);

    await owner.sealAndReleaseOwner();
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
