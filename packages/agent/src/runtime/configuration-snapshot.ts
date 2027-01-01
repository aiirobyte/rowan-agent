import { createHash } from "node:crypto";
import { isAbsolute, relative, sep } from "node:path";
import {
  pickGenerationOptions,
  type JsonObject,
  type JsonValue,
  type ModelGenerationOptions,
  type ModelRef,
  type ScopeRef,
} from "@mori-ai/models";
import type { AgentDefinition, PhaseSelection, PhaseSelectionInput } from "../harness/definitions";
import { assertAgentDefinition, optionalPhaseSelection, optionalStringList } from "../harness/definitions";
import { normalizeSelectionEntries, selectResources, type ResourceSelection } from "../harness/resource-selection";
import type { PhaseDefinition } from "../harness/phases/types";
import {
  CORE_PHASE_ORDER,
  CORE_PHASE_NAMES,
  DEFAULT_PHASE_ID,
  isAutoInvocablePhase,
} from "../harness/phases/core-phases";
import { CORE_TOOL_NAMES, CORE_TOOL_ORDER, createRuntimeCoreTools } from "./core-tools";
import { extensionSourceId } from "../extensions/runner";
import type { Skill } from "../protocol";
import type {
  AgentConfig,
  ContextCandidate,
  ResourceGrantEntry,
  ToolSnapshot,
} from "./contracts";
import {
  normalizeContextCandidates,
  normalizeModelRef,
  normalizeScopeRef,
  validateAgentGenerationOptions,
} from "./contracts";
import type {
  PhaseRegistrySnapshot,
  PhaseSnapshot,
} from "./phase-bindings";
import {
  ResourceRegistry,
  ResourceRegistryError,
  toToolSnapshot,
  type ResourceView,
} from "./resource-registry";
import type { ResourceKind, ResourceRef } from "../harness/resource-validation";
import { validateMaxAttempts } from "../loop/types";
import { copyJsonValue, canonicalJson, isJsonValue } from "./json";
import { PhaseRouteTool } from "../harness/tools";

export type AgentGenerationOptions = ModelGenerationOptions & Readonly<{
  providerOptions?: JsonObject;
}>;

export type ConfigurationSnapshot = Readonly<{
  version: 1;
  definition: Pick<AgentDefinition, "name" | "description" | "prompt" | "metadata">;
  model: ModelRef;
  generation?: AgentGenerationOptions;
  contexts: readonly ContextCandidate[];
  maxAttempts?: number;
  resources: Readonly<{
    agent?: ResourceRef;
    tools: readonly ToolSnapshot[];
    skills: readonly Skill[];
    skillOrigins: readonly (ResourceRef | "inline")[];
    phases: PhaseRegistrySnapshot;
  }>;
}>;

export type ResolvedConfigurationResult = Readonly<{
  snapshot: ConfigurationSnapshot;
  sourceRevisions: Readonly<Record<ResourceKind, readonly string[]>>;
}>;

const AGENT_CONFIG_KEYS = new Set([
  "definition",
  "model",
  "generation",
  "contexts",
  "turnContexts",
  "maxAttempts",
  "overrides",
]);

const OVERRIDE_KEYS = new Set(["prompt", "tools", "skills", "phases"]);
const INLINE_DEFINITION_KEYS = new Set([
  "name",
  "description",
  "prompt",
  "tools",
  "skills",
  "bundledSkills",
  "bundledPhases",
  "phases",
  "contexts",
  "model",
  "metadata",
]);
const SNAPSHOT_KEYS = new Set([
  "version",
  "definition",
  "model",
  "generation",
  "contexts",
  "maxAttempts",
  "resources",
]);
const SNAPSHOT_DEFINITION_KEYS = new Set(["name", "description", "prompt", "metadata"]);
const SNAPSHOT_RESOURCES_KEYS = new Set(["agent", "tools", "skills", "skillOrigins", "phases"]);
const ALL_RESOURCE_KINDS: readonly ResourceKind[] = ["agent", "tool", "skill", "phase"];

