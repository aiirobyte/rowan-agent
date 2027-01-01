import { createHash } from "node:crypto";
import {
  pickGenerationOptions,
  type JsonObject,
  type JsonValue,
  type ModelConfig,
  type ModelGenerationOptions,
  type ModelRef,
  type StreamFn,
} from "@mori-ai/models";
import type { AgentDefinition, PhaseSelection, PhaseSelectionInput } from "../harness/definitions";
import { optionalPhaseSelection } from "../harness/definitions";
import { mergeSkills, selectResources, type ResourceSelection } from "../harness/resource-selection";
import type { Phase, PhaseRegistry } from "../harness/phases/types";
import {
  CORE_PHASE_ORDER,
  CORE_PHASE_NAMES,
  DEFAULT_PHASE_ID,
  isAutoInvocablePhase,
} from "../harness/phases/core-phases";
import { CORE_TOOL_NAMES, CORE_TOOL_ORDER } from "./core-tools";
import type { ContextCandidate } from "./contracts";
import {
  ResourceRegistry,
  type ResourceKind,
  type ResourceRef,
  type ResourceView,
  type ResourceViewInput,
} from "./resource-registry";
import { validateAgentConfiguration, validateAgentGenerationOptions } from "./contracts";
import { canonicalJson } from "./json";
import { PhaseRouteTool } from "../harness/tools";

export type DefinitionLayer = Readonly<{
  description?: string;
  prompt?: string;
  model?: ModelRef;
  tools?: readonly string[];
  skills?: readonly string[];
  phases?: PhaseSelectionInput;
}>;

export type AgentGenerationOptions = ModelGenerationOptions & Readonly<{
  providerOptions?: JsonObject;
}>;

type AgentConfigurationBase = Readonly<{
  identity?: string;
  model: ModelConfig | ModelRef | string;
  resourceView?: ResourceViewInput;
  contexts?: readonly ContextCandidate[];
  /** Trusted Host-owned Contexts rendered as durable user messages. */
  additionalContexts?: readonly ContextCandidate[];
  cwd?: string;
  maxAttempts?: number;
  stream?: StreamFn;
  generation?: AgentGenerationOptions;
}>;

export type InlineAgentConfiguration = AgentConfigurationBase & Readonly<{
  prompt: string;
  name?: string;
  description?: string;
  tools?: readonly string[];
  skills?: readonly string[];
  bundledSkills?: readonly import("../protocol").Skill[];
  phases?: PhaseSelectionInput;
  definition?: never;
}>;

export type RegisteredAgentConfiguration = AgentConfigurationBase & Readonly<{
  definition: string | Readonly<{ name: string; layer?: DefinitionLayer }>;
  prompt?: never;
  name?: never;
  description?: never;
  tools?: never;
  skills?: never;
  bundledSkills?: never;
  phases?: never;
}>;

export type AgentConfiguration =
  | InlineAgentConfiguration
  | RegisteredAgentConfiguration;

type WithNormalizedAgentFields<T> = T extends AgentConfiguration
  ? Omit<T, "identity" | "resourceView" | "model"> & Readonly<{
      identity: string;
      resourceView: ResourceView;
      model: ModelConfig | ModelRef;
    }>
  : never;

export type NormalizedAgentConfiguration = WithNormalizedAgentFields<AgentConfiguration>;

export type ConfigurationSnapshot = Readonly<{
  identity: string;
  definition: AgentDefinition;
  resources: Readonly<{
    tools: readonly import("./contracts").Tool[];
    /** Rowan-generated Core Tools selected for this Run, in execution order. */
    coreToolNames?: readonly string[];
    skills: readonly import("../protocol").Skill[];
    phases?: PhaseRegistry;
    revisions: Readonly<Record<ResourceKind, readonly string[]>>;
    refs: Readonly<Record<ResourceKind, readonly ResourceRef[]>>;
  }>;
  contexts: readonly ContextCandidate[];
  additionalContexts: readonly ContextCandidate[];
  resourceView: ResourceView;
  cwd?: string;
  maxAttempts?: number;
  model: ModelConfig | ModelRef;
  stream?: StreamFn;
  generation?: AgentGenerationOptions;
}>;

