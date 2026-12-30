import {
  configurationDigestKey,
  configurationSnapshotDigest,
  normalizeAgentConfiguration,
  sha256Hex,
  type AgentConfiguration,
  type ConfigurationSnapshot,
} from "./configuration-snapshot";
import type { AgentRecord, ConfigProvider, ConfigResolution, ContextCompactionRecord, HistorySeed, OwnedStore } from "./contracts";
import type { AgentId, ConfigToken, JsonObject } from "../runtime-events";
import { assertAgentConfiguration } from "./contracts";
import { brandConfigToken, validateConfigResolution } from "./config-provider";
import { RuntimeError } from "./errors";

export const CONFIG_PROVIDER_DEADLINE_MS = 30_000;

export class ConfigCommandService {
  constructor(
    private readonly store: OwnedStore,
    private readonly configs: ConfigProvider,
    private readonly storeIncarnation: string,
    private readonly storeOwnsConfigRepository = false,
  ) {}

  async createAgent(input: { config: AgentConfiguration | ConfigurationSnapshot; metadata?: JsonObject; parentAgentId?: AgentId; historySeed?: HistorySeed; compaction?: ContextCompactionRecord; idempotencyKey: string; signal?: AbortSignal }): Promise<AgentId> {
    const config = normalizeAgentConfiguration(input.config);
    const operationId = this.operationId("create_agent", input.idempotencyKey);
    if (this.storeOwnsConfigRepository) {
      const created = await this.store.createAgentWithConfiguration({
        idempotencyKey: input.idempotencyKey,
        configuration: config,
        configOperationId: operationId,
        ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
        ...(input.parentAgentId === undefined ? {} : { parentAgentId: input.parentAgentId }),
        ...(input.historySeed === undefined ? {} : { historySeed: input.historySeed }),
        ...(input.compaction === undefined ? {} : { compaction: input.compaction }),
      });
      return created.id;
    }

    const agentId = deterministicAgentId(this.storeIncarnation, input.idempotencyKey);
    const result = await this.put({
      agentId,
      agentMetadata: input.metadata,
      config,
      operationId,
      signal: input.signal,
    });
    if (result.kind === "identity_conflict") throw idempotencyConflict("create_agent", input.idempotencyKey);
    const created = await this.store.createAgentWithConfiguration({
      idempotencyKey: input.idempotencyKey,
      agentId,
      configuration: config,
      configToken: brandConfigToken(result.token),
      configIdentity: config.identity,
      ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
      ...(input.parentAgentId === undefined ? {} : { parentAgentId: input.parentAgentId }),
      ...(input.historySeed === undefined ? {} : { historySeed: input.historySeed }),
      ...(input.compaction === undefined ? {} : { compaction: input.compaction }),
    });
    return created.id;
  }

  async updateAgentConfig(input: { agentId: AgentId; config: AgentConfiguration | ConfigurationSnapshot; idempotencyKey: string; signal?: AbortSignal }): Promise<void> {
    const config = normalizeAgentConfiguration(input.config);
    const agent = await this.findAgent(input.agentId);
    const operationId = this.operationId("update_agent_config", `${input.agentId}:${input.idempotencyKey}`);
    const result = await this.put({
      agentId: input.agentId,
      agentMetadata: agent.metadata,
      config,
      operationId,
      signal: input.signal,
    });
    if (result.kind === "identity_conflict") throw idempotencyConflict("update_agent_config", input.idempotencyKey);
    await this.store.updateAgentConfigToken({
      agentId: input.agentId,
      token: brandConfigToken(result.token),
      configIdentity: config.identity,
      idempotencyKey: input.idempotencyKey,
    });
  }

  /** Release Config Provider state after durable Agent deletion; best-effort. */
  async deleteAgentConfig(input: { agentId: AgentId; signal?: AbortSignal }): Promise<void> {
    this.invalidateAgent(input.agentId);
    const deleteConfig = this.configs.delete;
    if (!deleteConfig) return;
    try {
      await this.callProvider(async (signal) => {
        await deleteConfig.call(this.configs, { agentId: input.agentId, signal });
      }, input.signal);
    } catch {
      // Durable deletion has already succeeded; a flaky provider must not turn
      // its cleanup failure into a failed deleteAgent call.
    }
  }

  async resolve(input: { agent: AgentRecord; token: ConfigToken; signal?: AbortSignal }): Promise<ConfigResolution> {
    const result = await this.callProvider(
      (signal) => this.configs.resolve({ agentId: input.agent.id, agentMetadata: input.agent.metadata, token: input.token, signal }),
      input.signal,
    );
    const resolution = validateConfigResolution(input.agent.id, result);
    return resolution;
  }