/** Parse, validate and detach one 7-field {@link AgentConfig}. */
export function parseAgentConfig(value: unknown): AgentConfig {
  if (!isRecord(value)) throw new TypeError("config must be an object");
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || !AGENT_CONFIG_KEYS.has(key)) {
      throw new TypeError(`config has unsupported key "${String(key)}"`);
    }
  }
  const definition = parseConfigDefinition(value.definition);
  const model = value.model === undefined ? undefined : normalizeModelRef(value.model, "config.model");
  const generation = value.generation === undefined
    ? undefined
    : snapshotGenerationOptions(validateAgentGenerationOptions(value.generation));
  const contexts = normalizeContextCandidates(
    value.contexts as readonly ContextCandidate[] | undefined,
    "config.contexts",
  );
  const turnContexts = normalizeContextCandidates(
    value.turnContexts as readonly ContextCandidate[] | undefined,
    "config.turnContexts",
  );
  validateMaxAttempts(value.maxAttempts as number | undefined);
  const overrides = value.overrides === undefined ? undefined : parseConfigOverrides(value.overrides);

  return copyJsonValue({
    definition,
    ...(model === undefined ? {} : { model }),
    ...(generation === undefined ? {} : { generation }),
    ...(contexts === undefined ? {} : { contexts }),
    ...(turnContexts === undefined ? {} : { turnContexts }),
    ...(value.maxAttempts === undefined ? {} : { maxAttempts: value.maxAttempts as number }),
    ...(overrides === undefined ? {} : { overrides }),
  }) as AgentConfig;
}

function parseConfigDefinition(value: unknown): AgentConfig["definition"] {
  if (typeof value === "string") {
    const name = value.trim();
    if (name === "") throw new TypeError("config.definition must be non-empty");
    return name;
  }
  if (!isRecord(value)) throw new TypeError("config.definition must be a string, reference, or inline definition");
  const keys = Reflect.ownKeys(value);
  const hasSourceId = Object.hasOwn(value, "sourceId");
  const hasPrompt = Object.hasOwn(value, "prompt");
  if (hasSourceId && hasPrompt) {
    throw new TypeError("config.definition cannot mix sourceId reference and inline prompt fields");
  }
  if (hasSourceId) {
    if (keys.some((key) => key !== "sourceId" && key !== "name")) {
      throw new TypeError("config.definition reference may only contain sourceId and name");
    }
    if (typeof value.sourceId !== "string" || value.sourceId.trim() === "") {
      throw new TypeError("config.definition.sourceId must be non-empty");
    }
    if (typeof value.name !== "string" || value.name.trim() === "") {
      throw new TypeError("config.definition.name must be non-empty");
    }
    return { sourceId: value.sourceId.trim(), name: value.name.trim() };
  }
  if (!hasPrompt) {
    throw new TypeError("config.definition inline object requires prompt");
  }
  for (const key of keys) {
    if (typeof key !== "string" || !INLINE_DEFINITION_KEYS.has(key)) {
      throw new TypeError(`config.definition has unsupported key "${String(key)}"`);
    }
  }
  const name = value.name === undefined ? "inline" : requireNonEmptyString(value.name, "config.definition.name");
  const description = value.description === undefined
    ? name
    : requireNonEmptyString(value.description, "config.definition.description");
  const prompt = requireNonEmptyString(value.prompt, "config.definition.prompt");
  const normalized: Record<string, unknown> = {
    name,
    description,
    prompt,
    ...(value.tools === undefined ? {} : { tools: value.tools }),
    ...(value.skills === undefined ? {} : { skills: value.skills }),
    ...(value.bundledSkills === undefined ? {} : { bundledSkills: value.bundledSkills }),
    ...(value.bundledPhases === undefined ? {} : { bundledPhases: value.bundledPhases }),
    ...(value.phases === undefined ? {} : { phases: optionalPhaseSelection(value.phases, "config.definition.phases") }),
    ...(value.contexts === undefined ? {} : { contexts: value.contexts }),
    ...(value.model === undefined ? {} : { model: normalizeModelRef(value.model, "config.definition.model") }),
    ...(value.metadata === undefined ? {} : { metadata: value.metadata }),
  };
  assertAgentDefinition(normalized);
  if (normalized.bundledPhases !== undefined && !Array.isArray(normalized.bundledPhases)) {
    throw new TypeError("config.definition.bundledPhases must be an array");
  }
  return normalized as Extract<AgentConfig["definition"], { prompt: string }>;
}

function parseConfigOverrides(value: unknown): NonNullable<AgentConfig["overrides"]> {
  if (!isRecord(value)) throw new TypeError("config.overrides must be an object");
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || !OVERRIDE_KEYS.has(key)) {
      throw new TypeError(`config.overrides has unsupported key "${String(key)}"`);
    }
  }
  const overrides: {
    prompt?: string;
    tools?: readonly string[];
    skills?: readonly string[];
    phases?: PhaseSelection;
  } = {};
  if (value.prompt !== undefined) {
    overrides.prompt = requireNonEmptyString(value.prompt, "config.overrides.prompt");
  }
  for (const field of ["tools", "skills"] as const) {
    if (value[field] === undefined) continue;
    const list = optionalStringList(value[field], `config.overrides.${field}`);
    if (list !== undefined) {
      const normalized = normalizeSelectionEntries(list, field === "tools" ? "Tool" : "Skill");
      overrides[field] = normalized.map(({ name, remove }) => remove ? `-${name}` : name);
    }
  }
  if (value.phases !== undefined) {
    const phases = optionalPhaseSelection(value.phases, "config.overrides.phases");
    if (phases !== undefined) overrides.phases = phases;
  }
  return overrides;
}

