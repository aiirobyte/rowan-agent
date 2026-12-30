import { createId } from "../utils";
import type { ConfigProvider, ConfigPutResult, ConfigResolution } from "./contracts";
import {
  isConfigurationSnapshot,
  isNormalizedAgentConfiguration,
  configurationSnapshotDigest,
  normalizeAgentConfiguration,
  snapshotGenerationOptions,
  type AgentConfiguration,
  type ConfigurationSnapshot,
  type DefinitionLayer,
  type NormalizedAgentConfiguration,
} from "./configuration-snapshot";
import type { AgentDefinition } from "../harness/definitions";
import type { AgentId, ConfigToken, JsonObject } from "../runtime-events";
import { assertConfigIdentity } from "./config-identity";
import { CONFIG_TOKEN_BYTES } from "./idempotency";
import { assertUtf8ByteLimit, canonicalJson } from "./json";
import type { JsonValue } from "../runtime-events";
import { normalizeResourceView, type ResourceKind, type ResourceRef } from "./resource-registry";
import type { Phase, PhaseRegistry } from "../harness/phases/types";

type ConfigEntry = Readonly<{
  agentId: AgentId;
  identity: string;
  digest: string;
  config: AgentConfiguration | ConfigurationSnapshot;
}>;

type ConfigOperation = Readonly<{
  agentId: AgentId;
  identity: string;
  digest: string;
  token: ConfigToken;
}>;

export class InMemoryConfigRepository {
  private readonly entries = new Map<ConfigToken, ConfigEntry>();
  private readonly operations = new Map<string, ConfigOperation>();
  private readonly digests = new Map<string, ConfigToken>();

  put(input: {
    agentId: AgentId;
    config: AgentConfiguration | ConfigurationSnapshot;
    operationId: string;
  }): ConfigPutResult {
    const config = isConfigurationSnapshot(input.config)
      ? input.config
      : isNormalizedAgentConfiguration(input.config)
        ? input.config
        : normalizeAgentConfiguration(input.config);
    assertConfigIdentity(config.identity);
    assertOperationId(input.operationId);
    const digest = configurationSnapshotDigest(config);
    const previous = this.operations.get(input.operationId);
    if (previous) {
      return previous.agentId === input.agentId
        && previous.identity === config.identity
        && previous.digest === digest
        ? { kind: "stored", token: previous.token }
        : { kind: "identity_conflict" };
    }

    const digestKey = configDigestKey(input.agentId, config.identity, digest);
    const existingToken = this.digests.get(digestKey);
    if (existingToken) return { kind: "stored", token: existingToken };

    const token = createId("cfg") as ConfigToken;
    const snapshot = snapshotConfig(config);
    this.entries.set(token, { agentId: input.agentId, identity: snapshot.identity, digest, config: snapshot });
    this.operations.set(input.operationId, { agentId: input.agentId, identity: snapshot.identity, digest, token });
    this.digests.set(digestKey, token);
    return { kind: "stored", token };
  }

  resolve(agentId: AgentId, token: ConfigToken): ConfigResolution {
    const entry = this.entries.get(token);
    if (!entry) return { kind: "unavailable", reason: "Config Token is not retained." };
    if (entry.agentId !== agentId) return { kind: "unavailable", reason: "Config Token belongs to another Agent." };
    return { kind: "available", config: entry.config };
  }

  deleteAgent(agentId: AgentId): void {
    for (const [token, entry] of this.entries) {
      if (entry.agentId !== agentId) continue;
      this.entries.delete(token);
      this.digests.delete(configDigestKey(entry.agentId, entry.identity, entry.digest));
    }
    for (const [operationId, operation] of this.operations) {
      if (operation.agentId === agentId) this.operations.delete(operationId);
    }
  }

  snapshot(): Readonly<{
    entries: Map<ConfigToken, ConfigEntry>;
    operations: Map<string, ConfigOperation>;
    digests: Map<string, ConfigToken>;
  }> {
    return {
      entries: new Map(this.entries),
      operations: new Map(this.operations),
      digests: new Map(this.digests),
    };
  }

  restore(snapshot: Readonly<{
    entries: Map<ConfigToken, ConfigEntry>;
    operations: Map<string, ConfigOperation>;
    digests: Map<string, ConfigToken>;
  }>): void {
    this.entries.clear();
    for (const [k, v] of snapshot.entries) this.entries.set(k, v);
    this.operations.clear();
    for (const [k, v] of snapshot.operations) this.operations.set(k, v);
    this.digests.clear();
    for (const [k, v] of snapshot.digests) this.digests.set(k, v);
  }
}

/** A deterministic provider for tests and embedded hosts without a separate registry. */
export class InMemoryConfigProvider implements ConfigProvider {
  constructor(readonly repository = new InMemoryConfigRepository()) {}

