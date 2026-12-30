import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { StreamFn } from "@rowan-agent/models";
import { AgentRuntime, InMemoryConfigProvider, InMemoryStore, SqliteStore } from "../../src/runtime/index";
import { ConfigCommandService } from "../../src/runtime/config-commands";
import { resolveConfigurationSnapshot, type AgentConfiguration } from "../../src/runtime/configuration-snapshot";
import { ResourceRegistry } from "../../src/runtime/resource-registry";
import type { AgentId } from "../../src/runtime-events";
import { EMPTY_VIEW, configuration, seedResources, testDefinition } from "../fixtures/configuration";
import { stopResponse } from "./route-test-utils";

function config(identity: string, stream?: StreamFn): AgentConfiguration {
  return configuration({
    identity,
    definition: "test",
    view: EMPTY_VIEW,
    model: { provider: "test", id: "model" },
    ...(stream === undefined ? {} : { stream }),
  });
}

test("ensureSnapshotForDigest refreshes stale cached token after provider eviction", async () => {
  const store = new InMemoryStore();
  const provider = new InMemoryConfigProvider();
  const owner = await store.openOwner({ ownerId: "stale-cache-test", leaseMs: 10_000 });
  try {
    const registry = new ResourceRegistry();
    await registry.load({
      kind: "agent",
      sourceId: "test-source",
      values: [testDefinition()],
    });
    const commands = new ConfigCommandService(owner, provider, String(owner.lease.token).split(":")[0]!);
    const agentConfig = configuration({
      identity: "stale-cache-v1",
      definition: "test",
      view: { agents: ["test-source"], tools: [], skills: [], phases: [] },
      model: { provider: "test", id: "model" },
    });
    const agentId = await commands.createAgent({
      config: agentConfig,
      idempotencyKey: "stale-cache-agent",
    });
    const agent = (await owner.listAgents()).find((candidate) => candidate.id === agentId)!;
    const snapshot = resolveConfigurationSnapshot(registry, agentConfig);

    const firstToken = await commands.ensureSnapshotForDigest({
      agent,
      config: snapshot,
      operationId: "snapshot-op-1",
    });

    // Simulate provider eviction of the previously cached token.
    await provider.delete({ agentId, signal: new AbortController().signal });

    const secondToken = await commands.ensureSnapshotForDigest({
      agent,
      config: snapshot,
      operationId: "snapshot-op-2",
    });
    expect(secondToken).not.toBe(firstToken);
    await expect(provider.resolve({
      agentId,
      token: secondToken,
      signal: new AbortController().signal,
    })).resolves.toMatchObject({ kind: "available", config: { identity: "stale-cache-v1" } });
  } finally {
    await owner.sealAndReleaseOwner();
  }
});

test("InMemoryStore atomically creates configured agents and deletes their configuration rows", async () => {
  await verifyInternalConfigurationLifecycle(new InMemoryStore());
});