/** Expand ordered host resource grant entries into one deduplicated ResourceView. */
export function expandResourceGrants(
  grants: readonly ResourceGrantEntry[] | undefined,
  isImplicit?: (kind: ResourceKind, sourceId: string) => boolean,
): ResourceView {
  const buckets: Record<ResourceKind, string[]> = { agent: [], tool: [], skill: [], phase: [] };
  const seen: Record<ResourceKind, Set<string>> = {
    agent: new Set(),
    tool: new Set(),
    skill: new Set(),
    phase: new Set(),
  };
  const push = (kind: ResourceKind, sourceId: string): void => {
    if (sourceId === "rowan.core" || sourceId === "rowan.inline" || isImplicit?.(kind, sourceId)) {
      throw new ResourceRegistryError(
        "implicit_source_protected",
        `Implicit ${kind} source "${sourceId}" cannot be granted explicitly.`,
      );
    }
    if (seen[kind].has(sourceId)) return;
    seen[kind].add(sourceId);
    buckets[kind].push(sourceId);
  };
  for (const entry of grants ?? []) {
    if (typeof entry === "string") {
      const sourceId = entry.trim();
      if (sourceId === "") throw new TypeError("Resource grant sourceId must be non-empty");
      for (const kind of ALL_RESOURCE_KINDS) push(kind, sourceId);
    } else if (Array.isArray(entry)) {
      const scope = normalizeScopeRef(entry, "resources grant scope");
      const sourceId = extensionSourceId(scope);
      for (const kind of ALL_RESOURCE_KINDS) push(kind, sourceId);
    } else if (isRecord(entry)) {
      if (typeof entry.sourceId !== "string" || entry.sourceId.trim() === "" || !Array.isArray(entry.kinds)) {
        throw new TypeError("Resource grant object must specify non-empty sourceId and kinds");
      }
      const sourceId = entry.sourceId.trim();
      for (const kind of entry.kinds) {
        if (!ALL_RESOURCE_KINDS.includes(kind as ResourceKind)) {
          throw new TypeError(`Invalid resource kind "${String(kind)}" in grant`);
        }
        push(kind as ResourceKind, sourceId);
      }
    } else {
      throw new TypeError("Invalid resource grant entry");
    }
  }
  return Object.freeze({
    agents: Object.freeze(buckets.agent),
    tools: Object.freeze(buckets.tool),
    skills: Object.freeze(buckets.skill),
    phases: Object.freeze(buckets.phase),
  });
}

