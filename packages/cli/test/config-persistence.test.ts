import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SqliteStore } from "@mori-ai/rowan-agent/runtime";
import type { AgentConfiguration } from "@mori-ai/rowan-agent/runtime";

test("CLI SqliteStore preserves built-in agent configuration across reopen", async () => {
  const directory = await mkdtemp(join(tmpdir(), "rowan-cli-config-persistence-"));
  const filename = join(directory, "cli.sqlite");
  const agentConfig: AgentConfiguration = {
    identity: "cli-persisted-configuration",
    definition: "cli-test-agent",
    model: { provider: "test", id: "model" },
  };
  const createInput = {
    idempotencyKey: "cli-persisted-agent",
    configuration: agentConfig,
    configOperationId: "cli-persisted-config-operation",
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
      expect(replay.currentConfigToken).toBe(created.currentConfigToken);
      const resolution = await reopenedStore.defaultConfigProvider().resolve({
        agentId: created.id,
        token: created.currentConfigToken!,
        signal: new AbortController().signal,
      });
      expect(resolution).toMatchObject({
        kind: "available",
        config: { identity: "cli-persisted-configuration" },
      });
      await reopenedOwner.sealAndReleaseOwner();
    } finally {
      reopenedStore.close();
    }
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
