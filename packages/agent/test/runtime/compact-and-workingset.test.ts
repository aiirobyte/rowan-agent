import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StreamFn } from "@mori-ai/models";
import {
  AgentRuntime,
  InMemoryStore,
  SqliteStore,
  type AgentConfig,
  type PortableWorkingSet,
  type WorkingSetAnchor,
} from "../../src/runtime/index";
import type { ContextCompactionRecord, MessageId, Outcome } from "../../src/runtime/contracts";
import { canonicalAgentConfigDigest, resolveConfigurationSnapshot, sha256Hex } from "../../src/runtime/configuration-snapshot";
import { ResourceRegistry } from "../../src/runtime/resource-registry";

function makeTempDb(prefix: string): { dir: string; dbPath: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const dbPath = join(dir, "runtime.sqlite");
  return {
    dir,
    dbPath,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function makeSimpleStream(replyText: string): StreamFn {
  return async function* () {
    yield {
      type: "text_delta",
      text: replyText,
      partial: { role: "assistant", contentBlocks: [{ type: "text", text: replyText }] },
    };
    yield {
      type: "done",
      response: {
        content: replyText,
        toolCalls: [{
          id: `route_stop_${Math.random().toString(36).slice(2, 8)}`,
          name: "route",
          arguments: JSON.stringify({ decision: [{ phase: "stop" }] }),
        }],
        stopReason: "tool_use",
      },
    };
  };
}

function makeConfig(prompt = "You are a concise test assistant.", overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    model: { provider: "mock", id: "mock-model" },
    definition: {
      name: "test-agent",
      description: "Compact and working-set test agent.",
      prompt,
    },
    ...overrides,
  };
}

test("SQL-native batched compact prunes 5,000+ consumed events, orphan snapshots, and orphan blobs safely and vacuums disk", async () => {
  const { dbPath, cleanup } = makeTempDb("rowan-s3-compact-");
  const store = new SqliteStore(dbPath);
  const registry = new ResourceRegistry();
  try {
    const owner = await store.openOwner({ ownerId: "compact-owner", leaseMs: 60_000 });
    const agent = await owner.createAgentWithConfiguration({
      idempotencyKey: "compact-agent",
      configuration: makeConfig("Prompt revision 1"),
    });

    // Create 4 unreferenced snapshots (e.g., from invalidated/superseded runs) directly via pre-pinned runs that we cancel/prune.
    for (let v = 2; v <= 5; v++) {
      const cfg = makeConfig(`Prompt revision ${v} `.repeat(200));
      await owner.updateAgentConfig({ agentId: agent.id, configuration: cfg, idempotencyKey: `upd-cfg-${v}` });
      const { snapshot } = resolveConfigurationSnapshot(registry, cfg);
      const r = await owner.createRun({
        agentId: agent.id,
        input: `ephemeral-${v}`,
        idempotencyKey: `orphan-run-${v}`,
        turn: {
          snapshot,
          turnContexts: [],
          expectedConfigDigest: canonicalAgentConfigDigest(cfg),
          expectedHistoryHead: null,
          expectedSourceRevisions: { agent: [], tool: [], skill: [], phase: [] },
        },
      });
      await owner.cancelRun({ runId: r.id, expectedRevision: r.revision, reason: "superseded" });
    }

    // Create a completed run with a large payload (> 2 KiB blob) so events/blobs accumulate.
    const bigPayload = "LOG_ENTRY_ALPHA_0123456789 ".repeat(400); // ~10.8 KiB
    const completedRun = await owner.createRun({
      agentId: agent.id,
      input: bigPayload,
      idempotencyKey: "completed-run",
    });
    const claimed = await owner.claimRun({
      runId: completedRun.id,
      expectedRevision: completedRun.revision,
    });
    await owner.commitOutcome({
      runId: completedRun.id,
      execution: claimed.execution,
      expectedRevision: claimed.run.revision,
      outcome: { id: "out-1" as Outcome["id"], message: bigPayload },
    });

    // Synthesize 5,200 historical run_events tied to the completed run (simulating > 5 batches of 1,000).
    const rawDb = new Database(dbPath, { readwrite: true });
    try {
      const incRow = rawDb.query("SELECT value FROM runtime_meta WHERE key = 'incarnation'").get() as { value: string };
      const maxSeqRow = rawDb.query("SELECT COALESCE(MAX(sequence), 0) AS max_seq FROM run_events").get() as { max_seq: number };
      const oldTs = "2020-01-01T00:00:00.000Z";
      const insertEvt = rawDb.prepare(
        "INSERT INTO run_events (id, run_id, payload_json, created_at) VALUES (?, ?, ?, ?)",
      );
      const insertBlob = rawDb.prepare(
        "INSERT OR IGNORE INTO blobs (hash, codec, raw_bytes, data, created_at) VALUES (?, 'identity', ?, ?, ?)",
      );
      rawDb.transaction(() => {
        for (let i = 0; i < 5_200; i++) {
          const seq = maxSeqRow.max_seq + 1 + i;
          const payload = JSON.stringify({
            id: `evt_synth_${i}`,
            kind: "phase_entered",
            agentId: agent.id,
            runId: completedRun.id,
            runRevision: 1,
            executionId: "exec_synth",
            phaseId: "default",
            visit: i,
            createdAt: oldTs,
            cursor: `${incRow.value}:${seq}`,
          });
          insertEvt.run(`evt_synth_${i}`, completedRun.id, payload, oldTs);
        }
        // Also insert an unreferenced orphan blob (large enough to affect SQLite pages).
        const orphanBytes = new Uint8Array(256 * 1024).fill(0x5a);
        insertBlob.run("orphan_hash_1", orphanBytes.byteLength, orphanBytes, oldTs);
        // Backdate completed/cancelled runs and existing snapshots so retention cutoff matches.
        rawDb.run("UPDATE runs SET updated_at = ?", [oldTs]);
        rawDb.run("UPDATE runs SET payload_json = json_set(payload_json, '$.updatedAt', ?)", [oldTs]);
        rawDb.run("UPDATE config_snapshots SET created_at = ?", [oldTs]);
        rawDb.run("UPDATE run_events SET created_at = ?", [oldTs]);
      })();
      rawDb.run("PRAGMA wal_checkpoint(TRUNCATE)");
    } finally {
      rawDb.close();
    }

    const sizeBefore = statSync(dbPath).size;

    // Advance consumer checkpoint past all current events.
    const latestSeq = (await owner.listEvents()).at(-1)!.cursor;
    await owner.advanceConsumerCheckpoint({ consumerId: "sink", cursor: latestSeq });

    const first = await owner.compact({
      now: "2027-01-01T00:00:00.000Z",
      retentionMs: 0,
      pruneConsumedEvents: true,
      pruneOrphanSnapshots: true,
    });
    expect(first.deletedEventCount).toBeGreaterThanOrEqual(5_200);
    expect(first.deletedSnapshotCount).toBe(4);
    expect(first.deletedBlobCount).toBeGreaterThanOrEqual(1);

    // Repeating compact is idempotent and safe.
    const second = await owner.compact({
      now: "2027-01-01T00:00:00.000Z",
      retentionMs: 0,
      pruneConsumedEvents: true,
      pruneOrphanSnapshots: true,
    });
    expect(second.deletedEventCount).toBe(0);
    expect(second.skipped).toBe("no_eligible_events");

    const sizeAfter = statSync(dbPath).size;
    expect(sizeAfter).toBeLessThan(sizeBefore);

    // Unacked events above consumerFloor MUST NOT be deleted.
    const unackedRun = await owner.createRun({
      agentId: agent.id,
      input: "keep me",
      idempotencyKey: "unacked-run",
    });
    const unackedClaim = await owner.claimRun({
      runId: unackedRun.id,
      expectedRevision: unackedRun.revision,
    });
    await owner.commitOutcome({
      runId: unackedRun.id,
      execution: unackedClaim.execution,
      expectedRevision: unackedClaim.run.revision,
      outcome: { id: "out-keep" as Outcome["id"], message: "kept" },
    });
    const blockedByConsumer = await owner.compact({
      now: "2999-01-01T00:00:00.000Z",
      retentionMs: 0,
      pruneConsumedEvents: true,
    });
    expect(blockedByConsumer.deletedEventCount).toBe(0);
    expect((await owner.listEvents()).some((e) => e.runId === unackedRun.id)).toBe(true);

    // Running run with open tool call MUST NOT be deleted even when consumer checkpoint advances.
    const activeRun = await owner.createRun({
      agentId: agent.id,
      input: "active tool",
      idempotencyKey: "active-run",
    });
    const activeClaim = await owner.claimRun({
      runId: activeRun.id,
      expectedRevision: activeRun.revision,
    });
    await owner.reserveToolCall({
      runId: activeRun.id,
      execution: activeClaim.execution,
      expectedRevision: activeClaim.run.revision,
      requestMessageId: "active-request-msg" as MessageId,
      name: "demo",
      args: { a: 1 },
    });
    const latestAfterActive = (await owner.listEvents()).at(-1)!.cursor;
    await owner.advanceConsumerCheckpoint({ consumerId: "sink", cursor: latestAfterActive });
    await owner.compact({
      now: "2999-01-01T00:00:00.000Z",
      retentionMs: 0,
      pruneConsumedEvents: true,
    });
    expect((await owner.listEvents()).some((e) => e.runId === activeRun.id)).toBe(true);

    await owner.sealAndReleaseOwner();
  } finally {
    store.close();
    cleanup();
  }
});

test("SQL-native listAgents and listRuns keyset pagination matches InMemoryStore", async () => {
  const mem = new InMemoryStore();
  const { dbPath, cleanup } = makeTempDb("rowan-s3-page-");
  const sqlite = new SqliteStore(dbPath);
  const memRuntime = await AgentRuntime.init({
    store: mem,
    resolveModelStream: ({ model }) => ({ kind: "available", model, stream: makeSimpleStream("ok") }),
  });
  const sqliteRuntime = await AgentRuntime.init({
    store: sqlite,
    resolveModelStream: ({ model }) => ({ kind: "available", model, stream: makeSimpleStream("ok") }),
  });
  try {
    const memAgentIds: string[] = [];
    const sqliteAgentIds: string[] = [];
    for (let i = 0; i < 5; i++) {
      const cfg = makeConfig(`page-cfg-${i}`);
      const mId = await memRuntime.createAgent(cfg, { idempotencyKey: `a-${i}` });
      const sId = await sqliteRuntime.createAgent(cfg, { idempotencyKey: `a-${i}` });
      memAgentIds.push(mId);
      sqliteAgentIds.push(sId);
      const mr = await memRuntime.run(mId, `hi ${i}`, { idempotencyKey: `r-${i}` });
      const sr = await sqliteRuntime.run(sId, `hi ${i}`, { idempotencyKey: `r-${i}` });
      expect((await mr.wait()).type).toBe("completed");
      expect((await sr.wait()).type).toBe("completed");
    }

    const collectAgents = async (rt: AgentRuntime) => {
      const ids: string[] = [];
      let after: Awaited<ReturnType<AgentRuntime["listAgents"]>>["next"];
      let pages = 0;
      do {
        const page = await rt.listAgents({ after, limit: 2 });
        ids.push(...page.items.map((x) => x.id));
        after = page.next;
        pages += 1;
      } while (after);
      return { count: ids.length, pages };
    };

    const collectRuns = async (rt: AgentRuntime) => {
      const ids: string[] = [];
      let after: Awaited<ReturnType<AgentRuntime["listRuns"]>>["next"];
      let pages = 0;
      do {
        const page = await rt.listRuns({ states: ["completed"], after, limit: 2 });
        ids.push(...page.items.map((x) => x.id));
        after = page.next;
        pages += 1;
      } while (after);
      return { count: ids.length, pages };
    };

    expect(await collectAgents(sqliteRuntime)).toEqual(await collectAgents(memRuntime));
    expect(await collectRuns(sqliteRuntime)).toEqual(await collectRuns(memRuntime));
    expect((await collectAgents(sqliteRuntime)).count).toBe(5);
    expect((await collectRuns(sqliteRuntime)).pages).toBe(3);
  } finally {
    await memRuntime.close();
    await sqliteRuntime.close();
    sqlite.close();
    cleanup();
  }
});

test("exportWorkingSet and hydrateWorkingSet transfer post-compaction state across separate SqliteStores with integrity checks", async () => {
  const dirA = makeTempDb("rowan-s3-pod-a-");
  const dirB = makeTempDb("rowan-s3-pod-b-");
  const storeA = new SqliteStore(dirA.dbPath);
  const storeB = new SqliteStore(dirB.dbPath);

  const runtimeA = await AgentRuntime.init({
    store: storeA,
    resolveModelStream: ({ model }) => ({ kind: "available", model, stream: makeSimpleStream("reply from pod A") }),
  });
  const runtimeB = await AgentRuntime.init({
    store: storeB,
    resolveModelStream: ({ model }) => ({ kind: "available", model, stream: makeSimpleStream("reply from pod B") }),
  });
  try {
    const configA = makeConfig("You are a concise test assistant.");
    const agentA = await runtimeA.createAgent(configA, { idempotencyKey: "agent-a" });

    // Run 3 turns; the first 2 are compacted into a summary.
    for (let t = 0; t < 3; t++) {
      const run = await runtimeA.run(agentA, `turn-${t} ${"BIG_ANCIENT_DETAIL_".repeat(t < 2 ? 400 : 1)}`, {
        idempotencyKey: `pod-a-turn-${t}`,
        cwd: "/machine-a/workspace",
      });
      const boundary = await run.wait();
      expect(boundary.type).toBe("completed");
    }

    const fullHistory = await runtimeA.history(agentA);
    expect(fullHistory.length).toBeGreaterThanOrEqual(6);

    // Commit a compaction record covering through turn 1 (leaving turn 2 as active suffix).
    const coveredMsg = fullHistory[3]!;
    const compaction: ContextCompactionRecord = {
      id: "cmp-pod-a-1",
      agentId: agentA,
      summary: "Turns 0 and 1 completed successfully with verified output.",
      coveredThrough: { messageId: coveredMsg.id as MessageId, sequence: 3 },
      createdAt: new Date().toISOString(),
    };
    await (runtimeA as unknown as { owned: { commitContextCompaction(r: ContextCompactionRecord): Promise<ContextCompactionRecord> } })
      .owned.commitContextCompaction(compaction);

    const anchor: WorkingSetAnchor = { bindingId: "bind-1", generation: 7, throughSeq: 42 };
    const ws = await runtimeA.exportWorkingSet(agentA, { anchor });

    expect(ws.version).toBe(1);
    expect(ws.anchor).toEqual(anchor);
    expect(ws.compaction?.summary).toBe(compaction.summary);
    // Portable config strips cwd & stream.
    expect("cwd" in ws.configuration).toBe(false);
    expect("stream" in ws.configuration).toBe(false);
    // Active messages contain ONLY post-compaction suffix (much smaller than full history!).
    expect(ws.activeMessages.length).toBe(fullHistory.length - 4);
    expect(Buffer.byteLength(JSON.stringify(ws))).toBeLessThan(
      Buffer.byteLength(JSON.stringify(fullHistory)) / 4,
    );

    // Reject tampered digest.
    const tampered: PortableWorkingSet = {
      ...ws,
      activeMessages: ws.activeMessages.slice(0, 1),
    };
    await expect(runtimeB.hydrateWorkingSet(tampered)).rejects.toMatchObject({
      code: "invalid_argument",
      details: { argument: "workingSet.workingSetDigest" },
    });

    // Reject mismatched expectedConfigDigest.
    await expect(
      runtimeB.hydrateWorkingSet(ws, { expectedConfigDigest: "deadbeef" }),
    ).rejects.toMatchObject({
      code: "invalid_argument",
      details: { argument: "expectedConfigDigest" },
    });

    // Reject stale expectedAnchor.
    await expect(
      runtimeB.hydrateWorkingSet(ws, { expectedAnchor: { bindingId: "bind-1", generation: 8, throughSeq: 42 } }),
    ).rejects.toMatchObject({
      code: "invalid_argument",
      details: { argument: "expectedAnchor" },
    });

    // Hydrate into Pod B and verify next turn runs seamlessly with Pod B's local cwd.
    const agentB = await runtimeB.hydrateWorkingSet(ws, {
      idempotencyKey: "hydrate-pod-b",
      expectedAnchor: anchor,
      expectedConfigDigest: ws.configDigest,
    });

    const runB = await runtimeB.run(agentB, "turn-3 continuing on pod B", {
      idempotencyKey: "pod-b-turn-3",
      cwd: "/machine-b/workspace",
    });
    const boundaryB = await runB.wait();
    if (boundaryB.type !== "completed") throw new Error(`runB failed: ${JSON.stringify(boundaryB)}`);
    expect(boundaryB.type).toBe("completed");
    if (boundaryB.type === "completed") {
      expect(boundaryB.outcome.message).toContain("reply from pod B");
    }

    // Verify compaction summary is preserved without dangling coveredThrough.messageId.
    const ctxB = await (runtimeB as unknown as { owned: { contextMessages(id: string): Promise<readonly import("../../src/runtime/contracts").Message[]> } })
      .owned.contextMessages(agentB);
    expect(ctxB.length).toBeGreaterThanOrEqual(ws.activeMessages.length + 3);
    expect(ctxB[0] && "content" in ctxB[0] && typeof ctxB[0].content === "string" && ctxB[0].content.includes(compaction.summary)).toBe(true);

    // Second exportWorkingSet on Store B preserves compaction + active messages with no dangling coveredThrough.
    const wsB = await runtimeB.exportWorkingSet(agentB);
    expect(wsB.compaction?.summary).toBe(compaction.summary);
    expect(wsB.compaction?.coveredThrough).toBeUndefined();
    expect(wsB.activeMessages.length).toBeGreaterThanOrEqual(ws.activeMessages.length + 2);

    // Replaying hydrateWorkingSet with the same idempotencyKey and a different compaction must conflict.
    const diffCompaction: ContextCompactionRecord = {
      ...compaction,
      summary: "Different compaction summary.",
    };
    const wsDiffConfigDigest = ws.configDigest;
    const { canonicalJson } = await import("../../src/runtime/json");
    const diffWs: PortableWorkingSet = {
      ...ws,
      compaction: diffCompaction,
      workingSetDigest: sha256Hex(canonicalJson({
        version: ws.version,
        agentId: ws.agentId,
        scope: ws.scope,
        configuration: ws.configuration,
        configDigest: wsDiffConfigDigest,
        snapshots: ws.snapshots,
        compaction: diffCompaction,
        activeMessages: ws.activeMessages,
        anchor: ws.anchor,
      } as never)),
    };
    await expect(
      runtimeB.hydrateWorkingSet(diffWs, {
        idempotencyKey: "hydrate-pod-b",
        expectedAnchor: anchor,
        expectedConfigDigest: ws.configDigest,
      }),
    ).rejects.toMatchObject({ code: "idempotency_conflict" });

    const historyB = await runtimeB.history(agentB);
    expect(historyB.some((m) => "content" in m && typeof m.content === "string" && m.content.includes("turn-2"))).toBe(true);
    expect(historyB.some((m) => "content" in m && typeof m.content === "string" && m.content.includes("turn-3 continuing on pod B"))).toBe(true);
  } finally {
    await runtimeA.close();
    await runtimeB.close();
    storeA.close();
    storeB.close();
    dirA.cleanup();
    dirB.cleanup();
  }
});