/** Resolve one {@link AgentConfig} into one immutable 7-field {@link ConfigurationSnapshot}. */
export function resolveConfigurationSnapshot(
  registry: ResourceRegistry,
  input: AgentConfig,
  options: Readonly<{
    grants?: readonly ResourceGrantEntry[];
    view?: ResourceView;
    defaultModel?: ModelRef;
  }> = {},
): ResolvedConfigurationResult {
  const config = parseAgentConfig(input);
  const view = options.view ?? expandResourceGrants(options.grants, (kind, id) => registry.isImplicitSource(kind, id));
  const resolved = registry.resolveView(view);
  const warnings: string[] = [];

  let base: AgentDefinition;
  let agentRef: ResourceRef | undefined;
  const inline = typeof config.definition === "object" && "prompt" in config.definition;
  if (inline) {
    base = config.definition as AgentDefinition;
  } else if (typeof config.definition === "string") {
    const name = config.definition;
    const foundIndex = resolved.agents.findIndex((candidate) => candidate.name === name);
    if (foundIndex < 0) {
      throw new Error(`Agent Definition "${name}" is not available in the authorised resources.`);
    }
    base = resolved.agents[foundIndex]!;
    agentRef = resolved.refs.agent.find((ref) => ref.name === base.name);
  } else {
    const { sourceId, name } = config.definition;
    if (!view.agents.includes(sourceId)) {
      throw new Error(`Agent Source "${sourceId}" is not authorised.`);
    }
    const found = registry.findAgentInSource(sourceId, name);
    if (!found) {
      throw new Error(`Agent Definition "${sourceId}:${name}" is not available.`);
    }
    base = found;
    agentRef = { kind: "agent", sourceId, name: base.name };
  }

  const overrides = config.overrides;
  const effectivePrompt = overrides?.prompt ?? base.prompt;

  // Contexts
  const contextSelection = selectResources({
    kind: "Context",
    candidates: config.contexts ?? [],
    selection: inline ? undefined : base.contexts,
  });
  warnings.push(...contextSelection.warnings);

  // Tools (include materialized Core Tools directly in snapshot.resources.tools)
  const coreToolSnapshots = createRuntimeCoreTools().map((tool) => toToolSnapshot(tool, "rowan.core"));
  const toToolCandidate = (snap: ToolSnapshot, sourceId: string): QualifiedCandidate<ToolSnapshot> => ({
    name: snap.definition.name,
    core: snap.definition.core === true || CORE_TOOL_NAMES.has(snap.definition.name),
    sourceId,
    value: snap,
  });
  const allToolCandidates = buildQualifiedPool(
    view.tools,
    [
      ...resolved.tools.filter((s) => s.definition.name !== PhaseRouteTool).map((s) => toToolCandidate(s, s.origin.sourceId)),
      ...coreToolSnapshots.filter((s) => s.definition.name !== PhaseRouteTool).map((s) => toToolCandidate(s, "rowan.core")),
    ],
    (sourceId) => registry.toolSnapshotsInSource(sourceId)
      .filter((s) => s.definition.name !== PhaseRouteTool)
      .map((s) => toToolCandidate(s, sourceId)),
  );
  const toolSelection = resolveQualifiedLayeredSelection(
    "Tool",
    allToolCandidates,
    view.tools,
    base.tools,
    overrides?.tools,
    CORE_TOOL_ORDER,
  );
  warnings.push(...toolSelection.warnings);
  const tools = orderSelectedTools(toolSelection.selected);

  // Skills (selected shared skills + private agent bundledSkills, with aligned origins)
  const skillRefByName = new Map(resolved.refs.skill.map((ref) => [ref.name, ref]));
  const allSkillCandidates = buildQualifiedPool(
    view.skills,
    resolved.skills.flatMap((skill) => {
      const ref = skillRefByName.get(skill.name);
      return ref ? [{ name: skill.name, sourceId: ref.sourceId, value: { skill, ref } }] : [];
    }),
    (sourceId) => registry.skillsInSource(sourceId).map((skill) => ({
      name: skill.name,
      sourceId,
      value: { skill, ref: { kind: "skill" as const, sourceId, name: skill.name } },
    })),
  );
  const skillSelection = resolveQualifiedLayeredSelection(
    "Skill",
    allSkillCandidates,
    view.skills,
    base.skills,
    overrides?.skills,
  );
  warnings.push(...skillSelection.warnings);
  const privateSkillOrigin: ResourceRef | "inline" = agentRef ?? "inline";
  const privateSkills = (base.bundledSkills ?? []).map((skill) => ({
    skill: logicalizeSkill(skill, agentRef?.sourceId ?? "inline", registry.sourceDirectory("agent", agentRef?.sourceId)),
    origin: privateSkillOrigin,
  }));
  const { skills, skillOrigins } = mergeSkillsWithOrigins(
    skillSelection.selected.map(({ skill, ref }) => ({
      skill: logicalizeSkill(skill, ref.sourceId, registry.sourceDirectory("skill", ref.sourceId)),
      origin: ref as ResourceRef | "inline",
    })),
    privateSkills,
  );

  // Phases (private agent phases + visible source phases + core phases)
  const privatePhases: PhaseSnapshot[] = inline
    ? (base.bundledPhases ?? []).map((definition) => ({
        definition: logicalizePhase(definition, "inline", undefined),
        origin: { kind: "inline" as const, phaseName: definition.name },
      }))
    : (agentRef ? registry.bundledPhaseSnapshots(base, agentRef) : []).map((snap) => ({
        ...snap,
        definition: logicalizePhase(snap.definition, agentRef!.sourceId, registry.sourceDirectory("agent", agentRef!.sourceId)),
      }));
  const toPhaseCandidate = (snap: PhaseSnapshot, sourceId: string, logicalize = false): QualifiedCandidate<PhaseSnapshot> => ({
    name: snap.definition.name,
    core: snap.definition.core === true || CORE_PHASE_NAMES.has(snap.definition.name),
    sourceId,
    value: logicalize
      ? { ...snap, definition: logicalizePhase(snap.definition, sourceId, registry.sourceDirectory("phase", sourceId)) }
      : snap,
  });
  const allPhaseCandidates = buildQualifiedPool(
    view.phases,
    [
      ...privatePhases.map((snap) => toPhaseCandidate(snap, snap.origin.kind === "agent" ? snap.origin.owner.sourceId : "inline")),
      ...resolved.phases.map((snap) => toPhaseCandidate(snap, snap.origin.kind === "source" ? snap.origin.ref.sourceId : "rowan.core", true)),
    ],
    (sourceId) => registry.phaseSnapshotsInSource(sourceId).map((snap) => toPhaseCandidate(snap, sourceId, true)),
  );
  const phases = resolvePhases(allPhaseCandidates, view.phases, base, overrides);
  warnings.push(...phases.warnings);

  // Model resolution: request -> Definition -> Runtime default
  const baseModel = config.model
    ? normalizeModelRef(config.model, "config.model")
    : base.model ?? options.defaultModel;
  if (!baseModel) {
    throw new Error("No model configured on request, Agent Definition, or Runtime defaultModel.");
  }

  for (const warning of warnings) console.warn(warning);

  const snapshot: ConfigurationSnapshot = Object.freeze({
    version: 1,
    definition: Object.freeze({
      name: base.name,
      description: base.description,
      prompt: effectivePrompt,
      ...(base.metadata === undefined ? {} : { metadata: copyJsonValue(base.metadata) }),
    }),
    model: Object.freeze({ provider: baseModel.provider, id: baseModel.id }),
    ...(config.generation === undefined ? {} : { generation: snapshotGenerationOptions(config.generation) }),
    contexts: Object.freeze(contextSelection.selected.map((c) => copyJsonValue(c))),
    ...(config.maxAttempts === undefined ? {} : { maxAttempts: config.maxAttempts }),
    resources: Object.freeze({
      ...(agentRef === undefined ? {} : { agent: Object.freeze({ ...agentRef }) }),
      tools: Object.freeze(tools),
      skills: Object.freeze(skills),
      skillOrigins: Object.freeze(skillOrigins),
      phases: phases.registry,
    }),
  });

  return {
    snapshot,
    sourceRevisions: resolved.revisions,
  };
}