/** Resolve one Definition request into one immutable, source-qualified snapshot. */
export function resolveConfigurationSnapshot(
  registry: ResourceRegistry,
  input: AgentConfiguration | ConfigurationSnapshot,
): ConfigurationSnapshot {
  const normalized = normalizeAgentConfiguration(input);
  if (isConfigurationSnapshot(normalized)) {
    return rehydrateConfigurationSnapshot(registry, normalized);
  }
  const config = normalized;
  const resolved = registry.resolveView(config.resourceView);
  let base: AgentDefinition;
  let layer: DefinitionLayer | undefined;
  const inline = config.definition === undefined;
  if (inline) {
    const inlinePhases = config.phases === undefined
      ? undefined
      : optionalPhaseSelection(config.phases, "config.phases");
    base = {
      name: config.name ?? "inline",
      description: config.description ?? config.name ?? "inline",
      prompt: config.prompt,
      ...(config.tools === undefined ? {} : { tools: config.tools }),
      ...(config.skills === undefined ? {} : { skills: config.skills }),
      ...(config.bundledSkills === undefined ? {} : { bundledSkills: config.bundledSkills }),
      ...(inlinePhases === undefined ? {} : { phases: inlinePhases }),
    };
  } else {
    const request = config.definition;
    const definitionName = typeof request === "string" ? request : request.name;
    base = resolved.agents.find(({ name }) => name === definitionName)!;
    if (!base) {
      throw new Error(`Agent Definition "${definitionName}" is not available in the Resource View.`);
    }
    layer = typeof request === "string" ? undefined : request.layer;
  }
  const definition = applyDefinitionLayer(base, layer);

  const contextSelection = selectResources({
    kind: "Context",
    candidates: config.contexts ?? [],
    selection: inline ? undefined : base.contexts,
  });
  const additionalContexts = deduplicateContexts(config.additionalContexts ?? [], contextSelection.selected);

  const toolSelection = resolveLayeredSelection(
    "Tool",
    resolved.tools.filter(({ name }) => name !== PhaseRouteTool),
    base.tools,
    layer?.tools,
    CORE_TOOL_ORDER,
  );
  const tools = toolSelection.selected.map((tool) =>
    CORE_TOOL_NAMES.has(tool.name) ? { ...tool, core: true } : tool);
  const coreToolNames = CORE_TOOL_ORDER.filter((name) => toolSelection.names.has(name));

  const skillSelection = resolveLayeredSelection(
    "Skill",
    resolved.skills,
    base.skills,
    layer?.skills,
  );
  const skills = mergeSkills(skillSelection.selected, definition.bundledSkills);

  const phases = resolvePhases(resolved.phases, base, layer);
  const selectedContextNames = [...contextSelection.names];

  warnAll([
    ...contextSelection.warnings,
    ...toolSelection.warnings,
    ...skillSelection.warnings,
    ...phases.warnings,
  ]);

  const effectiveDefinition: AgentDefinition = {
    ...definition,
    tools: [...toolSelection.names],
    skills: [...skillSelection.names],
    phases: {
      entry: phases.entryPhaseId,
      select: [...phases.names],
    },
    contexts: selectedContextNames,
  };
  return {
    identity: config.identity,
    definition: effectiveDefinition,
    resources: {
      tools,
      coreToolNames,
      skills,
      phases: phases.registry,
      revisions: resolved.revisions,
      refs: {
        agent: inline ? [] : selectedRefs(resolved.refs.agent, [base.name]),
        tool: selectedRefs(resolved.refs.tool, tools.map(({ name }) => name)),
        skill: selectedRefs(resolved.refs.skill, skills.map(({ name }) => name)),
        phase: selectedRefs(resolved.refs.phase, [...phases.registry.phases.keys()]),
      },
    },
    contexts: contextSelection.selected,
    additionalContexts,
    resourceView: config.resourceView,
    ...(config.cwd === undefined ? {} : { cwd: config.cwd }),
    ...(config.maxAttempts === undefined ? {} : { maxAttempts: config.maxAttempts }),
    ...(config.generation === undefined ? {} : { generation: config.generation }),
    model: layer?.model ?? config.model,
    ...(config.stream === undefined ? {} : { stream: config.stream }),
  } as ConfigurationSnapshot;
}

