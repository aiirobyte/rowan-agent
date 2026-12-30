import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentId } from "@rowan-agent/agent";
import { brandConfigToken, type AgentConfiguration } from "@rowan-agent/agent/runtime";
import { CliConfigProvider } from "../src/config-provider";

test("CliConfigProvider.delete removes persisted manifests for the deleted Agent", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rowan-cli-config-"));
  const manifestPath = join(dir, "config-manifest.json");
  const signal = new AbortController().signal;
  try {
    const provider = new CliConfigProvider(manifestPath);
    const config = (identity: string): AgentConfiguration => ({
      identity,
      definition: { inline: { prompt: "P" } },
      model: { provider: "test", id: "model" },
    });
    const deletedId = "agent-delete" as AgentId;
    const keptId = "agent-keep" as AgentId;
    const deleted = await provider.put({ agentId: deletedId, config: config("identity-delete"), operationId: "op-1", signal });
    const kept = await provider.put({ agentId: keptId, config: config("identity-keep"), operationId: "op-2", signal });
    if (deleted.kind !== "stored" || kept.kind !== "stored") throw new Error("expected stored configurations");
    const deletedToken = brandConfigToken(deleted.token);
    const keptToken = brandConfigToken(kept.token);

    await provider.delete({ agentId: deletedId, signal });

    const manifests = JSON.parse(await readFile(manifestPath, "utf8")) as Record<string, { agentId: string }>;
    expect(Object.keys(manifests)).toEqual([String(keptToken)]);
    expect(manifests[String(keptToken)]?.agentId).toBe(keptId);
    expect(manifests[String(deletedToken)]).toBeUndefined();
    await expect(provider.resolve({ agentId: deletedId, token: deletedToken, signal }))
      .resolves.toMatchObject({ kind: "unavailable" });
    await expect(provider.resolve({ agentId: keptId, token: keptToken, signal }))
      .resolves.toMatchObject({ kind: "available" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