/** Choose `inputTurnContexts ?? configTurnContexts ?? []`, deduplicating by first name
 * and letting stable `contexts` names take precedence. */
export function resolveTurnContexts(
  stableContexts: readonly ContextCandidate[],
  configTurnContexts?: readonly ContextCandidate[],
  inputTurnContexts?: readonly ContextCandidate[],
): readonly ContextCandidate[] {
  const chosen = inputTurnContexts !== undefined ? inputTurnContexts : (configTurnContexts ?? []);
  const seen = new Set(stableContexts.map(({ name }) => name));
  const result: ContextCandidate[] = [];
  for (const candidate of chosen) {
    if (seen.has(candidate.name)) continue;
    seen.add(candidate.name);
    result.push(copyJsonValue(candidate));
  }
  return Object.freeze(result);
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function canonicalAgentConfigDigest(config: AgentConfig): string {
  const parsed = parseAgentConfig(config);
  return sha256Hex(canonicalJson(parsed as unknown as JsonValue));
}

export function configurationSnapshotDigest(snapshot: ConfigurationSnapshot): string {
  return sha256Hex(canonicalJson(serializeConfigurationSnapshotValue(snapshot)));
}

export function serializeConfigurationSnapshotValue(snapshot: ConfigurationSnapshot): JsonValue {
  return copyJsonValue(snapshot as unknown as JsonValue);
}

export function serializeConfigurationSnapshot(snapshot: ConfigurationSnapshot): string {
  return canonicalJson(serializeConfigurationSnapshotValue(snapshot));
}

export function hydrateConfigurationSnapshotValue(parsed: unknown): ConfigurationSnapshot {
  if (!isConfigurationSnapshot(parsed)) {
    throw new TypeError("Corrupted configuration snapshot: invalid ConfigurationSnapshot v1 shape.");
  }
  if (parsed.generation !== undefined) {
    validateAgentGenerationOptions(parsed.generation);
  }
  if (parsed.maxAttempts !== undefined) {
    validateMaxAttempts(parsed.maxAttempts);
  }
  return copyJsonValue(parsed as unknown as JsonValue) as unknown as ConfigurationSnapshot;
}

export function deserializeConfigurationSnapshot(serialized: string): ConfigurationSnapshot {
  return hydrateConfigurationSnapshotValue(JSON.parse(serialized) as unknown);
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
      : { providerOptions: copyJsonValue(JSON.parse(canonicalJson(generation.providerOptions)) as JsonObject) }),
  });
}