/** Validate and canonicalize one configuration request before storage or resolution. */
export function normalizeAgentConfiguration(
  input: AgentConfiguration | ConfigurationSnapshot,
): NormalizedAgentConfiguration | ConfigurationSnapshot {
  if (isConfigurationSnapshot(input)) return input;
  if (isNormalizedAgentConfiguration(input)) return input;
  const validated = validateAgentConfiguration(input);
  if (isConfigurationSnapshot(validated)) return validated;
  const normalized = {
    ...validated,
    resourceView: validated.resourceView ?? { agents: [], tools: [], skills: [], phases: [] },
    ...(validated.generation === undefined
      ? {}
      : { generation: snapshotGenerationOptions(validated.generation) }),
  };
  const identity = input.identity ?? autoConfigurationIdentity(normalized);
  const result = { ...normalized, identity } as NormalizedAgentConfiguration;
  normalizedConfigurations.add(result);
  return result;
}

const normalizedConfigurations = new WeakSet<object>();

/** True for objects returned by {@link normalizeAgentConfiguration}. */
export function isNormalizedAgentConfiguration(
  config: AgentConfiguration | ConfigurationSnapshot,
): config is NormalizedAgentConfiguration {
  return normalizedConfigurations.has(config);
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** Copy one normalized Phase selection into a portable, JSON-safe value. */
function portablePhaseSelection(phases: PhaseSelection): PhaseSelection {
  return {
    ...(phases.entry === undefined ? {} : { entry: phases.entry }),
    ...(phases.select === undefined ? {} : { select: [...phases.select] }),
  };
}

/**
 * Derive a portable, JSON-serializable {@link AgentConfiguration} by stripping
 * machine-local `cwd` and non-serializable `stream` callbacks.
 */
export function portableAgentConfiguration(
  config: AgentConfiguration | ConfigurationSnapshot,
): AgentConfiguration {
  if (isConfigurationSnapshot(config)) {
    const def = config.definition;
    const inline: Record<string, unknown> = {
      identity: config.identity,
      model: config.model,
      resourceView: config.resourceView,
      prompt: def.prompt,
      ...(def.name !== undefined ? { name: def.name } : {}),
      ...(def.description !== undefined ? { description: def.description } : {}),
      ...(def.tools !== undefined ? { tools: [...def.tools] } : {}),
      ...(def.skills !== undefined ? { skills: [...def.skills] } : {}),
      ...(def.bundledSkills !== undefined ? { bundledSkills: [...def.bundledSkills] } : {}),
      ...(def.phases !== undefined ? { phases: portablePhaseSelection(def.phases) } : {}),
      ...(config.contexts.length > 0 ? { contexts: [...config.contexts] } : {}),
      ...(config.additionalContexts.length > 0 ? { additionalContexts: [...config.additionalContexts] } : {}),
      ...(config.maxAttempts !== undefined ? { maxAttempts: config.maxAttempts } : {}),
      ...(config.generation !== undefined ? { generation: config.generation } : {}),
    };
    return validateAgentConfiguration(inline as AgentConfiguration);
  }
  const { cwd: _cwd, stream: _stream, ...rest } = config;
  return validateAgentConfiguration(rest as AgentConfiguration);
}

export function configurationSnapshotDigest(
  config: AgentConfiguration | ConfigurationSnapshot,
): string {
  const { identity: _identity, stream: _stream, ...snapshot } = config;
  const serialized = serializeSnapshotValue(snapshot, new Set());
  return sha256Hex(canonicalJson(serialized as JsonValue));
}

export function serializeConfigurationSnapshotValue(
  config: AgentConfiguration | ConfigurationSnapshot,
): JsonValue {
  return serializeSnapshotValue(config, new Set()) as JsonValue;
}

export function serializeConfigurationSnapshot(
  config: AgentConfiguration | ConfigurationSnapshot,
): string {
  return canonicalJson(serializeConfigurationSnapshotValue(config));
}

export function hydrateConfigurationSnapshotValue(
  parsed: unknown,
): AgentConfiguration | ConfigurationSnapshot {
  if (!isRecord(parsed)) {
    throw new TypeError("Corrupted configuration snapshot: expected a JSON object.");
  }
  const resources = parsed.resources;
  if (isRecord(resources) && isRecord(resources.phases) && isRecord(resources.phases.phases)) {
    resources.phases.phases = new Map(Object.entries(resources.phases.phases));
  }
  if (isRecord(resources)) {
    if (!isConfigurationSnapshot(parsed)) {
      throw new TypeError("Corrupted configuration snapshot: invalid ConfigurationSnapshot shape.");
    }
    if (parsed.generation !== undefined) {
      validateAgentGenerationOptions(parsed.generation);
    }
    return parsed;
  }
  return validateAgentConfiguration(parsed as AgentConfiguration);
}

export function deserializeConfigurationSnapshot(
  serialized: string,
): AgentConfiguration | ConfigurationSnapshot {
  return hydrateConfigurationSnapshotValue(JSON.parse(serialized) as unknown);
}

/** Return an already-normalized configuration or snapshot, normalizing otherwise. */
export function ensureNormalizedConfiguration(
  config: AgentConfiguration | ConfigurationSnapshot,
): NormalizedAgentConfiguration | ConfigurationSnapshot {
  return isConfigurationSnapshot(config) || isNormalizedAgentConfiguration(config)
    ? config
    : normalizeAgentConfiguration(config);
}

export function configurationDigestKey(agentId: string, identity: string, digest: string): string {
  return `${agentId}\u0000${identity}\u0000${digest}`;
}

function serializeSnapshotValue(value: unknown, seen: Set<object>): JsonValue {
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("configuration contains a non-finite number");
    return value;
  }
  if (typeof value === "function" || value === undefined) return null;
  if (typeof value !== "object") throw new TypeError("configuration contains a non-serializable value");
  if (seen.has(value)) throw new TypeError("configuration contains a cycle");
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => serializeSnapshotValue(item, seen));
    }
    if (value instanceof Map) {
      const result: Record<string, JsonValue> = {};
      for (const [key, item] of [...value.entries()].sort(([left], [right]) =>
        String(left).localeCompare(String(right)))) {
        result[String(key)] = serializeSnapshotValue(item, seen);
      }
      return result;
    }
    const result: Record<string, JsonValue> = {};
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined || typeof item === "function") continue;
      result[key] = serializeSnapshotValue(item, seen);
    }
    return result;
  } finally {
    seen.delete(value);
  }
}