  async put(input: {
    agentId: AgentId;
    agentMetadata?: JsonObject;
    config: AgentConfiguration | ConfigurationSnapshot;
    operationId: string;
    signal: AbortSignal;
  }): Promise<ConfigPutResult> {
    throwIfAborted(input.signal);
    return this.repository.put(input);
  }

  async resolve(input: {
    agentId: AgentId;
    agentMetadata?: JsonObject;
    token: ConfigToken;
    signal: AbortSignal;
  }): Promise<ConfigResolution> {
    throwIfAborted(input.signal);
    return this.repository.resolve(input.agentId, input.token);
  }

  async delete(input: { agentId: AgentId; signal: AbortSignal }): Promise<void> {
    throwIfAborted(input.signal);
    this.repository.deleteAgent(input.agentId);
  }
}

function configDigestKey(agentId: AgentId, identity: string, digest: string): string {
  return `${agentId}\u0000${identity}\u0000${digest}`;
}

export function brandConfigToken(raw: unknown): ConfigToken {
  if (typeof raw !== "string" || raw.length === 0) throw new TypeError("Config Provider returned an invalid Config Token");
  assertUtf8ByteLimit(raw, CONFIG_TOKEN_BYTES, "configToken");
  return raw as ConfigToken;
}

export function validateConfigResolution(
  agentId: AgentId,
  value: unknown,
): ConfigResolution {
  if (!isRecord(value) || typeof value.kind !== "string") {
    throw new Error(`Config Provider returned an invalid resolution for Agent ${agentId}.`);
  }
  if (value.kind === "deferred") {
    if (value.retryAfterMs !== undefined && (!Number.isInteger(value.retryAfterMs) || (value.retryAfterMs as number) < 0)) {
      throw new Error(`Config Provider returned an invalid retry hint for Agent ${agentId}.`);
    }
    return {
      kind: "deferred",
      ...(value.retryAfterMs === undefined ? {} : { retryAfterMs: value.retryAfterMs as number }),
    };
  }
  if (value.kind === "unavailable" && typeof value.reason === "string") return { kind: "unavailable", reason: value.reason };
  if (value.kind === "available" && isRecord(value.config) && typeof value.config.identity === "string") {
    return { kind: "available", config: value.config as AgentConfiguration | ConfigurationSnapshot };
  }
  throw new Error(`Config Provider returned an invalid resolution for Agent ${agentId}.`);
}

function snapshotConfig(
  config: NormalizedAgentConfiguration | ConfigurationSnapshot,
): NormalizedAgentConfiguration | ConfigurationSnapshot {
  return isConfigurationSnapshot(config) ? snapshotConfigurationSnapshot(config) : snapshotConfiguration(config);
}

/** Freeze a resolved snapshot in place. It is never rebuilt from a request:
 * rebuilding it from the Definition name alone would drop the rest of the
 * resolved Definition, and a resumed Execution Attempt would then fail. */
function snapshotConfigurationSnapshot(snapshot: ConfigurationSnapshot): ConfigurationSnapshot {
  const definition = snapshotDefinition(snapshot.definition);
  const resources = Object.freeze({
    ...snapshot.resources,
    tools: Object.freeze([...snapshot.resources.tools]),
    ...(snapshot.resources.coreToolNames
      ? { coreToolNames: Object.freeze([...snapshot.resources.coreToolNames]) }
      : {}),
    skills: Object.freeze([...snapshot.resources.skills]),
    ...(snapshot.resources.phases ? { phases: snapshotPhaseRegistry(snapshot.resources.phases) } : {}),
    revisions: Object.freeze(Object.fromEntries(
      Object.entries(snapshot.resources.revisions).map(([kind, revisions]) => [kind, Object.freeze([...(revisions as readonly string[])])]),
    )) as Readonly<Record<ResourceKind, readonly string[]>>,
    refs: Object.freeze(Object.fromEntries(
      Object.entries(snapshot.resources.refs).map(([kind, refs]) => [kind, Object.freeze((refs as readonly ResourceRef[]).map((ref) => Object.freeze({ ...ref })))]),
    )) as Readonly<Record<ResourceKind, readonly ResourceRef[]>>,
  });
  return Object.freeze({
    ...snapshot,
    definition,
    resources,
    contexts: Object.freeze(snapshot.contexts.map((context) => Object.freeze({
      name: context.name,
      value: snapshotJsonValue(context.value),
    }))),
    additionalContexts: Object.freeze(snapshot.additionalContexts.map((context) => Object.freeze({
      name: context.name,
      value: snapshotJsonValue(context.value),
    }))),
    resourceView: normalizeResourceView(snapshot.resourceView),
    ...(snapshot.generation === undefined ? {} : { generation: snapshotGenerationOptions(snapshot.generation) }),
  }) as ConfigurationSnapshot;
}

function snapshotPhaseRegistry(registry: PhaseRegistry): PhaseRegistry {
  const phases = new Map<string, Phase>();
  for (const [name, phase] of registry.phases) phases.set(name, snapshotPhase(phase));
  return { phases, entryPhaseId: registry.entryPhaseId };
}