export function isConfigurationSnapshot(value: unknown): value is ConfigurationSnapshot {
  if (!isRecord(value)) return false;
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || !SNAPSHOT_KEYS.has(key)) return false;
  }
  if (value.version !== 1) return false;
  if (!isRecord(value.definition)) return false;
  for (const key of Reflect.ownKeys(value.definition)) {
    if (typeof key !== "string" || !SNAPSHOT_DEFINITION_KEYS.has(key)) return false;
  }
  if (
    !hasNonEmptyString(value.definition.name)
    || !hasNonEmptyString(value.definition.description)
    || !hasNonEmptyString(value.definition.prompt)
    || (value.definition.metadata !== undefined && (!isRecord(value.definition.metadata) || !isJsonValue(value.definition.metadata)))
  ) {
    return false;
  }
  if (!isStrictModelRef(value.model)) return false;
  if (!Array.isArray(value.contexts)) return false;
  if (value.maxAttempts !== undefined && (typeof value.maxAttempts !== "number" || !Number.isInteger(value.maxAttempts) || value.maxAttempts < 1)) {
    return false;
  }
  if (!isRecord(value.resources)) return false;
  for (const key of Reflect.ownKeys(value.resources)) {
    if (typeof key !== "string" || !SNAPSHOT_RESOURCES_KEYS.has(key)) return false;
  }
  if (
    !Array.isArray(value.resources.tools)
    || !Array.isArray(value.resources.skills)
    || !Array.isArray(value.resources.skillOrigins)
    || value.resources.skills.length !== value.resources.skillOrigins.length
    || !isPhaseRegistrySnapshot(value.resources.phases)
  ) {
    return false;
  }
  if (value.resources.agent !== undefined && !isResourceRef(value.resources.agent, "agent")) return false;
  return true;
}

// --- Internal helpers ---

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (!hasNonEmptyString(value)) throw new TypeError(`${field} must be a non-empty string`);
  return value.trim();
}

function isStrictModelRef(value: unknown): value is ModelRef {
  if (!isRecord(value)) return false;
  const keys = Reflect.ownKeys(value);
  return keys.length === 2
    && hasNonEmptyString(value.provider)
    && hasNonEmptyString(value.id);
}

function isResourceRef(value: unknown, kind?: ResourceKind): value is ResourceRef {
  if (!isRecord(value)) return false;
  return (kind === undefined ? ALL_RESOURCE_KINDS.includes(value.kind as ResourceKind) : value.kind === kind)
    && hasNonEmptyString(value.sourceId)
    && hasNonEmptyString(value.name);
}

function isPhaseRegistrySnapshot(value: unknown): value is PhaseRegistrySnapshot {
  if (!isRecord(value)) return false;
  const keys = Reflect.ownKeys(value);
  if (keys.some((key) => key !== "entryPhaseId" && key !== "entries")) return false;
  return (value.entryPhaseId === null || hasNonEmptyString(value.entryPhaseId))
    && Array.isArray(value.entries);
}

function toLogicalPath(filePath: string, sourceId: string, sourceDir: string | undefined, fallback: string): string {
  if (!isAbsolute(filePath)) return filePath;
  if (sourceDir) {
    const rel = relative(sourceDir, filePath).split(sep).join("/");
    if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
      return `${sourceId}:${rel}`;
    }
  }
  return `${sourceId}:${fallback}`;
}

function logicalizeSkill(skill: Skill, sourceId: string, sourceDir: string | undefined): Skill {
  const filePath = toLogicalPath(skill.filePath, sourceId, sourceDir, `${skill.name}/SKILL.md`);
  const baseDir = toLogicalPath(skill.baseDir, sourceId, sourceDir, skill.name);
  if (filePath === skill.filePath && baseDir === skill.baseDir) return copyJsonValue(skill);
  return copyJsonValue({ ...skill, filePath, baseDir });
}

function logicalizePhase(phase: PhaseDefinition, sourceId: string, sourceDir: string | undefined): PhaseDefinition {
  const filePath = toLogicalPath(phase.filePath, sourceId, sourceDir, `${phase.name}/PHASE.md`);
  const bundledSkills = phase.bundledSkills?.map((skill) => logicalizeSkill(skill, sourceId, sourceDir));
  return copyJsonValue({
    ...phase,
    filePath,
    ...(bundledSkills === undefined ? {} : { bundledSkills }),
  });
}

