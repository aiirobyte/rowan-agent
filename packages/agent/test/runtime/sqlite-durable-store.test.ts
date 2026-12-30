import { expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../../src/runtime/index";
import type { ConfigToken, ExecutionId, MessageId, OutcomeId, RunId, ToolCallId } from "../../src/runtime-events";

async function tableCatalog(filename: string): Promise<string[]> {
  const database = new Database(filename, { create: true, readwrite: true, strict: true });
  try {
    return (database.query(
      "SELECT name FROM sqlite_master WHERE type IN ('table', 'index') AND name NOT LIKE 'sqlite_%' ORDER BY name",
    ).all() as Array<{ name: string }>).map((row) => row.name);
  } finally {
    database.close();
  }
}

test("SQLite DurableStore construction does not initialize schema", async () => {
  const directory = await mkdtemp(join(tmpdir(), "rowan-durable-sqlite-"));
  const filename = join(directory, "runtime.sqlite");
  try {
    const store = new SqliteStore(filename);
    expect(await tableCatalog(filename)).toEqual([]);
    store.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("SQLite DurableStore initializes an empty database only in openOwner", async () => {
  const directory = await mkdtemp(join(tmpdir(), "rowan-durable-sqlite-"));
  const filename = join(directory, "runtime.sqlite");
  try {
    const store = new SqliteStore(filename);
    const owner = await store.openOwner({ ownerId: "owner-1", leaseMs: 10_000 });
    expect(await tableCatalog(filename)).toContain("runtime_meta");
    expect(await tableCatalog(filename)).not.toContain("runtime_schema");
    await owner.sealAndReleaseOwner();
    store.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("SQLite DurableStore initializes the canonical rowan:1 DDL", async () => {
  const directory = await mkdtemp(join(tmpdir(), "rowan-durable-sqlite-"));
  const filename = join(directory, "schema.sqlite");
  const store = new SqliteStore(filename);
  try {
    const owner = await store.openOwner({ ownerId: "owner-schema", leaseMs: 10_000 });
    const catalog = await tableCatalog(filename);
    expect(catalog.filter((name) => !name.endsWith("_idx"))).toEqual([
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
    ]);
    expect(catalog.filter((name) => name.endsWith("_idx"))).toEqual([
      "agents_created_idx",
      "blob_refs_agent_idx",
      "blob_refs_hash_idx",
      "config_operations_agent_idx",
      "config_snapshots_agent_idx",
      "history_seeds_agent_idx",
      "input_requests_run_idx",
      "messages_run_idx",
      "run_events_run_idx",
      "runs_active_idx",
      "tool_calls_run_idx",
    ]);

    const database = (store as any).database as Database;
    expect(
      (database.query("SELECT name FROM sqlite_master WHERE sql LIKE '%state_json%'").all()),
    ).toEqual([]);
    const metaRows = database.query("SELECT key, value FROM runtime_meta ORDER BY key").all() as Array<{ key: string; value: string }>;
    expect(metaRows.map(({ key }) => key)).toEqual(["incarnation", "retention_floor", "schema"]);
    expect(Object.fromEntries(metaRows.map(({ key, value }) => [key, value]))).toMatchObject({
      schema: "rowan:1",
      retention_floor: "1",
    });

    const columns = (table: string) =>
      (database.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(({ name }) => name);
    expect(columns("runtime_owner")).toEqual([
      "singleton", "owner_id", "owner_token", "epoch", "expires_at", "released_epoch",
    ]);
    expect(columns("config_snapshots")).toEqual([
      "token", "agent_id", "identity", "digest", "config_json", "created_at",
    ]);
    expect(columns("config_operations")).toEqual([
      "operation_id", "agent_id", "identity", "digest", "token", "created_at",
    ]);
    expect(columns("history_seeds")).toEqual(["agent_id", "sequence", "payload_json"]);
    expect(columns("context_compactions")).toEqual(["agent_id", "payload_json"]);
    expect(columns("operation_receipts")).toEqual(["operation_key", "payload_json", "result_json"]);

    expect(() => database.run("INSERT INTO runtime_owner (singleton, epoch) VALUES (2, 0)")).toThrow();
    database.run(
      `INSERT INTO config_snapshots (token, agent_id, identity, digest, config_json, created_at)
       VALUES ('tok-1', 'agt-1', 'identity-1', 'digest-1', '{}', '2026-01-01T00:00:00.000Z')`,
    );
    expect(() => database.run(
      `INSERT INTO config_snapshots (token, agent_id, identity, digest, config_json, created_at)
       VALUES ('tok-2', 'agt-1', 'identity-1', 'digest-1', '{}', '2026-01-01T00:00:00.000Z')`,
    )).toThrow();
    database.run(
      `INSERT INTO config_operations (operation_id, agent_id, identity, digest, token, created_at)
       VALUES ('op-1', 'agt-1', 'identity-1', 'digest-1', 'tok-1', '2026-01-01T00:00:00.000Z')`,
    );
    expect(() => database.run(
      `INSERT INTO config_operations (operation_id, agent_id, identity, digest, token, created_at)
       VALUES ('op-2', 'agt-1', 'identity-1', 'digest-1', 'tok-1', '2026-01-01T00:00:00.000Z')`,
    )).toThrow();

    await owner.sealAndReleaseOwner();
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("SQLite DurableStore rejects unsupported non-empty databases without mutation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "rowan-durable-sqlite-"));
  const filename = join(directory, "legacy.sqlite");
  try {
    const legacy = new Database(filename, { create: true, readwrite: true, strict: true });
    legacy.run("CREATE TABLE runtime_schema (version INTEGER PRIMARY KEY NOT NULL)");
    legacy.run("INSERT INTO runtime_schema (version) VALUES (2)");
    legacy.close();
    const before = await readFile(filename);
    const store = new SqliteStore(filename);
    await expect(store.openOwner({ ownerId: "owner-1", leaseMs: 10_000 })).rejects.toMatchObject({
      code: "unsupported_store_version",
      details: { found: "runtime_schema", supported: "rowan:1" },
      message: expect.stringContaining("recreate"),
    });
    store.close();
    expect(await tableCatalog(filename)).toEqual(["runtime_schema"]);
    expect(await readFile(filename)).toEqual(before);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("SQLite DurableStore rejects legacy runtime_state databases with a recreate error", async () => {
  const directory = await mkdtemp(join(tmpdir(), "rowan-durable-sqlite-"));
  const filename = join(directory, "legacy-state.sqlite");
  try {
    const legacy = new Database(filename, { create: true, readwrite: true, strict: true });
    legacy.run("CREATE TABLE runtime_meta (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL)");
    legacy.run("INSERT INTO runtime_meta (key, value) VALUES ('schema_version', 'rowan.agent.runtime:3')");
    legacy.run("CREATE TABLE runtime_state (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), state_json TEXT NOT NULL)");
    legacy.run("INSERT INTO runtime_state (singleton, state_json) VALUES (1, '{}')");
    legacy.close();
    const before = await readFile(filename);
    const store = new SqliteStore(filename);
    await expect(store.openOwner({ ownerId: "owner-1", leaseMs: 10_000 })).rejects.toMatchObject({
      code: "unsupported_store_version",
      details: { found: "rowan.agent.runtime:3", supported: "rowan:1" },
      message: expect.stringContaining("recreate"),
    });
    store.close();
    expect(await tableCatalog(filename)).toEqual(["runtime_meta", "runtime_state"]);
    expect(await readFile(filename)).toEqual(before);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("SQLite DurableStore rejects unknown and incomplete rowan schemas without mutation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "rowan-durable-sqlite-"));
  try {
    const unknownFile = join(directory, "rowan-2.sqlite");
    const unknown = new Database(unknownFile, { create: true, readwrite: true, strict: true });
    unknown.run("CREATE TABLE runtime_meta (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL)");
    unknown.run("INSERT INTO runtime_meta (key, value) VALUES ('schema', 'rowan:2')");
    unknown.close();
    const unknownStore = new SqliteStore(unknownFile);
    await expect(unknownStore.openOwner({ ownerId: "owner-1", leaseMs: 10_000 })).rejects.toMatchObject({
      code: "unsupported_store_version",
      details: { found: "rowan:2", supported: "rowan:1" },
    });
    unknownStore.close();

    const incompleteFile = join(directory, "incomplete.sqlite");
    const incomplete = new Database(incompleteFile, { create: true, readwrite: true, strict: true });
    incomplete.run("CREATE TABLE runtime_meta (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL)");
    incomplete.run("INSERT INTO runtime_meta (key, value) VALUES ('schema', 'rowan:1')");
    incomplete.close();
    const before = await readFile(incompleteFile);
    const incompleteStore = new SqliteStore(incompleteFile);
    await expect(incompleteStore.openOwner({ ownerId: "owner-1", leaseMs: 10_000 })).rejects.toMatchObject({
      code: "unsupported_store_version",
      details: { supported: "rowan:1" },
      message: expect.stringContaining("recreate"),
    });
    incompleteStore.close();
    expect(await readFile(incompleteFile)).toEqual(before);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("SQLite DurableStore allows one live owner and replays the same Owner ID", async () => {
  const directory = await mkdtemp(join(tmpdir(), "rowan-durable-sqlite-"));
  const filename = join(directory, "owners.sqlite");
  const firstStore = new SqliteStore(filename);
  const secondStore = new SqliteStore(filename);
  try {
    const first = await firstStore.openOwner({ ownerId: "owner-1", leaseMs: 10_000 });
    const replay = await secondStore.openOwner({ ownerId: "owner-1", leaseMs: 10_000 });
    expect(replay.lease).toMatchObject({ token: first.lease.token, epoch: first.lease.epoch, ownerId: "owner-1" });
    await expect(secondStore.openOwner({ ownerId: "owner-2", leaseMs: 10_000 })).rejects.toMatchObject({ code: "runtime_already_owned" });
    await replay.sealAndReleaseOwner();
    await expect(first.listAgents()).rejects.toMatchObject({ code: "runtime_ownership_lost" });
  } finally {
    firstStore.close();
    secondStore.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("SQLite DurableStore lists materialized Events without hydrating aggregate state", async () => {
  const directory = await mkdtemp(join(tmpdir(), "rowan-durable-sqlite-"));
  const filename = join(directory, "events.sqlite");
  const store = new SqliteStore(filename);
  try {
    const owner = await store.openOwner({ ownerId: "owner-events", leaseMs: 10_000 });
    const agent = await owner.createAgentWithConfiguration({ idempotencyKey: "agent-events" });
    await owner.createRun({ agentId: agent.id, input: "hello", idempotencyKey: "run-events" });

    const parse = spyOn(JSON, "parse");
    try {
      const events = await owner.listEvents();
      expect(events.length).toBeGreaterThan(0);
      expect(await owner.listEvents({ after: events[0]!.cursor })).toEqual(events.slice(1));
      expect(parse.mock.calls.some(([value]) =>
        typeof value === "string" && value.includes("\"incarnation\":")
      )).toBeFalse();
      await expect(owner.listEvents({ after: "another-store:0" as never })).rejects.toMatchObject({
        code: "invalid_cursor",
        details: { reason: "wrong_store" },
      });
      const incarnation = String(events[0]!.cursor).split(":")[0]!;
      await expect(owner.listEvents({ after: `${incarnation}:999` as never })).rejects.toMatchObject({
        code: "invalid_cursor",
        details: { reason: "beyond_waterline" },
      });
    } finally {
      parse.mockRestore();
    }
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("SQLite DurableStore appends semantic Events to an owner-only session archive", async () => {
  const directory = await mkdtemp(join(tmpdir(), "rowan-durable-mirror-"));
  const filename = join(directory, "runtime.sqlite");
  const store = new SqliteStore(filename, { archiveEvents: true });
  try {
    const owner = await store.openOwner({ ownerId: "owner-mirror", leaseMs: 10_000 });
    const agent = await owner.createAgentWithConfiguration({ idempotencyKey: "agent-mirror" });
    const run = await owner.createRun({ agentId: agent.id, input: "hello", idempotencyKey: "run-mirror" });
    await owner.claimRun({ runId: run.id, expectedRevision: run.revision, executionId: "exec-mirror" as ExecutionId });
    const sessionPath = join(directory, "context-archives", String(agent.id), "session.jsonl");
    const session = await readFile(sessionPath, "utf8");
    expect(session).toContain('"kind":"rowan_event"');
    expect(session).toContain('"message_committed"');
    expect(session.split("\n").filter(Boolean).length).toBeGreaterThanOrEqual(2);
    await owner.sealAndReleaseOwner();
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("SQLite DurableStore does not archive Events from a rolled-back transaction", async () => {
  const directory = await mkdtemp(join(tmpdir(), "rowan-durable-mirror-rollback-"));
  const filename = join(directory, "runtime.sqlite");
  const store = new SqliteStore(filename, { archiveEvents: true });
  try {
    const owner = await store.openOwner({ ownerId: "owner-mirror-rollback", leaseMs: 10_000 });
    const agent = await owner.createAgentWithConfiguration({ idempotencyKey: "agent-mirror-rollback" });
    const run = await owner.createRun({ agentId: agent.id, input: "hello", idempotencyKey: "run-mirror-rollback" });
    const claim = await owner.claimRun({ runId: run.id, expectedRevision: run.revision });
    const sessionPath = join(directory, "context-archives", String(agent.id), "session.jsonl");
    const before = await readFile(sessionPath, "utf8");
    const database = (store as unknown as { database: Database }).database;
    database.run(
      `CREATE TRIGGER reject_revision_receipt
       BEFORE INSERT ON operation_receipts
       WHEN NEW.operation_key LIKE 'revise_message:%'
       BEGIN SELECT RAISE(ABORT, 'reject revision receipt'); END`,
    );

    await expect(owner.reviseMessage({
      agentId: agent.id,
      messageId: claim.history[0]!.id,
      expectedMessageRevision: 0,
      content: "revised",
      operationId: "rollback",
    })).rejects.toThrow("reject revision receipt");

    expect(await readFile(sessionPath, "utf8")).toBe(before);
    await expect(owner.snapshotRun(run.id)).resolves.toMatchObject({ state: "running" });
    await owner.sealAndReleaseOwner();
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("SQLite DurableStore preserves liveSnapshots and context archive on rolled-back delete", async () => {
  const directory = await mkdtemp(join(tmpdir(), "rowan-durable-delete-rollback-"));
  const filename = join(directory, "runtime.sqlite");
  const store = new SqliteStore(filename, { archiveEvents: true });
  try {
    const owner = await store.openOwner({ ownerId: "owner-delete-rollback", leaseMs: 10_000 });
    const agent = await owner.createAgentWithConfiguration({ idempotencyKey: "agent-delete-rollback" });
    await owner.createRun({ agentId: agent.id, input: "hello", idempotencyKey: "run-delete-rollback" });
    const stream = () => {
      throw new Error("should not be called");
    };
    const putResult = await store.defaultConfigProvider().put({
      agentId: agent.id,
      config: {
        identity: "live-delete-rollback-v1",
        prompt: "Keep live snapshot on rollback.",
        model: { provider: "test", id: "model" },
        stream,
      },
      operationId: "op-live-delete-rollback",
      signal: AbortSignal.timeout(5_000),
    });
    expect(putResult.kind).toBe("stored");
    if (putResult.kind !== "stored") throw new Error("expected stored token");
    const token = putResult.token;

    const sessionPath = join(directory, "context-archives", String(agent.id), "session.jsonl");
    const archiveBefore = await readFile(sessionPath, "utf8");
    const repo = (store as unknown as {
      sqliteRepo: {
        withWrite<T>(fn: () => T): T;
        deleteConfigForAgent(agentId: typeof agent.id): void;
        deleteContextArchive(agentId: typeof agent.id): void;
        resolveConfigSnapshot(agentId: typeof agent.id, configToken: typeof token): { kind: string; config?: { stream?: unknown } };
      };
    }).sqliteRepo;

    expect(() => repo.withWrite(() => {
      repo.deleteConfigForAgent(agent.id);
      repo.deleteContextArchive(agent.id);
      throw new Error("rollback delete");
    })).toThrow("rollback delete");

    const resolved = repo.resolveConfigSnapshot(agent.id, token);
    expect(resolved.kind).toBe("available");
    expect(resolved.config?.stream).toBe(stream);
    expect(await readFile(sessionPath, "utf8")).toBe(archiveBefore);

    await owner.sealAndReleaseOwner();
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("SQLite DurableStore persists domain state and fences expired executions", async () => {
  const directory = await mkdtemp(join(tmpdir(), "rowan-durable-sqlite-"));
  const filename = join(directory, "restart.sqlite");
  const firstStore = new SqliteStore(filename);
  try {
    const first = await firstStore.openOwner({ ownerId: "owner-1", leaseMs: 20 });
    const agent = await first.createAgentWithConfiguration({ idempotencyKey: "agent-1", metadata: { name: "persisted" } });
    await first.updateAgentConfigToken({ agentId: agent.id, token: "cfg-1" as ConfigToken, idempotencyKey: "config-1" });
    const run = await first.createRun({ agentId: agent.id, input: "hello", idempotencyKey: "run-1" });
    const claim = await first.claimRun({
      runId: run.id,
      expectedRevision: 0,
      executionId: "exec-1" as ExecutionId,
    });
    await expect(first.history(agent.id)).resolves.toMatchObject([
      { role: "user", content: "hello" },
    ]);
    await new Promise((resolve) => setTimeout(resolve, 40));

    const secondStore = new SqliteStore(filename);
    try {
      const second = await secondStore.openOwner({ ownerId: "owner-2", leaseMs: 10_000 });
      expect(second.lease.epoch).toBe(first.lease.epoch + 1);
      expect(await second.listAgents()).toHaveLength(1);
      await expect(second.history(agent.id)).resolves.toMatchObject([
        { role: "user", content: "hello" },
      ]);
      expect(await second.snapshotRun(run.id)).toMatchObject({ state: "failed", failure: { code: "runtime_interrupted" } });
      await expect(first.commitOutcome({
        runId: run.id,
        execution: claim.execution,
        expectedRevision: claim.run.revision,
        outcome: { id: "outcome-1" as OutcomeId, message: "late" },
      })).rejects.toMatchObject({ code: "runtime_ownership_lost" });
      await second.sealAndReleaseOwner();
    } finally {
      secondStore.close();
    }
  } finally {
    firstStore.close();
    await rm(directory, { recursive: true, force: true });
  }
});

async function claimRunningRun(filename: string, ownerId: string): Promise<{ runId: RunId; epoch: number }> {
  const store = new SqliteStore(filename);
  const owner = await store.openOwner({ ownerId, leaseMs: 20 });
  const agent = await owner.createAgentWithConfiguration({ idempotencyKey: "agent-1", metadata: { name: "crash" } });
  const run = await owner.createRun({ agentId: agent.id, input: "hello", idempotencyKey: "run-1" });
  const claim = await owner.claimRun({ runId: run.id, expectedRevision: run.revision, executionId: "exec-1" as ExecutionId });
  expect(claim.run.state).toBe("running");
  // Simulate SIGKILL: no seal or release, the handle simply disappears.
  store.close();
  await new Promise((resolve) => setTimeout(resolve, 40));
  return { runId: run.id, epoch: owner.lease.epoch };
}

test("SQLite DurableStore interrupts a crashed owner's running Run on single takeover and persists it", async () => {
  const directory = await mkdtemp(join(tmpdir(), "rowan-durable-sqlite-"));
  const filename = join(directory, "single-takeover.sqlite");
  try {
    const crashed = await claimRunningRun(filename, "owner-a");
    const successor = new SqliteStore(filename);
    const owner = await successor.openOwner({ ownerId: "owner-b", leaseMs: 10_000 });
    await owner.sealAndReleaseOwner();
    successor.close();

    const reopened = new SqliteStore(filename);
    try {
      const next = await reopened.openOwner({ ownerId: "owner-c", leaseMs: 10_000 });
      expect(await next.snapshotRun(crashed.runId)).toMatchObject({ state: "failed", failure: { code: "runtime_interrupted" } });
      await next.sealAndReleaseOwner();
    } finally {
      reopened.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("SQLite DurableStore interrupts a crashed owner's running Run after an intermediate open and release", async () => {
  const directory = await mkdtemp(join(tmpdir(), "rowan-durable-sqlite-"));
  const filename = join(directory, "intermediate-release.sqlite");
  try {
    const crashed = await claimRunningRun(filename, "owner-a");

    const intermediate = new SqliteStore(filename);
    const owner = await intermediate.openOwner({ ownerId: "owner-b", leaseMs: 10_000 });
    await owner.sealAndReleaseOwner();
    intermediate.close();

    const reopened = new SqliteStore(filename);
    try {
      const next = await reopened.openOwner({ ownerId: "owner-c", leaseMs: 10_000 });
      expect(await next.snapshotRun(crashed.runId)).toMatchObject({ state: "failed", failure: { code: "runtime_interrupted" } });
      await next.sealAndReleaseOwner();
    } finally {
      reopened.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("SQLite DurableStore renews an expired lease until another owner claims it", async () => {
  const directory = await mkdtemp(join(tmpdir(), "rowan-durable-sqlite-"));
  const filename = join(directory, "renew-expired.sqlite");
  const store = new SqliteStore(filename);
  try {
    const owner = await store.openOwner({ ownerId: "owner-1", leaseMs: 20 });
    await new Promise((resolve) => setTimeout(resolve, 40));

    const renewed = await owner.renewOwner(10_000);

    expect(renewed).toMatchObject({
      ownerId: "owner-1",
      epoch: owner.lease.epoch,
      token: owner.lease.token,
    });
    await expect(owner.listAgents()).resolves.toEqual([]);
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("SQLite DurableStore assigns terminal message sequence after durable Tool messages", async () => {
  const directory = await mkdtemp(join(tmpdir(), "rowan-durable-sqlite-"));
  const filename = join(directory, "tool-terminal.sqlite");
  const store = new SqliteStore(filename);
  try {
    const owner = await store.openOwner({ ownerId: "owner-tool-terminal", leaseMs: 10_000 });
    const agent = await owner.createAgentWithConfiguration({ idempotencyKey: "agent-tool-terminal" });
    const run = await owner.createRun({ agentId: agent.id, input: "hello", idempotencyKey: "run-tool-terminal" });
    const claim = await owner.claimRun({ runId: run.id, expectedRevision: run.revision, executionId: "exec-tool-terminal" as ExecutionId });
    const reserved = await owner.reserveToolCall({
      runId: run.id,
      execution: claim.execution,
      expectedRevision: claim.run.revision,
      requestMessageId: "assistant-tool-request" as MessageId,
      toolCallId: "tool-terminal" as ToolCallId,
      name: "lookup",
      args: {},
    });
    const started = await owner.startToolCall({
      runId: run.id,
      execution: claim.execution,
      expectedRevision: reserved.run.revision,
      toolCallId: reserved.toolCall.id,
    });
    const completed = await owner.commitToolResult({
      runId: run.id,
      execution: claim.execution,
      expectedRevision: started.run.revision,
      toolCallId: reserved.toolCall.id,
      state: "completed",
      result: { ok: true, content: "done" },
    });

    await owner.commitOutcome({
      runId: run.id,
      execution: claim.execution,
      expectedRevision: completed.run.revision,
      outcome: { id: "outcome-tool-terminal" as OutcomeId, message: "finished" },
      output: {
        id: "assistant-terminal" as MessageId,
        agentId: agent.id,
        runId: run.id,
        role: "assistant",
        content: "finished",
        sequenceWithinRun: 1,
        createdAt: new Date().toISOString(),
      },
    });

    const inputRun = await owner.createRun({ agentId: agent.id, input: "ask", idempotencyKey: "run-tool-input" });
    const inputClaim = await owner.claimRun({ runId: inputRun.id, expectedRevision: inputRun.revision, executionId: "exec-tool-input" as ExecutionId });
    const inputReserved = await owner.reserveToolCall({
      runId: inputRun.id,
      execution: inputClaim.execution,
      expectedRevision: inputClaim.run.revision,
      requestMessageId: "assistant-input-tool-request" as MessageId,
      toolCallId: "tool-input" as ToolCallId,
      name: "lookup",
      args: {},
    });
    const inputStarted = await owner.startToolCall({
      runId: inputRun.id,
      execution: inputClaim.execution,
      expectedRevision: inputReserved.run.revision,
      toolCallId: inputReserved.toolCall.id,
    });
    const inputCompleted = await owner.commitToolResult({
      runId: inputRun.id,
      execution: inputClaim.execution,
      expectedRevision: inputStarted.run.revision,
      toolCallId: inputReserved.toolCall.id,
      state: "completed",
      result: { ok: true, content: "done" },
    });
    await owner.commitInputRequired({
      runId: inputRun.id,
      execution: inputClaim.execution,
      expectedRevision: inputCompleted.run.revision,
      phase: "plan",
      prompt: {
        id: "assistant-input-required" as MessageId,
        agentId: agent.id,
        runId: inputRun.id,
        role: "assistant",
        content: "Continue?",
        sequenceWithinRun: 1,
        createdAt: new Date().toISOString(),
      },
      checkpoint: {
        codec: "rowan.agent.execution",
        version: 1,
        mode: "phase",
        state: {
          currentPhase: "plan",
          attempt: 1,
          metrics: { iterations: 1, phaseTransitions: [], compactionCount: 0, retryCount: 0, startedAt: new Date().toISOString(), startedAtMs: 0 },
        },
      },
    });
    const promptMessage = (await owner.contextMessages(agent.id)).find((m) => m.id === "assistant-input-required");
    expect(promptMessage?.sequenceWithinRun).toBe(3);

    const database = new Database(filename, { readwrite: true, strict: true });
    try {
      expect(database.query("SELECT sequence_within_run AS sequence FROM messages WHERE run_id = ? ORDER BY sequence").all(run.id))
        .toEqual([{ sequence: 0 }, { sequence: 1 }, { sequence: 2 }, { sequence: 3 }]);
      expect(database.query("SELECT sequence_within_run AS sequence FROM messages WHERE run_id = ? ORDER BY sequence").all(inputRun.id))
        .toEqual([{ sequence: 0 }, { sequence: 1 }, { sequence: 2 }, { sequence: 3 }]);
    } finally {
      database.close();
    }
    await owner.sealAndReleaseOwner();
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("SqliteStore persists entryPhases and round-trips across store reopen", async () => {
  const directory = await mkdtemp(join(tmpdir(), "rowan-sqlite-entry-phases-"));
  const filename = join(directory, "runtime.sqlite");
  try {
    const store1 = new SqliteStore(filename);
    let runId: string;
    const entryPhases = [
      { phase: "review", payload: { depth: 2 } },
      { phase: "plan" },
    ];
    try {
      const owner1 = await store1.openOwner({ ownerId: "owner-1", leaseMs: 10_000 });
      const agent = await owner1.createAgentWithConfiguration({ idempotencyKey: "agent-sqlite-fanout" });

      const run = await owner1.createRun({
        agentId: agent.id,
        input: "fan out work",
        entryPhases,
        idempotencyKey: "run-sqlite-fanout",
      });
      runId = run.id;
      expect(run.entryPhases).toEqual(entryPhases);

      const snap1 = await owner1.snapshotRun(run.id);
      expect(snap1.entryPhases).toEqual(entryPhases);

      await owner1.sealAndReleaseOwner();
    } finally {
      store1.close();
    }

    const store2 = new SqliteStore(filename);
    try {
      const owner2 = await store2.openOwner({ ownerId: "owner-2", leaseMs: 10_000 });
      const snap2 = await owner2.snapshotRun(runId as never);
      expect(snap2.entryPhases).toEqual(entryPhases);
      await owner2.sealAndReleaseOwner();
    } finally {
      store2.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("SQLite DurableStore read operations observe SQLite rows directly", async () => {
  const directory = await mkdtemp(join(tmpdir(), "rowan-durable-sqlite-"));
  const filename = join(directory, "read-cache.sqlite");
  const store = new SqliteStore(filename);
  try {
    const owner = await store.openOwner({ ownerId: "owner-1", leaseMs: 10_000 });
    const agent = await owner.createAgentWithConfiguration({ idempotencyKey: "agent-1" });
    const run = await owner.createRun({ agentId: agent.id, input: "hello", idempotencyKey: "run-1" });

    const database = (store as any).database as Database;
    const createdAt = new Date().toISOString();
    database.run(
      `INSERT INTO messages (
         id, agent_id, run_id, sequence_within_run, role, payload_json, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        "msg-direct",
        agent.id,
        run.id,
        0,
        "assistant",
        JSON.stringify({
          id: "msg-direct",
          agentId: agent.id,
          runId: run.id,
          role: "assistant",
          content: "direct",
          sequenceWithinRun: 0,
          createdAt,
        }),
        createdAt,
      ],
    );

    expect((await owner.snapshotRun(run.id)).messageCount).toBe(1);
    expect((await owner.history(agent.id)).map((message) => message.id)).toContain("msg-direct" as MessageId);
    expect((await owner.contextMessages(agent.id)).map((message) => message.id)).toContain("msg-direct" as MessageId);
    expect((await owner.contextStatus(agent.id, 8000)).tokens).toBeGreaterThan(0);

    await owner.sealAndReleaseOwner();
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("SQLite DurableStore incremental persist survives reopen with identical exported state", async () => {
  const directory = await mkdtemp(join(tmpdir(), "rowan-durable-sqlite-"));
  const filename = join(directory, "reopen-parity.sqlite");
  const store1 = new SqliteStore(filename);
  let exportedBefore: any;
  try {
    const owner1 = await store1.openOwner({ ownerId: "owner-1", leaseMs: 10_000 });
    const agent = await owner1.createAgentWithConfiguration({ idempotencyKey: "agent-reopen" });
    const run = await owner1.createRun({
      agentId: agent.id,
      input: "test input",
      idempotencyKey: "run-reopen",
    });
    const claim = await owner1.claimRun({ runId: run.id, expectedRevision: run.revision });
    const reserved = await owner1.reserveToolCall({
      runId: run.id,
      execution: claim.execution,
      expectedRevision: claim.run.revision,
      requestMessageId: "msg-tool-req" as MessageId,
      toolCallId: "tool-call-1" as ToolCallId,
      name: "calculator",
      args: { a: 1, b: 2 },
    });
    const started = await owner1.startToolCall({
      runId: run.id,
      execution: claim.execution,
      expectedRevision: reserved.run.revision,
      toolCallId: reserved.toolCall.id,
    });
    const completed = await owner1.commitToolResult({
      runId: run.id,
      execution: claim.execution,
      expectedRevision: started.run.revision,
      toolCallId: reserved.toolCall.id,
      result: { ok: true, content: { answer: 3 } },
      state: "completed",
    });
    await owner1.commitOutcome({
      runId: run.id,
      execution: claim.execution,
      expectedRevision: completed.run.revision,
      outcome: { id: "out-1" as OutcomeId, message: "done" },
    });
    const consumer = await owner1.openConsumer("c-1");
    await owner1.advanceConsumerCheckpoint({
      consumerId: "c-1",
      cursor: consumer.waterline,
    });

    exportedBefore = store1.exportState();
    await owner1.sealAndReleaseOwner();
  } finally {
    store1.close();
  }

  const store2 = new SqliteStore(filename);
  try {
    const owner2 = await store2.openOwner({ ownerId: "owner-2", leaseMs: 10_000 });
    const exportedAfter = store2.exportState();

    expect(exportedAfter.agents.length).toBe(exportedBefore.agents.length);
    expect(exportedAfter.runs.length).toBe(exportedBefore.runs.length);
    expect(exportedAfter.messages.length).toBe(exportedBefore.messages.length);
    expect(exportedAfter.toolCalls.length).toBe(exportedBefore.toolCalls.length);
    expect(exportedAfter.events.length).toBe(exportedBefore.events.length);
    expect(exportedAfter.consumerCheckpoints).toEqual(exportedBefore.consumerCheckpoints);

    expect(exportedAfter.agents).toEqual(exportedBefore.agents);
    expect(exportedAfter.runs).toEqual(exportedBefore.runs);
    expect(exportedAfter.messages).toEqual(exportedBefore.messages);
    expect(exportedAfter.toolCalls).toEqual(exportedBefore.toolCalls);
    expect(exportedAfter.events).toEqual(exportedBefore.events);

    await owner2.sealAndReleaseOwner();
  } finally {
    store2.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("SQLite DurableStore failed write leaves no in-memory divergence from disk", async () => {
  const directory = await mkdtemp(join(tmpdir(), "rowan-durable-sqlite-"));
  const filename = join(directory, "failed-write.sqlite");
  const store = new SqliteStore(filename);
  try {
    const owner = await store.openOwner({ ownerId: "owner-1", leaseMs: 10_000 });
    const agent = await owner.createAgentWithConfiguration({ idempotencyKey: "agent-fail" });
    const run = await owner.createRun({ agentId: agent.id, input: "ok", idempotencyKey: "run-fail" });

    const claim = await owner.claimRun({ runId: run.id, expectedRevision: run.revision });
    await expect(
      owner.commitOutcome({
        runId: run.id,
        execution: claim.execution,
        expectedRevision: 9999,
        outcome: { id: "out-bad" as OutcomeId, message: "bad" },
      }),
    ).rejects.toThrow();

    const snap = await owner.snapshotRun(run.id);
    expect(snap.state).toBe("running");
    expect(snap.revision).toBe(claim.run.revision);

    await owner.sealAndReleaseOwner();
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("SQLite DurableStore drops operation receipts for terminal runs and compacts on openOwner", async () => {
  const directory = await mkdtemp(join(tmpdir(), "rowan-durable-sqlite-"));
  const filename = join(directory, "terminal-receipts.sqlite");
  const store1 = new SqliteStore(filename);
  try {
    const owner1 = await store1.openOwner({ ownerId: "owner-1", leaseMs: 10_000 });
    const agent = await owner1.createAgentWithConfiguration({ idempotencyKey: "agent-term" });
    const run1 = await owner1.createRun({ agentId: agent.id, input: "run1", idempotencyKey: "run-term-1" });
    const claim1 = await owner1.claimRun({ runId: run1.id, expectedRevision: run1.revision });
    const reserved1 = await owner1.reserveToolCall({
      runId: run1.id,
      execution: claim1.execution,
      expectedRevision: claim1.run.revision,
      requestMessageId: "msg-term-req" as MessageId,
      toolCallId: "tool-term-1" as ToolCallId,
      name: "search",
      args: { q: "term" },
    });
    const started1 = await owner1.startToolCall({
      runId: run1.id,
      execution: claim1.execution,
      expectedRevision: reserved1.run.revision,
      toolCallId: reserved1.toolCall.id,
    });
    const completed1 = await owner1.commitToolResult({
      runId: run1.id,
      execution: claim1.execution,
      expectedRevision: started1.run.revision,
      toolCallId: reserved1.toolCall.id,
      result: { ok: true, content: "ok" },
      state: "completed",
    });

    let exported = store1.exportState();
    expect(exported.operationReceipts.length).toBeGreaterThan(0);

    // Complete run 1 -> terminal state drops operation receipts
    await owner1.commitOutcome({
      runId: run1.id,
      execution: claim1.execution,
      expectedRevision: completed1.run.revision,
      outcome: { id: "out-done" as OutcomeId, message: "done" },
    });

    exported = store1.exportState();
    const run1Receipts = exported.operationReceipts.filter(([key]) => key.includes(run1.id));
    expect(run1Receipts.length).toBe(0);

    // Artificially insert terminal Run receipts left behind by a crashed process.
    const db = (store1 as any).database as Database;
    for (let i = 0; i < 20; i++) {
      db.run(
        "INSERT INTO operation_receipts (operation_key, payload_json, result_json) VALUES (?, ?, ?)",
        [`tool_commit:${run1.id}:extra_${i}`, JSON.stringify([run1.id, i]), JSON.stringify({ cached: true })],
      );
    }
    const countBeforeCompaction = (db.query("SELECT count(*) as count FROM operation_receipts").get() as any).count;
    expect(countBeforeCompaction).toBeGreaterThanOrEqual(20);

    await owner1.sealAndReleaseOwner();
  } finally {
    store1.close();
  }

  // Reopen with store2: openOwner must run compactTerminalReceipts and purge terminal receipts
  const store2 = new SqliteStore(filename);
  try {
    const owner2 = await store2.openOwner({ ownerId: "owner-2", leaseMs: 10_000 });
    const db2 = (store2 as any).database as Database;
    const countAfterCompaction = (db2.query("SELECT count(*) as count FROM operation_receipts").get() as any).count;
    expect(countAfterCompaction).toBe(0);

    await owner2.sealAndReleaseOwner();
  } finally {
    store2.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("SQLite DurableStore drops revise_message receipts for replacement runs after reopen", async () => {
  const directory = await mkdtemp(join(tmpdir(), "rowan-revision-receipt-reopen-"));
  const filename = join(directory, "revision.sqlite");
  const operationId = "restart-cleanup";
  const configToken = "revision-receipt-config" as ConfigToken;
  let operationKey = "";
  let replacementRunId = "" as RunId;
  const firstStore = new SqliteStore(filename);
  try {
    const owner = await firstStore.openOwner({ ownerId: "revision-receipt-1", leaseMs: 10_000 });
    const agent = await owner.createAgentWithConfiguration({
      idempotencyKey: "agent-revision-receipt",
      configToken,
      configIdentity: "revision-receipt-config",
    });
    operationKey = `revise_message:${agent.id}:${operationId}`;
    const run = await owner.createRun({
      agentId: agent.id,
      input: "before",
      idempotencyKey: "run-revision-receipt",
    });
    const claim = await owner.claimRun({
      runId: run.id,
      expectedRevision: run.revision,
      configToken,
    });
    const revised = await owner.reviseMessage({
      agentId: agent.id,
      messageId: claim.history[0]!.id,
      expectedMessageRevision: 0,
      content: "after",
      operationId,
    });
    replacementRunId = revised.replacementRun.id;

    const database = (firstStore as unknown as { database: Database }).database;
    expect(database.query(
      "SELECT operation_key FROM operation_receipts WHERE operation_key = ?",
    ).get(operationKey)).toBeTruthy();
    await owner.sealAndReleaseOwner();
  } finally {
    firstStore.close();
  }

  const secondStore = new SqliteStore(filename);
  try {
    const owner = await secondStore.openOwner({ ownerId: "revision-receipt-2", leaseMs: 10_000 });
    const database = (secondStore as unknown as { database: Database }).database;
    expect(database.query(
      "SELECT operation_key FROM operation_receipts WHERE operation_key = ?",
    ).get(operationKey)).toBeTruthy();

    const replacement = await owner.snapshotRun(replacementRunId);
    const claim = await owner.claimRun({
      runId: replacementRunId,
      expectedRevision: replacement.revision,
      configToken,
    });
    await owner.commitOutcome({
      runId: replacementRunId,
      execution: claim.execution,
      expectedRevision: claim.run.revision,
      outcome: { id: "revision-receipt-outcome" as OutcomeId, message: "done" },
    });
    expect(database.query(
      "SELECT operation_key FROM operation_receipts WHERE operation_key = ?",
    ).get(operationKey)).toBeNull();
    await owner.sealAndReleaseOwner();
  } finally {
    secondStore.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("SQLite DurableStore allows idempotent replay of live-run receipts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "rowan-durable-sqlite-"));
  const filename = join(directory, "replay-receipt.sqlite");
  const store = new SqliteStore(filename);
  try {
    const owner = await store.openOwner({ ownerId: "owner-1", leaseMs: 10_000 });
    const agent = await owner.createAgentWithConfiguration({ idempotencyKey: "agent-replay" });
    const run = await owner.createRun({ agentId: agent.id, input: "replay test", idempotencyKey: "run-replay" });
    const claim = await owner.claimRun({ runId: run.id, expectedRevision: run.revision });

    const reserved = await owner.reserveToolCall({
      runId: run.id,
      execution: claim.execution,
      expectedRevision: claim.run.revision,
      requestMessageId: "msg-replay-req" as MessageId,
      toolCallId: "tool-replay-1" as ToolCallId,
      name: "read_file",
      args: { path: "foo.txt" },
    });
    const started = await owner.startToolCall({
      runId: run.id,
      execution: claim.execution,
      expectedRevision: reserved.run.revision,
      toolCallId: reserved.toolCall.id,
    });

    const commit1 = await owner.commitToolResult({
      runId: run.id,
      execution: claim.execution,
      expectedRevision: started.run.revision,
      toolCallId: reserved.toolCall.id,
      result: { ok: true, content: "bar" },
      state: "completed",
    });

    const commit2 = await owner.commitToolResult({
      runId: run.id,
      execution: claim.execution,
      expectedRevision: started.run.revision,
      toolCallId: reserved.toolCall.id,
      result: { ok: true, content: "bar" },
      state: "completed",
    });

    expect(commit2).toEqual(commit1);

    await owner.sealAndReleaseOwner();
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("SQLite DurableStore benchmark fixture with 500 receipts and 800 events achieves snapshotRun < 5ms", async () => {
  const directory = await mkdtemp(join(tmpdir(), "rowan-durable-sqlite-"));
  const filename = join(directory, "benchmark-fixture.sqlite");
  const store = new SqliteStore(filename);
  try {
    const owner = await store.openOwner({ ownerId: "owner-bm", leaseMs: 60_000 });
    const agent = await owner.createAgentWithConfiguration({ idempotencyKey: "agent-bm" });
    const run = await owner.createRun({ agentId: agent.id, input: "bench", idempotencyKey: "run-bm" });

    const db = (store as any).database as Database;
    const incarnation = store.exportState().incarnation;
    db.run("BEGIN IMMEDIATE");
    for (let i = 0; i < 800; i++) {
      db.run(
        "INSERT INTO run_events (id, run_id, payload_json, created_at) VALUES (?, ?, ?, ?)",
        [
          `evt_${i}`,
          run.id,
          JSON.stringify({
            id: `evt_${i}`,
            schemaVersion: 1,
            cursor: `${incarnation}:${i + 1}`,
            durability: "durable",
            runId: run.id,
            agentId: agent.id,
            runRevision: 0,
            kind: "run_state_changed",
            from: "queued",
            to: "queued",
            metadata: { step: i, payload: "x".repeat(200) },
            createdAt: new Date().toISOString(),
          }),
          new Date().toISOString(),
        ],
      );
    }
    for (let i = 0; i < 500; i++) {
      db.run(
        "INSERT INTO operation_receipts (operation_key, payload_json, result_json) VALUES (?, ?, ?)",
        [
          `tool_commit:${run.id}:call_${i}`,
          JSON.stringify([run.id, `call_${i}`, "res"]),
          JSON.stringify({ result: { output: "ok", blob: "y".repeat(500) } }),
        ],
      );
    }
    db.run("COMMIT");

    // Warmup
    const firstSnap = await owner.snapshotRun(run.id);
    expect(firstSnap.runId).toBe(run.id);

    // Measure snapshotRun latency across 50 iterations
    const iterations = 50;
    const start = performance.now();
    for (let i = 0; i < iterations; i++) {
      await owner.snapshotRun(run.id);
    }
    const totalMs = performance.now() - start;
    const avgMs = totalMs / iterations;

    expect(avgMs).toBeLessThan(5);

    await owner.sealAndReleaseOwner();
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

