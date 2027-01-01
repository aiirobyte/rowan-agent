import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SqliteStore, type AgentConfig } from "@mori-ai/rowan-agent/runtime";

test("CLI SqliteStore preserves built-in agent configuration across reopen", async () => {
  const directory = await mkdtemp(join(tmpdir(), "rowan-cli-config-persistence-"));
  const filename = join(directory, "cli.sqlite");
  const agentConfig: AgentConfig = {
    definition: "cli-test-agent",
    model: { provider: "test", id: "model" },
  };
  const createInput = {
    idempotencyKey: "cli-persisted-agent",
    configuration: agentConfig,
  };
  const store = new SqliteStore(filename);
  try {
    const owner = await store.openOwner({ ownerId: "cli-config-owner", leaseMs: 10_000 });
    const created = await owner.createAgentWithConfiguration(createInput);
    await owner.sealAndReleaseOwner();
    store.close();

    const reopenedStore = new SqliteStore(filename);
    try {
      const reopenedOwner = await reopenedStore.openOwner({ ownerId: "cli-config-owner-reopened", leaseMs: 10_000 });
      const replay = await reopenedOwner.createAgentWithConfiguration(createInput);
      expect(replay.id).toBe(created.id);
      expect(replay.currentConfig).toEqual(agentConfig);
      await reopenedOwner.sealAndReleaseOwner();
    } finally {
      reopenedStore.close();
    }
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("CLI SqliteStore supports A -> B -> A config updates across reopen", async () => {
  const directory = await mkdtemp(join(tmpdir(), "rowan-cli-config-aba-"));
  const filename = join(directory, "cli.sqlite");
  const configA: AgentConfig = {
    definition: "cli-test-agent",
    model: { provider: "test", id: "model-a" },
  };
  const configB: AgentConfig = {
    definition: "cli-test-agent",
    model: { provider: "test", id: "model-b" },
  };
  const store = new SqliteStore(filename);
  try {
    const owner = await store.openOwner({ ownerId: "cli-aba-owner", leaseMs: 10_000 });
    const created = await owner.createAgentWithConfiguration({
      idempotencyKey: "cli-aba-create",
      configuration: configA,
    });
    const updatedB = await owner.updateAgentConfig({
      agentId: created.id,
      configuration: configB,
      idempotencyKey: "cli-aba-update-b",
    });
    expect(updatedB.currentConfig).toEqual(configB);
    await owner.sealAndReleaseOwner();
    store.close();

    const reopenedStore = new SqliteStore(filename);
    try {
      const reopenedOwner = await reopenedStore.openOwner({ ownerId: "cli-aba-owner-2", leaseMs: 10_000 });
      const updatedA = await reopenedOwner.updateAgentConfig({
        agentId: created.id,
        configuration: configA,
        idempotencyKey: "cli-aba-update-a",
      });
      expect(updatedA.currentConfig).toEqual(configA);
      // Replaying update B with its original key does not rewind current config A.
      const replayB = await reopenedOwner.updateAgentConfig({
        agentId: created.id,
        configuration: configB,
        idempotencyKey: "cli-aba-update-b",
      });
      expect(replayB.currentConfig).toEqual(configB);
      expect((await reopenedOwner.listAgents()).find((agent) => agent.id === created.id)?.currentConfig).toEqual(configA);
      await reopenedOwner.sealAndReleaseOwner();
    } finally {
      reopenedStore.close();
    }
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