function mergeSkillsWithOrigins(
  selected: readonly { skill: Skill; origin: ResourceRef | "inline" }[],
  privateSkills: readonly { skill: Skill; origin: ResourceRef | "inline" }[],
): { skills: Skill[]; skillOrigins: (ResourceRef | "inline")[] } {
  const byName = new Map<string, { skill: Skill; origin: ResourceRef | "inline" }>();
  for (const item of selected) byName.set(item.skill.name, item);
  for (const item of privateSkills) byName.set(item.skill.name, item);
  const skills: Skill[] = [];
  const skillOrigins: (ResourceRef | "inline")[] = [];
  for (const entry of byName.values()) {
    skills.push(entry.skill);
    skillOrigins.push(entry.origin);
  }
  return { skills, skillOrigins };
}

type QualifiedCandidate<T> = Readonly<{
  name: string;
  core?: boolean;
  sourceId: string;
  value: T;
}>;

function buildQualifiedPool<T>(
  sourceIds: readonly string[],
  rawUnqualified: readonly QualifiedCandidate<T>[],
  bySourceFn: (sourceId: string) => readonly QualifiedCandidate<T>[],
): Readonly<{
  unqualified: readonly QualifiedCandidate<T>[];
  bySource: ReadonlyMap<string, ReadonlyMap<string, QualifiedCandidate<T>>>;
}> {
  const unqualified: QualifiedCandidate<T>[] = [];
  const seen = new Set<string>();
  for (const item of rawUnqualified) {
    if (seen.has(item.name)) continue;
    seen.add(item.name);
    unqualified.push(item);
  }
  const bySource = new Map<string, Map<string, QualifiedCandidate<T>>>();
  for (const sourceId of sourceIds) {
    bySource.set(sourceId, new Map(bySourceFn(sourceId).map((item) => [item.name, item])));
  }
  return { unqualified, bySource };
}

function splitQualifiedEntry(
  name: string,
  authorizedSourceIds: readonly string[],
): Readonly<{ sourceId: string; resourceName: string }> | undefined {
  // Match longest authorised sourceId prefix followed by ":"
  const sorted = [...authorizedSourceIds].sort((a, b) => b.length - a.length);
  for (const sourceId of sorted) {
    const prefix = `${sourceId}:`;
    if (name.startsWith(prefix) && name.length > prefix.length) {
      return { sourceId, resourceName: name.slice(prefix.length) };
    }
  }
  return undefined;
}

function resolveQualifiedLayeredSelection<T>(
  kind: "Tool" | "Skill" | "Phase",
  pool: Readonly<{
    unqualified: readonly QualifiedCandidate<T>[];
    bySource: ReadonlyMap<string, ReadonlyMap<string, QualifiedCandidate<T>>>;
  }>,
  authorizedSourceIds: readonly string[],
  baseSelection: readonly string[] | undefined,
  overrideSelection: readonly string[] | undefined,
  coreNames?: readonly string[],
): Readonly<{ selected: readonly T[]; names: ReadonlySet<string>; warnings: readonly string[] }> {
  // Rewrite qualified entries into effective candidates (replacing the winner for that name if selected)
  const effectiveByName = new Map<string, QualifiedCandidate<T>>(
    pool.unqualified.map((c) => [c.name, c]),
  );
  const warnings: string[] = [];

  const rewriteSelection = (
    selection: readonly string[] | undefined,
    allowNewSourceOverride: boolean,
  ): readonly string[] | undefined => {
    if (selection === undefined) return undefined;
    const entries = normalizeSelectionEntries(selection, kind);
    const rewritten: string[] = [];
    for (const entry of entries) {
      const qualified = splitQualifiedEntry(entry.name, authorizedSourceIds);
      if (!qualified) {
        rewritten.push(entry.remove ? `-${entry.name}` : entry.name);
        continue;
      }
      const candidate = pool.bySource.get(qualified.sourceId)?.get(qualified.resourceName);
      if (!candidate) {
        warnings.push(`${kind} "${entry.name}" is not available and will be skipped.`);
        continue;
      }
      if (!entry.remove && allowNewSourceOverride) {
        effectiveByName.set(candidate.name, candidate);
      }
      if (entry.remove) {
        const current = effectiveByName.get(candidate.name);
        if (current && current.sourceId === qualified.sourceId) {
          rewritten.push(`-${candidate.name}`);
        }
      } else {
        rewritten.push(candidate.name);
      }
    }
    return rewritten;
  };

  const baseRewritten = rewriteSelection(baseSelection, true);
  const baseResult = selectResources({
    kind,
    candidates: [...effectiveByName.values()],
    selection: baseRewritten,
    ...(coreNames === undefined ? {} : { coreNames }),
  });

  if (overrideSelection === undefined) {
    return {
      selected: baseResult.selected.map((c) => c.value),
      names: baseResult.names,
      warnings: [...warnings, ...baseResult.warnings],
    };
  }

  // Override can narrow monotonically; qualified positive entry in override can only select a surviving name
  const overrideRewritten = rewriteSelection(overrideSelection, false);
  const overrideResult = selectResources({
    kind,
    candidates: [...effectiveByName.values()],
    selection: overrideRewritten,
    parent: [...baseResult.names],
    ...(coreNames === undefined ? {} : { coreNames }),
  });

  return {
    selected: overrideResult.selected.map((c) => c.value),
    names: overrideResult.names,
    warnings: [...warnings, ...baseResult.warnings, ...overrideResult.warnings],
  };
}