test("SqliteStore atomically creates configured agents and deletes their configuration rows", async () => {
  const directory = await mkdtemp(join(tmpdir(), "rowan-sqlite-config-"));
  const filename = join(directory, "store.sqlite");
  const store = new SqliteStore(filename);
  const database = new Database(filename);
  try {
    await verifyInternalConfigurationLifecycle(store, (table, agentId) => {
      const row = database.query(`SELECT COUNT(*) AS count FROM ${table} WHERE agent_id = ?`).get(agentId) as { count: number };
      return row.count;
    });
  } finally {
    database.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("InMemoryStore reuses the configuration token for unchanged resources across runtime restarts", async () => {
  await verifyRunSnapshotDeduplication(new InMemoryStore());
});

test("SqliteStore does not add duplicate snapshots for unchanged resources across runtime restarts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "rowan-sqlite-snapshot-dedup-"));
  const filename = join(directory, "store.sqlite");
  const store = new SqliteStore(filename);
  const database = new Database(filename);
  try {
    await verifyRunSnapshotDeduplication(store, (agentId) => {
      const row = database.query("SELECT COUNT(*) AS count FROM config_snapshots WHERE agent_id = ?").get(agentId) as { count: number };
      return row.count;
    });
  } finally {
    database.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("AgentRuntime creates and runs agents through an external ConfigProvider", async () => {
  const directory = await mkdtemp(join(tmpdir(), "rowan-external-config-"));
  const stores = [
    new InMemoryStore(),
    new SqliteStore(join(directory, "external.sqlite")),
  ];
  try {
    for (const store of stores) {
      const runtime = await AgentRuntime.init({
        store,
        configs: new InMemoryConfigProvider(),
        concurrency: 1,
      });
      const stream: StreamFn = async function* () {
        yield { type: "text_delta", text: "external config loaded", partial: { role: "assistant", contentBlocks: [{ type: "text", text: "external config loaded" }] } };
        yield { type: "done", response: stopResponse("external config loaded") };
      };
      try {
        const view = await seedResources(runtime, { agents: [testDefinition()] });
        const agentConfig = configuration({
          identity: "external-provider-v1",
          definition: "test",
          view,
          model: { provider: "test", id: "model" },
          stream,
        });
        const agentId = await runtime.createAgent(agentConfig, { idempotencyKey: "external-provider-agent" });
        expect(await runtime.createAgent(agentConfig, { idempotencyKey: "external-provider-agent" })).toBe(agentId);
        const run = await runtime.start(agentId, "hello", { idempotencyKey: "external-provider-run" });
        await expect(run.wait()).resolves.toMatchObject({ type: "completed" });
      } finally {
        await runtime.close();
        if (store instanceof SqliteStore) store.close();
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

async function verifyInternalConfigurationLifecycle(
  store: InMemoryStore | SqliteStore,
  countRows?: (table: "config_snapshots" | "config_operations", agentId: string) => number,
): Promise<void> {
  const owner = await store.openOwner({ ownerId: "configuration-lifecycle", leaseMs: 10_000 });
  const provider = store.defaultConfigProvider();
  const operationId = "reusable-configuration-operation";
  try {
    await expect(owner.createAgentWithConfiguration({
      idempotencyKey: "invalid-history-seed",
      configuration: config("invalid-seed"),
      configOperationId: operationId,
      historySeed: [{}] as never,
    })).rejects.toThrow();
    expect(await owner.listAgents()).toHaveLength(0);

    const created = await owner.createAgentWithConfiguration({
      idempotencyKey: "configured-agent",
      configuration: config("internal-v1"),
      configOperationId: operationId,
    });
    const replay = await owner.createAgentWithConfiguration({
      idempotencyKey: "configured-agent",
      configuration: config("internal-v1"),
      configOperationId: operationId,
    });
    expect(replay.id).toBe(created.id);
    expect(replay.currentConfigToken).toBe(created.currentConfigToken);
    expect(created.currentConfigToken).toBeDefined();
    if (countRows) {
      expect(countRows("config_snapshots", created.id)).toBe(1);
      expect(countRows("config_operations", created.id)).toBe(1);
    }

    const token = created.currentConfigToken!;
    await expect(provider.resolve({
      agentId: created.id,
      token,
      signal: new AbortController().signal,
    })).resolves.toMatchObject({ kind: "available", config: { identity: "internal-v1" } });

    await owner.deleteAgent({
      agentId: created.id,
      expectedRunIds: [],
      confirmation: "agent-delete-v1",
    });
    await expect(provider.resolve({
      agentId: created.id,
      token,
      signal: new AbortController().signal,
    })).resolves.toMatchObject({ kind: "unavailable" });
    if (countRows) {
      expect(countRows("config_snapshots", created.id)).toBe(0);
      expect(countRows("config_operations", created.id)).toBe(0);
    }

    const replacement = await owner.createAgentWithConfiguration({
      idempotencyKey: "replacement-agent",
      configuration: config("internal-v2"),
      configOperationId: operationId,
    });
    expect(replacement.currentConfigIdentity).toBe("internal-v2");
  } finally {
    await owner.sealAndReleaseOwner();
  }
}

async function verifyRunSnapshotDeduplication(
  store: InMemoryStore | SqliteStore,
  countSnapshots?: (agentId: AgentId) => number,
): Promise<void> {
  const provider = store.defaultConfigProvider();
  const storedTokens: string[] = [];
  const originalPut = provider.put.bind(provider);
  provider.put = async (input) => {
    const result = await originalPut(input);
    if (result.kind === "stored") storedTokens.push(result.token);
    return result;
  };
  const definition = testDefinition();
  const stream: StreamFn = async function* () {
    yield { type: "text_delta", text: "stable response", partial: { role: "assistant", contentBlocks: [{ type: "text", text: "stable response" }] } };
    yield { type: "done", response: stopResponse("stable response") };
  };
  const resolveModelStream = () => ({
    kind: "available" as const,
    model: { provider: "test", id: "model" },
    stream,
  });

  const firstRuntime = await AgentRuntime.init({ store, concurrency: 1, resolveModelStream });
  let agentId: AgentId;
  let firstSnapshotCount: number | undefined;
  let firstSnapshotToken: string | undefined;
  try {
    const view = await seedResources(firstRuntime, { agents: [definition] });
    const created = await firstRuntime.createAgent(configuration({
      identity: "stable-resource-configuration",
      definition: "test",
      view,
      model: { provider: "test", id: "model" },
    }), { idempotencyKey: "stable-resource-agent" });
    agentId = created;
    const run = await firstRuntime.start(created, "first run", { idempotencyKey: "stable-resource-run-1" });
    await expect(run.wait()).resolves.toMatchObject({ type: "completed" });
    firstSnapshotToken = storedTokens.at(-1);
    firstSnapshotCount = countSnapshots?.(created);
  } finally {
    await firstRuntime.close();
  }

  const putsBeforeSecondRun = storedTokens.length;
  const secondRuntime = await AgentRuntime.init({ store, concurrency: 1, resolveModelStream });
  try {
    await seedResources(secondRuntime, { agents: [definition] });
    const run = await secondRuntime.start(agentId!, "second run", { idempotencyKey: "stable-resource-run-2" });
    await expect(run.wait()).resolves.toMatchObject({ type: "completed" });
    expect(storedTokens.length - putsBeforeSecondRun).toBeLessThanOrEqual(1);
    expect(storedTokens.at(-1)).toBe(firstSnapshotToken);
    if (countSnapshots) {
      expect(firstSnapshotCount).toBeDefined();
      expect(countSnapshots(agentId!)).toBe(firstSnapshotCount!);
    }
  } finally {
    await secondRuntime.close();
  }
}