function snapshotPhase(phase: Phase): Phase {
  return Object.freeze({
    ...phase,
    ...(phase.tools ? { tools: Object.freeze([...phase.tools]) as unknown as Phase["tools"] } : {}),
    ...(phase.promptGuidelines
      ? { promptGuidelines: Object.freeze([...phase.promptGuidelines]) as unknown as Phase["promptGuidelines"] }
      : {}),
    skills: Object.freeze((phase.skills ?? []).map((skill) => Object.freeze({ ...skill }))),
    ...(phase.input ? { input: Object.freeze({ ...phase.input }) as unknown as Phase["input"] } : {}),
    ...(phase.model ? { model: Object.freeze({ ...phase.model }) as unknown as Phase["model"] } : {}),
    ...(phase.metadata ? { metadata: Object.freeze({ ...phase.metadata }) as unknown as Phase["metadata"] } : {}),
  }) as unknown as Phase;
}

function snapshotConfiguration(config: NormalizedAgentConfiguration): NormalizedAgentConfiguration {
  const definition = config.definition === undefined
    ? undefined
    : typeof config.definition === "string"
      ? Object.freeze({ name: config.definition })
      : Object.freeze({
          name: config.definition.name,
          ...(config.definition.layer === undefined ? {} : { layer: snapshotLayer(config.definition.layer) }),
        });
  return Object.freeze({
    ...config,
    ...(definition === undefined ? {} : { definition }),
    resourceView: config.resourceView,
    model: Object.freeze({ ...config.model }),
    ...(config.tools ? { tools: Object.freeze([...config.tools]) } : {}),
    ...(config.skills ? { skills: Object.freeze([...config.skills]) } : {}),
    ...(config.bundledSkills ? {
      bundledSkills: Object.freeze(config.bundledSkills.map((skill) => Object.freeze({ ...skill }))),
    } : {}),
    ...(config.phases ? {
      phases: Object.freeze({
        entryPhaseId: config.phases.entryPhaseId,
        phaseIds: Object.freeze([...config.phases.phaseIds]),
      }),
    } : {}),
    ...(config.generation === undefined ? {} : { generation: config.generation }),
    ...(config.contexts ? {
      contexts: Object.freeze(config.contexts.map((context) => Object.freeze({
        name: context.name,
        value: snapshotJsonValue(context.value),
      }))),
    } : {}),
    ...(config.additionalContexts ? {
      additionalContexts: Object.freeze(config.additionalContexts.map((context) => Object.freeze({
        name: context.name,
        value: snapshotJsonValue(context.value),
      }))),
    } : {}),
  }) as NormalizedAgentConfiguration;
}

function snapshotDefinition<T extends AgentDefinition>(definition: T): T {
  return Object.freeze({
    ...definition,
    ...(definition.tools ? { tools: Object.freeze([...definition.tools]) } : {}),
    ...(definition.skills ? { skills: Object.freeze([...definition.skills]) } : {}),
    ...(definition.bundledSkills ? {
      bundledSkills: Object.freeze(definition.bundledSkills.map((skill) => Object.freeze({ ...skill }))),
    } : {}),
    ...(definition.phases ? {
      phases: Object.freeze({
        entryPhaseId: definition.phases.entryPhaseId,
        phaseIds: Object.freeze([...definition.phases.phaseIds]),
      }),
    } : {}),
    ...(definition.contexts ? { contexts: Object.freeze([...definition.contexts]) } : {}),
    ...(definition.model ? { model: Object.freeze({ ...definition.model }) } : {}),
    ...(definition.metadata ? { metadata: snapshotJsonValue(definition.metadata) } : {}),
  }) as T;
}

function snapshotLayer(layer: DefinitionLayer): DefinitionLayer {
  return Object.freeze({
    ...layer,
    ...(layer.tools ? { tools: Object.freeze([...layer.tools]) } : {}),
    ...(layer.skills ? { skills: Object.freeze([...layer.skills]) } : {}),
    ...(layer.phases ? {
      phases: Object.freeze({
        entryPhaseId: layer.phases.entryPhaseId,
        phaseIds: Object.freeze([...layer.phases.phaseIds]),
      }),
    } : {}),
  });
}

function snapshotJsonValue<T extends JsonValue>(value: T): T {
  return deepFreeze(JSON.parse(canonicalJson(value)) as T);
}

function deepFreeze<T extends JsonValue>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child as JsonValue);
    Object.freeze(value);
  }
  return value;
}

function assertOperationId(operationId: string): void {
  if (typeof operationId !== "string" || operationId.length === 0) throw new TypeError("operationId must be non-empty");
}

function throwIfAborted(signal: AbortSignal): void {
  if (!signal.aborted) return;
  const error = new Error("Config Provider operation aborted.");
  error.name = "AbortError";
  throw error;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}