function autoConfigurationIdentity(input: AgentConfiguration): string {
  const { stream: _stream, identity: _identity, ...serializable } = input;
  const digest = sha256Hex(canonicalJson(serializeConfiguration(serializable))).slice(0, 32);
  return `auto:${digest}`;
}

export function snapshotGenerationOptions(
  generation: AgentGenerationOptions,
): AgentGenerationOptions {
  const picked = pickGenerationOptions(generation);
  return Object.freeze({
    ...picked,
    ...(picked.stopSequences === undefined
      ? {}
      : { stopSequences: Object.freeze([...picked.stopSequences]) }),
    ...(generation.providerOptions === undefined
      ? {}
      : { providerOptions: snapshotJsonValue(generation.providerOptions) }),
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

function serializeConfiguration(value: unknown): JsonValue {
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("config contains a non-finite number");
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => {
      if (item === undefined) throw new TypeError("config contains an undefined array element");
      return serializeConfiguration(item);
    });
  }
  if (typeof value === "object") {
    const result: Record<string, JsonValue> = {};
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue;
      result[key] = serializeConfiguration(item);
    }
    return result;
  }
  throw new TypeError("config contains a non-serializable value");
}

/** Whether one stored configuration is already a resolved snapshot. A snapshot
 * is used as it stands; a request is resolved against the current sources. */
export function isConfigurationSnapshot(
  config: unknown,
): config is ConfigurationSnapshot {
  if (!isRecord(config) || !isRecord(config.resources)) return false;
  if (
    !hasNonEmptyString(config.identity) ||
    !isRecord(config.definition) ||
    !hasNonEmptyString(config.definition.name) ||
    !hasNonEmptyString(config.definition.description) ||
    !hasNonEmptyString(config.definition.prompt) ||
    !isSnapshotModel(config.model) ||
    !isResourceView(config.resourceView) ||
    !Array.isArray(config.contexts) ||
    !Array.isArray(config.additionalContexts) ||
    !Array.isArray(config.resources.tools) ||
    !Array.isArray(config.resources.skills) ||
    !isResourceMap(config.resources.revisions) ||
    !isResourceMap(config.resources.refs)
  ) {
    return false;
  }
  return true;
}