  /** Persist one resolved Configuration Snapshot under a Run-specific token.
   * The durable Run pins this token at claim time, so later Source replacement
   * cannot mutate an active or input-waiting Run. */
  async ensureSnapshotForDigest(input: {
    agent: AgentRecord;
    config: ConfigurationSnapshot;
    operationId: string;
    signal?: AbortSignal;
  }): Promise<ConfigToken> {
    assertAgentConfiguration(input.config);
    const digest = configurationSnapshotDigest(input.config);
    const digestKey = configurationDigestKey(input.agent.id, input.config.identity, digest);
    const cached = this.snapshotTokens.get(digestKey);
    if (cached) {
      if (await this.matchesDigest(input.agent, cached, input.config.identity, digest, input.signal)) {
        return cached;
      }
      this.snapshotTokens.delete(digestKey);
    }
    if (
      input.agent.currentConfigToken
      && input.agent.currentConfigToken !== cached
      && input.agent.currentConfigIdentity === input.config.identity
    ) {
      if (await this.matchesDigest(input.agent, input.agent.currentConfigToken, input.config.identity, digest, input.signal)) {
        this.snapshotTokens.set(digestKey, input.agent.currentConfigToken);
        return input.agent.currentConfigToken;
      }
    }
    const result = await this.put({
      agentId: input.agent.id,
      agentMetadata: input.agent.metadata,
      config: input.config,
      operationId: input.operationId,
      signal: input.signal,
    });
    if (result.kind === "identity_conflict") {
      throw idempotencyConflict("update_agent_config", input.operationId);
    }
    const token = brandConfigToken(result.token);
    this.snapshotTokens.set(digestKey, token);
    return token;
  }

  private async findAgent(agentId: AgentId): Promise<AgentRecord> {
    const agent = (await this.store.listAgents()).find((candidate) => candidate.id === agentId);
    if (!agent) throw new RuntimeError("agent_not_found", { agentId });
    return agent;
  }

  private async put(input: {
    agentId: AgentId;
    agentMetadata?: JsonObject;
    config: AgentConfiguration | ConfigurationSnapshot;
    operationId: string;
    signal?: AbortSignal;
  }) {
    return this.callProvider(
      (signal) => this.configs.put({ ...input, signal }),
      input.signal,
    );
  }

  private async callProvider<T>(call: (signal: AbortSignal) => Promise<T>, callerSignal?: AbortSignal): Promise<T> {
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    if (callerSignal?.aborted) onAbort();
    else callerSignal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), CONFIG_PROVIDER_DEADLINE_MS);
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    let callerAbort!: (reason?: unknown) => void;
    const callerAborted = new Promise<T>((_, reject) => { callerAbort = reject; });
    const onCallerAbort = () => {
      const error = new Error("Config Provider operation aborted.");
      error.name = "AbortError";
      callerAbort(error);
    };
    if (callerSignal?.aborted) onCallerAbort();
    else callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
    try {
      return await Promise.race([
        call(controller.signal),
        new Promise<T>((_, reject) => {
          deadlineTimer = setTimeout(() => reject(configurationUnavailable("provider deadline exceeded")), CONFIG_PROVIDER_DEADLINE_MS);
        }),
        callerAborted,
      ]);
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") throw error;
      if (error instanceof RuntimeError) throw error;
      throw configurationUnavailable(error instanceof Error ? error.message : "Config Provider failed");
    } finally {
      clearTimeout(timer);
      if (deadlineTimer) clearTimeout(deadlineTimer);
      callerSignal?.removeEventListener("abort", onAbort);
      callerSignal?.removeEventListener("abort", onCallerAbort);
    }
  }

  private readonly snapshotTokens = new Map<string, ConfigToken>();

  private invalidateAgent(agentId: AgentId): void {
    const prefix = `${agentId}\u0000`;
    for (const key of this.snapshotTokens.keys()) {
      if (key.startsWith(prefix)) this.snapshotTokens.delete(key);
    }
  }

  private async matchesDigest(
    agent: AgentRecord,
    token: ConfigToken,
    identity: string,
    digest: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const resolution = await this.resolve({ agent, token, signal });
    return resolution.kind === "available"
      && resolution.config.identity === identity
      && configurationSnapshotDigest(resolution.config) === digest;
  }

  private operationId(kind: string, key: string): string {
    return `${this.storeIncarnation}:${kind}:${key}`;
  }
}

function deterministicAgentId(storeIncarnation: string, idempotencyKey: string): AgentId {
  return `agt_${sha256Hex(`${storeIncarnation}\u0000${idempotencyKey}`)}` as AgentId;
}

function idempotencyConflict(scope: "create_agent" | "update_agent_config", idempotencyKey: string): RuntimeError<"idempotency_conflict"> {
  return new RuntimeError("idempotency_conflict", { scope, idempotencyKey });
}

function configurationUnavailable(reason: string): RuntimeError<"configuration_unavailable"> {
  return new RuntimeError("configuration_unavailable", { agentId: "unknown" as AgentId, retryable: true, reason });
}