function orderSelectedTools(selected: readonly ToolSnapshot[]): ToolSnapshot[] {
  const byName = new Map(selected.map((snap) => [snap.definition.name, snap]));
  const builtInSet = new Set<string>(CORE_TOOL_ORDER);
  return [
    ...CORE_TOOL_ORDER.flatMap((name) => {
      const snap = byName.get(name);
      if (!snap) return [];
      return snap.definition.core === true
        ? [snap]
        : [{ ...snap, definition: { ...snap.definition, core: true } }];
    }),
    ...selected.filter((snap) => snap.definition.core === true && !builtInSet.has(snap.definition.name)),
    ...selected.filter((snap) => snap.definition.core !== true && !builtInSet.has(snap.definition.name)),
  ];
}

function resolvePhases(
  pool: Readonly<{
    unqualified: readonly QualifiedCandidate<PhaseSnapshot>[];
    bySource: ReadonlyMap<string, ReadonlyMap<string, QualifiedCandidate<PhaseSnapshot>>>;
  }>,
  authorizedSourceIds: readonly string[],
  base: AgentDefinition,
  overrides: AgentConfig["overrides"],
): Readonly<{
  registry: PhaseRegistrySnapshot;
  names: ReadonlySet<string>;
  entryPhaseId: string | null;
  warnings: readonly string[];
}> {
  const baseSelection = base.phases;
  const overrideSelection = overrides?.phases === undefined
    ? undefined
    : optionalPhaseSelection(overrides.phases, "config.overrides.phases");
  const narrowed = resolveQualifiedLayeredSelection(
    "Phase",
    pool,
    authorizedSourceIds,
    baseSelection?.select,
    overrideSelection?.select,
  );
  const snapshotsByName = new Map(narrowed.selected.map((snap) => [snap.definition.name, snap]));
  const selectedNames = [
    ...CORE_PHASE_ORDER.flatMap((name) => narrowed.names.has(name) && snapshotsByName.has(name) ? [name] : []),
    ...narrowed.selected.map(({ definition }) => definition.name).filter((name) => !CORE_PHASE_NAMES.has(name)),
  ];
  const entries: PhaseSnapshot[] = selectedNames.flatMap((name) => {
    const snapshot = snapshotsByName.get(name);
    if (!snapshot) return [];
    const core = CORE_PHASE_NAMES.has(name) || snapshot.definition.core === true;
    return core === (snapshot.definition.core === true)
      ? [snapshot]
      : [{ ...snapshot, definition: { ...snapshot.definition, core: true } }];
  });
  const requestedEntry = overrideSelection !== undefined
    && Object.hasOwn(overrideSelection, "entry")
    && overrideSelection.entry !== undefined
    ? overrideSelection.entry
    : baseSelection?.entry ?? null;
  const warnings = [...narrowed.warnings];
  const entryPhaseId = resolveEntryPhase(
    requestedEntry,
    narrowed.names,
    entries.map(({ definition }) => definition),
    warnings,
  );
  return {
    registry: Object.freeze({
      entries: Object.freeze(entries),
      entryPhaseId,
    }),
    names: narrowed.names,
    entryPhaseId,
    warnings,
  };
}

function resolveEntryPhase(
  requested: string | null,
  selectedNames: ReadonlySet<string>,
  selectedPhases: readonly PhaseDefinition[],
  warnings: string[],
): string | null {
  const defaultAvailable = selectedNames.has(DEFAULT_PHASE_ID);
  if (requested !== null && selectedNames.has(requested)) {
    return requested;
  }
  if (requested !== null) {
    warnings.push(`Phase entry "${requested}" is not available and will be skipped.`);
  }
  const routable = selectedPhases.filter(isAutoInvocablePhase);
  return defaultAvailable
    ? DEFAULT_PHASE_ID
    : routable.length === 1
      ? routable[0]!.name
      : null;
}
