import { Database } from "bun:sqlite";
import { createId, createTimestamp } from "../utils";
import type { ConfigProvider, ConfigPutResult, ConfigResolution } from "./contracts";
import {
  configurationSnapshotDigest,
  deserializeConfigurationSnapshot,
  isConfigurationSnapshot,
  isNormalizedAgentConfiguration,
  normalizeAgentConfiguration,
  serializeConfigurationSnapshot,
  type AgentConfiguration,
  type ConfigurationSnapshot,
} from "./configuration-snapshot";
import type { AgentId, ConfigToken, JsonObject } from "../runtime-events";
import { assertConfigIdentity } from "./config-identity";
import { assertUtf8ByteLimit } from "./json";

type ConfigOperationRow = Readonly<{
  agent_id: string;
  identity: string;
  digest: string;
  token: string;
}>;

type ConfigSnapshotRow = Readonly<{
  agent_id: string;
  identity: string;
  config_json: string;
}>;

export class SqliteConfigRepository implements ConfigProvider {
  private readonly liveSnapshots = new Map<ConfigToken, Readonly<{
    agentId: AgentId;
    config: AgentConfiguration | ConfigurationSnapshot;
  }>>();

  constructor(private readonly database: Database) {}

  async put(input: {
    agentId: AgentId;
    agentMetadata?: JsonObject;
    config: AgentConfiguration | ConfigurationSnapshot;
    operationId: string;
    signal: AbortSignal;
  }): Promise<ConfigPutResult> {
    throwIfAborted(input.signal);
    this.database.run("BEGIN IMMEDIATE");
    try {
      const result = this.putWithinTransaction(input);
      this.database.run("COMMIT");
      if (result.kind === "stored") this.remember(result.token as ConfigToken, input.agentId, input.config);
      return result;
    } catch (error) {
      this.database.run("ROLLBACK");
      throw error;
    }
  }

  putWithinTransaction(input: {
    agentId: AgentId;
    config: AgentConfiguration | ConfigurationSnapshot;
    operationId: string;
  }): ConfigPutResult {
    const config = normalizeStoredConfig(input.config);
    assertConfigIdentity(config.identity);
    assertOperationId(input.operationId);
    const digest = configurationSnapshotDigest(config);
    const previous = this.database.query(
      "SELECT agent_id, identity, digest, token FROM config_operations WHERE operation_id = ?",
    ).get(input.operationId) as ConfigOperationRow | null;
    if (previous) {
      return previous.agent_id === input.agentId
        && previous.identity === config.identity
        && previous.digest === digest
        ? { kind: "stored", token: previous.token as ConfigToken }
        : { kind: "identity_conflict" };
    }

    const existing = this.database.query(
      "SELECT token FROM config_snapshots WHERE agent_id = ? AND identity = ? AND digest = ?",
    ).get(input.agentId, config.identity, digest) as { token: string } | null;
    if (existing) return { kind: "stored", token: existing.token as ConfigToken };

    const serialized = serializeConfigurationSnapshot(config);
    assertUtf8ByteLimit(serialized, 4 * 1024 * 1024, "config snapshot");
    const token = createId("cfg") as ConfigToken;
    const createdAt = createTimestamp();
    this.database.query(
      "INSERT INTO config_snapshots (token, agent_id, identity, digest, config_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(token, input.agentId, config.identity, digest, serialized, createdAt);
    this.database.query(
      "INSERT INTO config_operations (operation_id, agent_id, identity, digest, token, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(input.operationId, input.agentId, config.identity, digest, token, createdAt);
    return { kind: "stored", token };
  }

  async resolve(input: {
    agentId: AgentId;
    agentMetadata?: JsonObject;
    token: ConfigToken;
    signal: AbortSignal;
  }): Promise<ConfigResolution> {
    throwIfAborted(input.signal);
    const live = this.liveSnapshots.get(input.token);
    if (live) {
      if (live.agentId !== input.agentId) {
        return { kind: "unavailable", reason: "Config Token belongs to another Agent." };
      }
      return { kind: "available", config: live.config };
    }
    const row = this.database.query(
      "SELECT agent_id, identity, config_json FROM config_snapshots WHERE token = ?",
    ).get(input.token) as ConfigSnapshotRow | null;
    if (!row) return { kind: "unavailable", reason: "Config Token is not retained." };
    if (row.agent_id !== input.agentId) {
      return { kind: "unavailable", reason: "Config Token belongs to another Agent." };
    }
    return { kind: "available", config: deserializeConfigurationSnapshot(row.config_json) };
  }

  async delete(input: { agentId: AgentId; signal: AbortSignal }): Promise<void> {
    throwIfAborted(input.signal);
    this.database.run("BEGIN IMMEDIATE");
    try {
      this.deleteAgentWithinTransaction(input.agentId);
      this.database.run("COMMIT");
      this.forgetAgent(input.agentId);
    } catch (error) {
      this.database.run("ROLLBACK");
      throw error;
    }
  }

  deleteAgentWithinTransaction(agentId: AgentId): void {
    this.database.query("DELETE FROM config_operations WHERE agent_id = ?").run(agentId);
    this.database.query("DELETE FROM config_snapshots WHERE agent_id = ?").run(agentId);
  }

  remember(token: ConfigToken, agentId: AgentId, config: AgentConfiguration | ConfigurationSnapshot): void {
    this.liveSnapshots.set(token, { agentId, config: normalizeStoredConfig(config) });
  }

  forgetAgent(agentId: AgentId): void {
    for (const [token, entry] of this.liveSnapshots) {
      if (entry.agentId === agentId) this.liveSnapshots.delete(token);
    }
  }
}

function normalizeStoredConfig(
  config: AgentConfiguration | ConfigurationSnapshot,
): AgentConfiguration | ConfigurationSnapshot {
  return isConfigurationSnapshot(config)
    ? config
    : isNormalizedAgentConfiguration(config)
      ? config
      : normalizeAgentConfiguration(config);
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

function assertOperationId(operationId: string): void {
  if (typeof operationId !== "string" || operationId.trim() === "") {
    throw new TypeError("operationId must be a non-blank string");
  }
  assertUtf8ByteLimit(operationId, 512, "operationId");
}
