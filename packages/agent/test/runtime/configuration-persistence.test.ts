import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { StreamFn } from "@mori-ai/models";
import { AgentRuntime, InMemoryStore, SqliteStore } from "../../src/runtime/index";
import type { AgentConfig, Tool } from "../../src/runtime/contracts";
import type { TestPhase as Phase } from "../fixtures/configuration";
import { loadExtensionFromFactory } from "../../src/extensions/loader";
import type { AgentId, RunId } from "../../src/runtime-events";
import { configuration, seedResources, testDefinition, toPhaseRegistration } from "../fixtures/configuration";
import { stopResponse } from "./route-test-utils";

function config(prompt: string): AgentConfig {
  return {
    definition: { name: "inline", description: "inline", prompt },
    model: { provider: "test", id: "model" },
  };
}

test("InMemoryStore atomically creates configured agents and deletes their snapshots", async () => {
  await verifyInternalConfigurationLifecycle(new InMemoryStore());
});

test("SqliteStore atomically creates configured agents and deletes their snapshots", async () => {
  const directory = await mkdtemp(join(tmpdir(), "rowan-sqlite-config-"));
  const filename = join(directory, "store.sqlite");
  const store = new SqliteStore(filename);
  const database = new Database(filename);
  try {
    await verifyInternalConfigurationLifecycle(store, (agentId) => {
      const row = database.query("SELECT COUNT(*) AS count FROM config_snapshots WHERE agent_id = ?").get(agentId) as { count: number };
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

async function verifyInternalConfigurationLifecycle(
  store: InMemoryStore | SqliteStore,
  countSnapshots?: (agentId: string) => number,
): Promise<void> {
  const owner = await store.openOwner({ ownerId: "configuration-lifecycle", leaseMs: 10_000 });
  try {
    await expect(owner.createAgentWithConfiguration({
      idempotencyKey: "invalid-history-seed",
      configuration: config("invalid-seed"),
      historySeed: [{}] as never,
    })).rejects.toThrow();
    expect(await owner.listAgents()).toHaveLength(0);

    const created = await owner.createAgentWithConfiguration({
      idempotencyKey: "configured-agent",
      configuration: config("internal-v1"),
    });
    const replay = await owner.createAgentWithConfiguration({
      idempotencyKey: "configured-agent",
      configuration: config("internal-v1"),
    });
    expect(replay.id).toBe(created.id);
    expect(replay.currentConfig).toEqual(created.currentConfig);

    await owner.updateAgentConfig({
      agentId: created.id,
      configuration: config("internal-v2"),
      idempotencyKey: "update-v2",
    });
    const afterUpdate = (await owner.listAgents()).find(({ id }) => id === created.id)!;
    expect(afterUpdate.currentConfig).toEqual(config("internal-v2"));
    const replayAfterUpdate = await owner.createAgentWithConfiguration({
      idempotencyKey: "configured-agent",
      configuration: config("internal-v1"),
    });
    expect(replayAfterUpdate.id).toBe(created.id);
    expect(((await owner.listAgents()).find(({ id }) => id === created.id)!).currentConfig).toEqual(config("internal-v2"));

    await owner.deleteAgent({
      agentId: created.id,
      expectedRunIds: [],
      confirmation: "agent-delete-v1",
    });
    if (countSnapshots) {
      expect(countSnapshots(created.id)).toBe(0);
    }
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
    version: "1",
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
      resources: () => ["custom-tools"],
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
    agentId = await firstRuntime.createAgent({
      definition: { prompt: "Call echo_tool.", tools: ["echo_tool"] },
      model: { provider: "test", id: "model" },
    }, { idempotencyKey: "cold-restart-tool-agent" });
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
      resources: () => ["custom-tools"],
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
      resources: () => ["custom-phases"],
      resolveModelStream: () => ({
        kind: "available",
        model: { provider: "test", id: "model" },
        stream,
      }),
    });
    await firstRuntime.load({ kind: "phase", sourceId: "custom-phases", values: [toPhaseRegistration(makePhase())] });
    agentId = await firstRuntime.createAgent({
      definition: { prompt: "Use custom phase.", phases: { entry: "custom_phase", select: ["custom_phase"] } },
      model: { provider: "test", id: "model" },
    }, { idempotencyKey: "cold-restart-phase-agent" });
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
      resources: () => ["custom-phases"],
      resolveModelStream: () => ({
        kind: "available",
        model: { provider: "test", id: "model" },
        stream,
      }),
    });
    await secondRuntime.load({ kind: "phase", sourceId: "custom-phases", values: [toPhaseRegistration(makePhase())] });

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

  const firstRuntime = await AgentRuntime.init({ store, concurrency: 1, resolveModelStream, resources: () => ["test.source", []] });
  let agentId: AgentId;
  let firstSnapshotCount: number | undefined;
  try {
    await seedResources(firstRuntime, { agents: [definition] });
    agentId = await firstRuntime.createAgent(configuration({
      definition: "test",
      model: { provider: "test", id: "model" },
    }), { idempotencyKey: "stable-resource-agent" });
    const run = await firstRuntime.run(agentId, "first run", { idempotencyKey: "stable-resource-run-1" });
    await expect(run.wait()).resolves.toMatchObject({ type: "completed" });
    firstSnapshotCount = countSnapshots?.(agentId) ?? store.exportState().configSnapshots?.length;
    expect(firstSnapshotCount).toBe(1);
  } finally {
    await firstRuntime.close();
  }

  const secondRuntime = await AgentRuntime.init({ store, concurrency: 1, resolveModelStream, resources: () => ["test.source", []] });
  try {
    await seedResources(secondRuntime, { agents: [definition] });
    const run = await secondRuntime.run(agentId!, "second run", { idempotencyKey: "stable-resource-run-2" });
    await expect(run.wait()).resolves.toMatchObject({ type: "completed" });
    const secondCount = countSnapshots?.(agentId!) ?? store.exportState().configSnapshots?.length;
    expect(secondCount).toBe(1);
  } finally {
    await secondRuntime.close();
  }
}
