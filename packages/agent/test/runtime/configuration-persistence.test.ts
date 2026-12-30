import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { StreamFn } from "@rowan-agent/models";
import { AgentRuntime, InMemoryConfigProvider, InMemoryStore, SqliteStore } from "../../src/runtime/index";
import { ConfigCommandService } from "../../src/runtime/config-commands";
import { resolveConfigurationSnapshot, type AgentConfiguration } from "../../src/runtime/configuration-snapshot";
import type { Tool } from "../../src/runtime/contracts";
import { ResourceRegistry } from "../../src/runtime/resource-registry";
import type { Phase } from "../../src/harness/phases/types";
import { loadExtensionFromFactory } from "../../src/extensions/loader";
import type { AgentId, RunId } from "../../src/runtime-events";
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
        const run = await runtime.run(agentId, "hello", { idempotencyKey: "external-provider-run" });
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

test("SqliteStore rehydrates tool.execute across cold restart including input_required tool-approval resume", async () => {
  const directory = await mkdtemp(join(tmpdir(), "rowan-sqlite-tool-rehydrate-"));
  const filename = join(directory, "store.sqlite");
  const executedValues: string[] = [];

  const makeEchoTool = (): Tool => ({
    name: "echo_tool",
    description: "Echo a value.",
    parameters: {
      type: "object",
      properties: { value: { type: "string" } },
      required: ["value"],
    },
    async execute(args) {
      const value = String((args as { value?: unknown }).value ?? "");
      executedValues.push(value);
      return { content: [{ type: "text", text: `echo:${value}` }], details: {} };
    },
  });

  const makeApprovalExtension = (requireApproval: boolean) => loadExtensionFromFactory((api) => {
    api.hooks.on("before_tool_call", (event) => {
      if (event.tool.name !== "echo_tool") return { allow: true };
      if (!requireApproval || event.answer !== undefined) {
        return { allow: true };
      }
      return {
        interaction: {
          kind: "confirmation",
          prompt: "Allow echo_tool?",
        },
      };
    });
  }, process.cwd(), "<approval-extension>");

  const makeStream = (triggerToolCall: boolean): StreamFn => {
    let calls = 0;
    return async function* (request) {
      calls++;
      if (triggerToolCall && calls === 1) {
        const id = "tc-1";
        const args = JSON.stringify({ value: "after-restart" });
        const partial = {
          role: "assistant" as const,
          contentBlocks: [{ type: "tool_call" as const, id, name: "echo_tool", args }],
        };
        yield { type: "tool_call_start", id, name: "echo_tool", partial };
        yield { type: "tool_call_delta", id, arguments: args, partial };
        yield { type: "tool_call_end", id, name: "echo_tool", arguments: args, partial };
        yield { type: "done" };
        return;
      }
      const toolOutput = request.messages
        .flatMap((message) => Array.isArray(message.content) ? message.content : [])
        .filter((block) => block.type === "tool_result")
        .map((block) => typeof block.content === "string" ? block.content : JSON.stringify(block.content))
        .join("|");
      const reply = toolOutput || "done";
      yield { type: "text_delta", text: reply, partial: { role: "assistant", contentBlocks: [{ type: "text", text: reply }] } };
      yield { type: "done", response: stopResponse(reply) };
    };
  };

  let agentId!: AgentId;
  let runId!: RunId;
  let interactionId!: string;
  let firstStore: SqliteStore | undefined;
  let firstRuntime: AgentRuntime | undefined;
  try {
    firstStore = new SqliteStore(filename);
    firstRuntime = await AgentRuntime.init({
      store: firstStore,
      concurrency: 1,
      resolveModelStream: () => ({
        kind: "available",
        model: { provider: "test", id: "model" },
        stream: makeStream(true),
      }),
      bootstrap: async (registry) => {
        await registry.loadExtensions([makeApprovalExtension(true)]);
      },
    });
    await firstRuntime.load({ kind: "tool", sourceId: "custom-tools", values: [makeEchoTool()] });
    const snapshot = firstRuntime.resolveConfiguration({
      identity: "cold-restart-tool-v1",
      prompt: "Call echo_tool.",
      tools: ["echo_tool"],
      resourceView: { tools: ["custom-tools"] },
      model: { provider: "test", id: "model" },
    });
    agentId = await firstRuntime.createAgent(snapshot, { idempotencyKey: "cold-restart-tool-agent" });
    const run = await firstRuntime.run(agentId, "run echo", { idempotencyKey: "cold-restart-tool-run-1" });
    const boundary = await run.wait();
    expect(boundary).toMatchObject({ type: "input_required" });
    if (boundary.type !== "input_required") return;
    runId = run.id;
    interactionId = boundary.interactions[0]!.id;
  } finally {
    await firstRuntime?.close();
    firstStore?.close();
  }

  let secondStore: SqliteStore | undefined;
  let secondRuntime: AgentRuntime | undefined;
  try {
    secondStore = new SqliteStore(filename);
    secondRuntime = await AgentRuntime.init({
      store: secondStore,
      concurrency: 1,
      resolveModelStream: () => ({
        kind: "available",
        model: { provider: "test", id: "model" },
        stream: makeStream(false),
      }),
      bootstrap: async (registry) => {
        await registry.loadExtensions([makeApprovalExtension(false)]);
      },
    });
    await secondRuntime.load({ kind: "tool", sourceId: "custom-tools", values: [makeEchoTool()] });

    const resumed = secondRuntime.getRun(runId);
    await resumed.respondInteraction({ interactionId, input: "yes" });
    const completed = await resumed.wait();
    expect(completed.type).toBe("completed");
    expect(executedValues).toEqual(["after-restart"]);
  } finally {
    await secondRuntime?.close();
    secondStore?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("SqliteStore rehydrates phase.run across cold restart", async () => {
  const directory = await mkdtemp(join(tmpdir(), "rowan-sqlite-phase-rehydrate-"));
  const filename = join(directory, "store.sqlite");
  const executedPhases: string[] = [];

  const makePhase = (): Phase => ({
    name: "custom_phase",
    description: "Custom phase that runs after restart.",
    filePath: "",
    baseDir: "",
    content: "Complete with custom phase.",
    async run(ctx) {
      executedPhases.push(ctx.state.current);
      return { message: "phase-ok", route: "stop" };
    },
  });

  const stream: StreamFn = async function* () {
    yield { type: "text_delta", text: "phase-ok", partial: { role: "assistant", contentBlocks: [{ type: "text", text: "phase-ok" }] } };
    yield { type: "done", response: stopResponse("phase-ok") };
  };

  let agentId!: AgentId;
  let firstStore: SqliteStore | undefined;
  let firstRuntime: AgentRuntime | undefined;
  try {
    firstStore = new SqliteStore(filename);
    firstRuntime = await AgentRuntime.init({
      store: firstStore,
      concurrency: 1,
      resolveModelStream: () => ({
        kind: "available",
        model: { provider: "test", id: "model" },
        stream,
      }),
    });
    await firstRuntime.load({ kind: "phase", sourceId: "custom-phases", values: [makePhase()] });
    const snapshot = firstRuntime.resolveConfiguration({
      identity: "cold-restart-phase-v1",
      prompt: "Use custom phase.",
      phases: { entryPhaseId: "custom_phase", phaseIds: ["custom_phase"] },
      resourceView: { phases: ["custom-phases"] },
      model: { provider: "test", id: "model" },
    });
    agentId = await firstRuntime.createAgent(snapshot, { idempotencyKey: "cold-restart-phase-agent" });
  } finally {
    await firstRuntime?.close();
    firstStore?.close();
  }

  let secondStore: SqliteStore | undefined;
  let secondRuntime: AgentRuntime | undefined;
  try {
    secondStore = new SqliteStore(filename);
    secondRuntime = await AgentRuntime.init({
      store: secondStore,
      concurrency: 1,
      resolveModelStream: () => ({
        kind: "available",
        model: { provider: "test", id: "model" },
        stream,
      }),
    });
    await secondRuntime.load({ kind: "phase", sourceId: "custom-phases", values: [makePhase()] });

    const run = await secondRuntime.run(agentId, "run custom phase", { idempotencyKey: "cold-restart-phase-run-1" });
    const boundary = await run.wait();
    expect(boundary).toMatchObject({ type: "completed" });
    expect(executedPhases).toEqual(["custom_phase"]);
  } finally {
    await secondRuntime?.close();
    secondStore?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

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
    const run = await firstRuntime.run(created, "first run", { idempotencyKey: "stable-resource-run-1" });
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
    const run = await secondRuntime.run(agentId!, "second run", { idempotencyKey: "stable-resource-run-2" });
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