const RESOURCE_KINDS = ["agent", "tool", "skill", "phase"] as const;
const RESOURCE_VIEW_KINDS = ["agents", "tools", "skills", "phases"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function isResourceMap(value: unknown): value is Record<string, unknown[]> {
  return isRecord(value) && RESOURCE_KINDS.every((kind) => Array.isArray(value[kind]));
}

function isResourceView(value: unknown): value is ResourceView {
  return isRecord(value) && RESOURCE_VIEW_KINDS.every((kind) =>
    Array.isArray(value[kind]) && value[kind].every(hasNonEmptyString));
}

function isSnapshotModel(value: unknown): value is ModelConfig | ModelRef {
  if (!isRecord(value) || !hasNonEmptyString(value.provider) || !hasNonEmptyString(value.id)) {
    return false;
  }
  const hasProtocol = Object.hasOwn(value, "protocol");
  const hasBaseUrl = Object.hasOwn(value, "baseUrl");
  if (hasProtocol !== hasBaseUrl) return false;
  return !hasProtocol || (hasNonEmptyString(value.protocol) && hasNonEmptyString(value.baseUrl));
}

function applyDefinitionLayer(base: AgentDefinition, layer: DefinitionLayer | undefined): AgentDefinition {
  if (!layer) return { ...base };
  return {
    ...base,
    ...(layer.description === undefined ? {} : { description: layer.description }),
    ...(layer.prompt === undefined ? {} : { prompt: layer.prompt }),
    ...(layer.model === undefined ? {} : { model: layer.model }),
  };
}

function deduplicateContexts(
  additional: readonly ContextCandidate[],
  existing: readonly ContextCandidate[] = [],
): ContextCandidate[] {
  const contexts: ContextCandidate[] = [];
  const seen = new Set(existing.map(({ name }) => name));
  for (const context of additional) {
    if (seen.has(context.name)) continue;
    seen.add(context.name);
    contexts.push(context);
  }
  return contexts;
}

function resolveLayeredSelection<T extends { name: string; core?: boolean }>(
  kind: "Tool" | "Skill" | "Phase",
  candidates: readonly T[],
  base: readonly string[] | undefined,
  layer: readonly string[] | undefined,
  coreNames?: readonly string[],
): ResourceSelection<T> {
  const selected = selectResources({
    kind,
    candidates,
    selection: base,
    ...(coreNames === undefined ? {} : { coreNames }),
  });
  return layer === undefined
    ? selected
    : withWarnings(selectResources({
        kind,
        candidates,
        selection: layer,
        parent: [...selected.names],
        ...(coreNames === undefined ? {} : { coreNames }),
      }), selected.warnings);
}

function resolvePhases(
  candidates: readonly Phase[],
  base: AgentDefinition,
  layer: DefinitionLayer | undefined,
): Readonly<{
  registry: PhaseRegistry;
  names: ReadonlySet<string>;
  entryPhaseId: string | null;
  warnings: readonly string[];
}> {
  const coreCandidates = candidates.map((phase) =>
    CORE_PHASE_NAMES.has(phase.name) ? { ...phase, core: true } : phase);
  const baseSelection = base.phases;
  const layerSelection = layer?.phases === undefined
    ? undefined
    : optionalPhaseSelection(layer.phases, "config.definition.layer.phases");
  const narrowed = resolveLayeredSelection(
    "Phase",
    coreCandidates,
    baseSelection?.select,
    layerSelection?.select,
  );
  const byName = new Map(narrowed.selected.map((phase) => [phase.name, phase]));
  const selectedValues = [
    ...CORE_PHASE_ORDER.flatMap((name) => {
      const phase = byName.get(name);
      return phase && narrowed.names.has(name) ? [{ ...phase, core: true }] : [];
    }),
    ...narrowed.selected.filter(({ name }) => !CORE_PHASE_NAMES.has(name)),
  ];
  const requestedEntry = layerSelection !== undefined
    && Object.hasOwn(layerSelection, "entry")
    && layerSelection.entry !== undefined
    ? layerSelection.entry
    : baseSelection?.entry ?? null;
  const warnings = [...narrowed.warnings];
  const entryPhaseId = resolveEntryPhase(requestedEntry, narrowed.names, selectedValues, warnings);
  return {
    registry: {
      phases: new Map(selectedValues.map((phase) => [phase.name, phase])),
      entryPhaseId,
    },
    names: narrowed.names,
    entryPhaseId,
    warnings,
  };
}

function resolveEntryPhase(
  requested: string | null,
  selectedNames: ReadonlySet<string>,
  selectedPhases: readonly Phase[],
  warnings: string[],
): string | null {
  const defaultAvailable = selectedNames.has(DEFAULT_PHASE_ID);
  let entry: string | null;
  if (requested !== null && selectedNames.has(requested)) {
    entry = requested;
  } else {
    if (requested !== null) {
      warnings.push(`Phase entry "${requested}" is not available and will be skipped.`);
    }
    const routable = selectedPhases.filter(isAutoInvocablePhase);
    entry = defaultAvailable
      ? DEFAULT_PHASE_ID
      : routable.length === 1
        ? routable[0]!.name
        : null;
  }
  return entry;
}

function warnAll(messages: readonly string[]): void {
  for (const message of messages) console.warn(message);
}

function withWarnings<T extends { name: string; core?: boolean }>(
  selection: ResourceSelection<T>,
  warnings: readonly string[],
): ResourceSelection<T> {
  return {
    ...selection,
    warnings: [...warnings, ...selection.warnings],
  };
}

function selectedRefs(refs: readonly ResourceRef[], names: readonly string[]): readonly ResourceRef[] {
  const selected = new Set(names);
  return refs.filter(({ name }) => selected.has(name));
}

function findRehydratedResource<T extends { name: string }>(
  name: string,
  candidates: readonly T[],
  candidateRefs: readonly ResourceRef[],
  pinnedRefs: readonly ResourceRef[],
): T | undefined {
  const pinnedSourceId = pinnedRefs.find((ref) => ref.name === name)?.sourceId;
  if (pinnedSourceId !== undefined) {
    const exactIndex = candidateRefs.findIndex(
      (ref) => ref.name === name && ref.sourceId === pinnedSourceId,
    );
    if (exactIndex !== -1 && candidates[exactIndex]) {
      return candidates[exactIndex];
    }
  }
  return candidates.find((candidate) => candidate.name === name);
}

/** Rehydrate non-serializable tool.execute and phase.run functions on a
 * JSON-deserialized ConfigurationSnapshot from the live ResourceRegistry.
 * Returns the original snapshot reference untouched when all functions exist. */
function rehydrateConfigurationSnapshot(
  registry: ResourceRegistry,
  snapshot: ConfigurationSnapshot,
): ConfigurationSnapshot {
  const needsToolRehydration = snapshot.resources.tools.some(
    (tool) => typeof tool.execute !== "function",
  );
  const phaseMap = snapshot.resources.phases?.phases;
  const needsPhaseRehydration =
    phaseMap instanceof Map
    && [...phaseMap.values()].some(
      (phase) => typeof phase.run !== "function" && typeof phase.extensionFactory !== "function",
    );

  if (!needsToolRehydration && !needsPhaseRehydration) return snapshot;

  const resolved = registry.resolveView(snapshot.resourceView);
  let toolsChanged = false;
  const tools = needsToolRehydration
    ? snapshot.resources.tools.map((tool) => {
        if (typeof tool.execute === "function") return tool;
        const live = findRehydratedResource(
          tool.name,
          resolved.tools,
          resolved.refs.tool,
          snapshot.resources.refs.tool,
        );
        if (!live || typeof live.execute !== "function") return tool;
        toolsChanged = true;
        return tool.core === true || CORE_TOOL_NAMES.has(tool.name)
          ? { ...live, core: true }
          : live;
      })
    : snapshot.resources.tools;

  let phasesChanged = false;
  let phases = snapshot.resources.phases;
  if (needsPhaseRehydration && phases) {
    const rehydratedEntries: [string, Phase][] = [];
    for (const [id, phase] of phases.phases.entries()) {
      if (typeof phase.run === "function" || typeof phase.extensionFactory === "function") {
        rehydratedEntries.push([id, phase]);
        continue;
      }
      const live = findRehydratedResource(
        phase.name,
        resolved.phases,
        resolved.refs.phase,
        snapshot.resources.refs.phase,
      );
      if (!live || (typeof live.run !== "function" && typeof live.extensionFactory !== "function")) {
        rehydratedEntries.push([id, phase]);
        continue;
      }
      phasesChanged = true;
      rehydratedEntries.push([
        id,
        phase.core === true || CORE_PHASE_NAMES.has(phase.name)
          ? { ...live, core: true }
          : live,
      ]);
    }
    if (phasesChanged) {
      phases = {
        ...phases,
        phases: new Map(rehydratedEntries),
      };
    }
  }

  if (!toolsChanged && !phasesChanged) return snapshot;

  return {
    ...snapshot,
    resources: {
      ...snapshot.resources,
      ...(toolsChanged ? { tools } : {}),
      ...(phasesChanged && phases ? { phases } : {}),
    },
  };
}
