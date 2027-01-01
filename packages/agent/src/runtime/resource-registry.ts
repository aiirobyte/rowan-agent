import type { AgentDefinition } from "../harness/definitions";
import { assertAgentDefinition, loadAgents } from "../harness/definitions";
import { loadPhases } from "../harness/phases/loader";
import type { PhaseDefinition } from "../harness/phases/types";
import { CORE_PHASE_NAMES } from "../harness/phases/core-phases";
import { loadSkills } from "../harness/skills";
import type { Skill } from "../protocol";
import type { Tool, ToolDeclaration, ToolSnapshot } from "./contracts";
import type { ExtensionFactory } from "../extensions/api";
import type { PhaseRunHandler } from "../harness/phases/types";
import {
  builtinPhaseBindingFor,
  discoverPhaseModule,
  phaseModuleDirectory,
  phaseModuleVersion,
  type PhaseBinding,
  type PhaseBindingRef,
  type PhaseOrigin,
  type PhaseSnapshot,
} from "./phase-bindings";
import { CORE_TOOL_NAMES } from "./core-tools";
import { assertJsonValue, copyJsonValue, canonicalJson } from "./json";
import { statSync } from "node:fs";
import { dirname } from "node:path";
import {
  RESOURCE_NAME_PATTERN,
  type LoadResult,
  type ResourceDiagnostic,
  type ResourceKind,
  type ResourceRef,
  type ResourceSourceId,
  type SourceDiagnostic,
} from "../harness/resource-validation";

export type { AgentDefinition } from "../harness/definitions";
export type {
  FileResourceKind,
  LoadResult,
  ResourceDiagnostic,
  ResourceDiagnosticCode,
  ResourceLoadOptions,
  ResourceLoadResult,
  ResourceLoader,
  ResourceKind,
  ResourceOwner,
  ResourceRef,
  ResourceSourceId,
  SourceDiagnostic,
} from "../harness/resource-validation";

export type ResourceView = Readonly<{
  agents: readonly ResourceSourceId[];
  tools: readonly ResourceSourceId[];
  skills: readonly ResourceSourceId[];
  phases: readonly ResourceSourceId[];
}>;

type ResourceSourceInput<T> = Readonly<{
  sourceId: ResourceSourceId;
  directory?: string;
  values?: readonly T[];
}>;

export type PhaseRegistrationValue =
  | PhaseDefinition
  | Readonly<{
      definition: PhaseDefinition;
      behavior:
        | Readonly<{ kind: "handler"; id: string; version: string; run: PhaseRunHandler }>
        | Readonly<{ kind: "factory"; id: string; version: string; factory: ExtensionFactory }>;
    }>;

export type ResourceLoadInput =
  | (ResourceSourceInput<AgentDefinition> & Readonly<{
      kind: "agent"; allowExecutablePhases?: boolean; allowCorePhaseOverrides?: boolean;
    }>)
  | (ResourceSourceInput<PhaseRegistrationValue> & Readonly<{
      kind: "phase"; names?: Readonly<Record<string, string>>; allowExecutablePhases?: boolean; allowCorePhaseOverrides?: boolean;
    }>)
  | (ResourceSourceInput<Skill> & Readonly<{ kind: "skill" }>)
  | Readonly<{ kind: "tool"; sourceId: ResourceSourceId; values: readonly Tool[]; directory?: never }>;

export type ResourceUnloadInput = Readonly<{
  kind: ResourceKind;
  sourceId: ResourceSourceId;
}>;

export type ResolvedResourceView = Readonly<{
  agents: readonly AgentDefinition[];
  tools: readonly ToolSnapshot[];
  skills: readonly Skill[];
  phases: readonly PhaseSnapshot[];
  revisions: Readonly<Record<ResourceKind, readonly string[]>>;
  refs: Readonly<Record<ResourceKind, readonly ResourceRef[]>>;
}>;

export type ResourceRegistryErrorCode =
  | "invalid_source_id"
  | "invalid_resource_name"
  | "resource_collision"
  | "resource_input_missing"
  | "resource_directory_not_supported"
  | "unknown_resource_source"
  | "implicit_source_protected";

export class ResourceRegistryError extends Error {
  readonly code: ResourceRegistryErrorCode;

  constructor(code: ResourceRegistryErrorCode, message: string) {
    super(message);
    this.name = "ResourceRegistryError";
    this.code = code;
  }
}

type NamedResource = Readonly<{ name: string }>;
type RegistryValue = AgentDefinition | Tool | Skill | PhaseRegistrationValue;

type SourceRecord<T extends RegistryValue = RegistryValue> = Readonly<{
  kind: ResourceKind;
  sourceId: ResourceSourceId;
  revision: string;
  values: readonly T[];
  directory?: string;
  modules: ReadonlyMap<string, PhaseBindingRef>;
  allowCorePhaseOverrides: boolean;
}>;

const SOURCE_ID = /^[A-Za-z0-9](?:[A-Za-z0-9._:/-]|%[0-9A-F]{2})*$/;

/**
 * Runtime Resource Registry source transaction and view resolver.
 */
export class ResourceRegistry {
  private readonly sources = new Map<ResourceKind, Map<ResourceSourceId, SourceRecord>>();
  /** Sources registered by the bootstrap boundary (currently Extensions). */
  private readonly implicitSources = new Map<ResourceKind, ResourceSourceId[]>();
  /** Live executable tools keyed by their three-field binding reference. */
  private readonly liveTools = new Map<string, Tool>();
  private readonly liveToolKeysBySource = new Map<string, Set<string>>();
  /** In-memory Phase behaviours keyed by their three-field binding reference. */
  private readonly phaseBehaviorBindings = new Map<string, PhaseBinding>();
  private readonly phaseBehaviorKeysBySource = new Map<string, Set<string>>();
  private revisionSequence = 0;

  /** Resolve the live Tool implementation for a snapshot binding. */
  resolveToolBinding(ref: PhaseBindingRef, origin: ResourceRef): Tool | undefined {
    return this.liveTools.get(canonicalJson([origin.sourceId, ref.kind, ref.id, ref.version]));
  }

  /** Resolve the registered Phase behaviour for a snapshot binding. */
  resolvePhaseBinding(ref: PhaseBindingRef, sourceId: string, name: string): PhaseBinding | undefined {
    return this.phaseBehaviorBindings.get(canonicalJson([sourceId, name, ref.kind, ref.id, ref.version]));
  }

  isImplicitSource(kind: ResourceKind, sourceId: ResourceSourceId): boolean {
    return this.hasImplicit(kind, sourceId);
  }

  sourceDirectory(kind: ResourceKind, sourceId: ResourceSourceId | undefined): string | undefined {
    if (!sourceId) return undefined;
    return this.sources.get(kind)?.get(sourceId)?.directory;
  }

  findAgentInSource(sourceId: ResourceSourceId, name: string): AgentDefinition | undefined {
    const source = this.sources.get("agent")?.get(sourceId);
    if (!source) return undefined;
    return (source.values as readonly AgentDefinition[]).find((agent) => agent.name === name);
  }

  toolSnapshotsInSource(sourceId: ResourceSourceId): readonly ToolSnapshot[] {
    const source = this.sources.get("tool")?.get(sourceId);
    if (!source) return [];
    return (source.values as readonly Tool[]).map((tool) => toToolSnapshot(tool, sourceId));
  }

  skillsInSource(sourceId: ResourceSourceId): readonly Skill[] {
    const source = this.sources.get("skill")?.get(sourceId);
    if (!source) return [];
    return source.values as readonly Skill[];
  }

  phaseSnapshotsInSource(sourceId: ResourceSourceId): readonly PhaseSnapshot[] {
    const source = this.sources.get("phase")?.get(sourceId);
    if (!source) return [];
    return (source.values as readonly PhaseRegistrationValue[]).map((value) => {
      const def = phaseDefinitionOf(value);
      return toPhaseSnapshot(value, sourceId, source.modules.get(def.filePath));
    });
  }

  private forgetBindings(kind: ResourceKind, sourceId: string): void {
    if (kind === "tool") {
      const keys = this.liveToolKeysBySource.get(sourceId);
      if (keys) {
        for (const key of keys) this.liveTools.delete(key);
        this.liveToolKeysBySource.delete(sourceId);
      }
      return;
    }
    if (kind !== "phase") return;
    const keys = this.phaseBehaviorKeysBySource.get(sourceId);
    if (keys) {
      for (const key of keys) this.phaseBehaviorBindings.delete(key);
      this.phaseBehaviorKeysBySource.delete(sourceId);
    }
  }

  private rememberBindings(kind: ResourceKind, sourceId: string, values: readonly RegistryValue[]): void {
    this.forgetBindings(kind, sourceId);
    if (kind === "tool") {
      const keys = new Set<string>();
      for (const value of values as readonly Tool[]) {
        const ref = toolBindingRef(value);
        const key = canonicalJson([sourceId, ref.kind, ref.id, ref.version]);
        this.liveTools.set(key, value);
        keys.add(key);
      }
      if (keys.size > 0) this.liveToolKeysBySource.set(sourceId, keys);
      return;
    }
    if (kind !== "phase") return;
    const keys = new Set<string>();
    for (const value of values as readonly PhaseRegistrationValue[]) {
      const registration = phaseBehaviorOf(value);
      if (!registration) continue;
      const { behavior } = registration;
      const ref: PhaseBindingRef = { kind: "extension", id: behavior.id, version: behavior.version };
      const key = canonicalJson([sourceId, registration.definition.name, ref.kind, ref.id, ref.version]);
      this.phaseBehaviorBindings.set(
        key,
        behavior.kind === "handler"
          ? { ref, run: behavior.run }
          : { ref, factory: behavior.factory },
      );
      keys.add(key);
    }
    if (keys.size > 0) this.phaseBehaviorKeysBySource.set(sourceId, keys);
  }

  async load(input: ResourceLoadInput): Promise<LoadResult> {
    return this.loadSource(input);
  }

  protected async loadSource(input: ResourceLoadInput, extensionPaths?: ReadonlySet<string>): Promise<LoadResult> {
    assertSourceId(input.sourceId);
    if (input.kind === "tool") {
      if (input.directory !== undefined) {
        throw new ResourceRegistryError("resource_directory_not_supported", "Tool sources accept inline values only.");
      }
      return this.commit("tool", input.sourceId, input.values, [], []);
    }
    const nameMap = input.kind === "phase" ? input.names : undefined;
    if (nameMap !== undefined && input.directory === undefined) {
      throw new ResourceRegistryError("resource_input_missing", "Phase name mapping requires a directory source.");
    }
    const collected = await this.collect(
      input.kind,
      input as ResourceSourceInput<RegistryValue>,
      nameMap,
    );
    const modules = new Map<string, PhaseBindingRef>();
    const skipped = [...collected.skipped];
    const allowCorePhaseOverrides = input.kind !== "skill" && (input.allowCorePhaseOverrides ?? input.directory === undefined);
    const values = collected.values.flatMap((value, index): RegistryValue[] => {
      if (input.kind === "skill") return [value];
      const agent = input.kind === "agent" ? value as AgentDefinition : undefined;
      const phases = agent?.bundledPhases ?? (agent ? [] : [phaseDefinitionOf(value as PhaseRegistrationValue)]);
      const accepted = phases.filter((phase) => {
        if (index >= collected.directoryCount && !extensionPaths?.has(phase.filePath)) return true;
        const diagnostic = { kind: "invalid" as const, resourceKind: "phase" as const, sourceId: input.sourceId, path: phase.filePath, name: phase.name };
        if (!allowCorePhaseOverrides && CORE_PHASE_NAMES.has(phase.name)) {
          skipped.push({ ...diagnostic, code: "core_override_disabled", message: `Core Phase "${phase.name}" cannot be replaced by this bundle.` });
          return false;
        }
        if (!input.allowExecutablePhases) return true;
        const modulePath = discoverPhaseModule(phaseModuleDirectory(phase.filePath));
        if (!modulePath) return true;
        try {
          const root = input.directory === undefined || statSync(input.directory).isDirectory()
            ? input.directory
            : dirname(input.directory);
          modules.set(phase.filePath, Object.freeze({ kind: "module", id: modulePath, version: phaseModuleVersion(modulePath, root) }));
          return true;
        } catch (error) {
          skipped.push({ ...diagnostic, code: "executable_load_failed", message: String(error) });
          return false;
        }
      });
      if (agent) return [agent.bundledPhases === undefined ? agent : { ...agent, bundledPhases: accepted }];
      return accepted.length ? [value] : [];
    });
    return this.commit(
      input.kind,
      input.sourceId,
      values,
      skipped,
      collected.warnings,
      {
        modules,
        allowCorePhaseOverrides,
        ...(input.directory === undefined ? {} : { directory: input.directory }),
      },
    );
  }

  async unload(input: ResourceUnloadInput): Promise<LoadResult> {
    assertSourceId(input.sourceId);
    if (this.hasImplicit(input.kind, input.sourceId)) {
      throw new ResourceRegistryError(
        "implicit_source_protected",
        `Implicit ${input.kind} source "${input.sourceId}" is managed by Runtime bootstrap.`,
      );
    }
    const bySource = this.sources.get(input.kind);
    const existing = bySource?.get(input.sourceId);
    if (!existing) {
      return {
        revision: this.nextRevision(input.kind, input.sourceId),
        registered: [],
        skipped: [],
        warnings: [],
      };
    }
    bySource!.delete(input.sourceId);
    this.forgetBindings(input.kind, input.sourceId);
    return {
      revision: this.nextRevision(input.kind, input.sourceId),
      registered: [],
      skipped: [],
      warnings: [],
    };
  }

  resolveView(view: ResourceView): ResolvedResourceView {
    const sourceIds = {
      agents: this.withImplicit("agent", view.agents),
      tools: this.withImplicit("tool", view.tools),
      skills: this.withImplicit("skill", view.skills),
      phases: this.withImplicit("phase", view.phases),
    };
    const agents = this.resolveKind("agent", sourceIds.agents) as AgentDefinition[];
    const liveTools = this.resolveKind("tool", sourceIds.tools) as Tool[];
    const skills = this.resolveKind("skill", sourceIds.skills) as Skill[];
    const phaseValues = this.resolveKind("phase", sourceIds.phases) as PhaseRegistrationValue[];
    const toolRefsByName = new Map<string, ResourceSourceId>();
    for (const ref of this.resolveRefs("tool", sourceIds.tools)) toolRefsByName.set(ref.name, ref.sourceId);
    const phaseRefsByName = new Map<string, ResourceSourceId>();
    for (const ref of this.resolveRefs("phase", sourceIds.phases)) phaseRefsByName.set(ref.name, ref.sourceId);
    const phaseRecords = this.sourcesFor("phase", sourceIds.phases);
    return {
      agents,
      tools: liveTools.flatMap((tool) => {
        const sourceId = toolRefsByName.get(tool.name);
        if (sourceId === undefined) return [];
        return [toToolSnapshot(tool, sourceId)];
      }),
      skills,
      phases: phaseValues.flatMap((value) => {
        const definition = phaseDefinitionOf(value);
        const sourceId = phaseRefsByName.get(definition.name);
        if (sourceId === undefined) return [];
        return [toPhaseSnapshot(value, sourceId,
          phaseRecords.find((source) => source.sourceId === sourceId)?.modules.get(definition.filePath))];
      }),
      revisions: {
        agent: this.resolveRevisions("agent", sourceIds.agents),
        tool: this.resolveRevisions("tool", sourceIds.tools),
        skill: this.resolveRevisions("skill", sourceIds.skills),
        phase: this.resolveRevisions("phase", sourceIds.phases),
      },
      refs: {
        agent: this.resolveRefs("agent", sourceIds.agents),
        tool: this.resolveRefs("tool", sourceIds.tools),
        skill: this.resolveRefs("skill", sourceIds.skills),
        phase: this.resolveRefs("phase", sourceIds.phases),
      },
    };
  }

  bundledPhaseSnapshots(agent: AgentDefinition, owner: ResourceRef): readonly PhaseSnapshot[] {
    const source = this.sources.get("agent")?.get(owner.sourceId);
    return (agent.bundledPhases ?? []).flatMap((definition): PhaseSnapshot[] => {
      if (CORE_PHASE_NAMES.has(definition.name) && source?.allowCorePhaseOverrides !== true) return [];
      const binding = source?.modules.get(definition.filePath);
      return [{
        definition,
        origin: { kind: "agent", owner, phaseName: definition.name },
        ...(binding ? { binding } : {}),
      }];
    });
  }

  /** Mark one already-loaded source as implicit for every Resource View. */
  protected markImplicit(kind: ResourceKind, sourceId: ResourceSourceId): void {
    assertSourceId(sourceId);
    const entries = this.implicitSources.get(kind) ?? [];
    if (!entries.includes(sourceId)) entries.push(sourceId);
    this.implicitSources.set(kind, entries);
  }

  protected sourceCommitted(_kind: ResourceKind, _sourceId: string, _revision: string): void {}

  /** Bootstrap-only helper for replacing an implicit contribution source. */
  protected async replaceImplicit<T extends RegistryValue>(
    kind: ResourceKind,
    sourceId: ResourceSourceId,
    values: readonly T[],
  ): Promise<LoadResult> {
    const result = await this.commit(kind, sourceId, values, [], []);
    this.markImplicit(kind, sourceId);
    return result;
  }

  protected hasImplicit(kind: ResourceKind, sourceId: ResourceSourceId): boolean {
    return this.implicitSources.get(kind)?.includes(sourceId) ?? false;
  }

  private withImplicit(kind: ResourceKind, sourceIds: readonly ResourceSourceId[]): ResourceSourceId[] {
    const combined = [...sourceIds];
    if (this.hasImplicit(kind, "rowan.core") && !combined.includes("rowan.core")) {
      combined.push("rowan.core");
    }
    return combined;
  }

  private async collect<T extends RegistryValue>(
    kind: Exclude<ResourceKind, "tool">,
    input: ResourceSourceInput<T>,
    nameMap?: Readonly<Record<string, string>>,
  ): Promise<{
    directoryCount: number;
    values: readonly T[];
    skipped: readonly SourceDiagnostic[];
    warnings: readonly SourceDiagnostic[];
  }> {
    const hasDirectory = input.directory !== undefined;
    const hasValues = input.values !== undefined;
    if (!hasDirectory && !hasValues) {
      throw new ResourceRegistryError(
        "resource_input_missing",
        `Resource source "${input.sourceId}" requires directory or values.`,
      );
    }
    if (!hasDirectory) {
      return {
        directoryCount: 0,
        values: input.values ?? [],
        skipped: [],
        warnings: [],
      };
    }

    const loaded = await this.loadDirectory(kind, input.directory!, input.sourceId,
      "allowExecutablePhases" in input && input.allowExecutablePhases === true);
    const discovered = kind === "phase" && nameMap
      ? loaded.values.map((value) => {
          const def = phaseDefinitionOf(value as PhaseRegistrationValue);
          const mapped = Object.hasOwn(nameMap, def.name) ? nameMap[def.name] : undefined;
          if (mapped === undefined || mapped === def.name) return value;
          const renamedDef = { ...def, name: mapped };
          const withBehavior = phaseBehaviorOf(value as PhaseRegistrationValue);
          return (withBehavior ? { ...withBehavior, definition: renamedDef } : renamedDef) as T;
        })
      : loaded.values;
    const values = [...discovered, ...(input.values ?? [])] as T[];
    return {
      directoryCount: loaded.values.length,
      values,
      skipped: loaded.skipped as readonly SourceDiagnostic[],
      warnings: loaded.warnings as readonly SourceDiagnostic[],
    };
  }

  private async loadDirectory(
    kind: Exclude<ResourceKind, "tool">,
    directory: string,
    sourceId: ResourceSourceId,
    allowExecutablePhases: boolean,
  ): Promise<{
    values: readonly RegistryValue[];
    skipped: readonly ResourceDiagnostic[];
    warnings: readonly ResourceDiagnostic[];
  }> {
    const options = { sourceId, allowExecutablePhases };
    if (kind === "agent") return await loadAgents(directory, options);
    if (kind === "phase") return await loadPhases(directory, options);
    return await loadSkills(directory, options);
  }

  private async commit<T extends RegistryValue>(
    kind: ResourceKind,
    sourceId: ResourceSourceId,
    values: readonly T[],
    skipped: readonly SourceDiagnostic[],
    warnings: readonly SourceDiagnostic[],
    grants?: { modules: ReadonlyMap<string, PhaseBindingRef>; allowCorePhaseOverrides: boolean; directory?: string },
  ): Promise<LoadResult> {
    assertSourceId(sourceId);
    const names = new Set<string>();
    for (const value of values) {
      if (kind === "agent") assertAgentDefinition(value);
      const name = resourceNameOf(kind, value);
      assertNamedResource({ name }, kind, sourceId);
      if (isImplicitCoreName(kind, name) && sourceId !== "rowan.core") {
        throw new ResourceRegistryError(
          "resource_collision",
          `${capitalize(kind)} resource "${name}" is reserved by Rowan core.`,
        );
      }
      if (kind === "phase" && (name === "continue" || name === "previous")) {
        throw new ResourceRegistryError(
          "resource_collision",
          `Phase resource "${name}" is reserved by Rowan routing controls.`,
        );
      }
      if (
        kind === "phase"
        && CORE_PHASE_NAMES.has(name)
        && sourceId !== "rowan.core"
        && grants?.allowCorePhaseOverrides !== true
      ) {
        throw new ResourceRegistryError(
          "resource_collision",
          `Phase resource "${name}" is a Rowan core Phase and requires allowCorePhaseOverrides.`,
        );
      }
      if (names.has(name)) {
        throw new ResourceRegistryError(
          "resource_collision",
          `Duplicate ${capitalize(kind)} resource "${name}" in source "${sourceId}".`,
        );
      }
      names.add(name);
    }

    const revision = this.nextRevision(kind, sourceId);
    const snapshottedValues = values.map((value) => snapshotResourceValue(kind, value));
    this.rememberBindings(kind, sourceId, snapshottedValues);
    const record: SourceRecord<T> = {
      kind,
      sourceId,
      revision,
      values: Object.freeze(snapshottedValues),
      ...(grants?.directory === undefined ? {} : { directory: grants.directory }),
      modules: grants?.modules ?? new Map(),
      allowCorePhaseOverrides: grants?.allowCorePhaseOverrides === true,
    };
    let bySource = this.sources.get(kind);
    if (!bySource) {
      bySource = new Map();
      this.sources.set(kind, bySource);
    }
    bySource.set(sourceId, record as SourceRecord);
    this.sourceCommitted(kind, sourceId, revision);
    return {
      revision,
      registered: values.map((value) => ({ kind, sourceId, name: resourceNameOf(kind, value) })),
      skipped,
      warnings,
    };
  }

  private resolveKind(kind: ResourceKind, sourceIds: readonly ResourceSourceId[]): RegistryValue[] {
    const names = new Set<string>();
    const values: RegistryValue[] = [];
    for (const source of this.sourcesFor(kind, sourceIds)) {
      for (const value of source.values) {
        const name = resourceNameOf(kind, value);
        if (names.has(name)) continue;
        names.add(name);
        values.push(value);
      }
    }
    return values;
  }

  private resolveRevisions(kind: ResourceKind, sourceIds: readonly ResourceSourceId[]): readonly string[] {
    return this.sourcesFor(kind, sourceIds).map(({ revision }) => revision);
  }

  private resolveRefs(kind: ResourceKind, sourceIds: readonly ResourceSourceId[]): readonly ResourceRef[] {
    const seenNames = new Set<string>();
    const refs: ResourceRef[] = [];
    for (const source of this.sourcesFor(kind, sourceIds)) {
      for (const value of source.values) {
        const name = resourceNameOf(kind, value);
        if (seenNames.has(name)) continue;
        seenNames.add(name);
        refs.push({ kind, sourceId: source.sourceId, name });
      }
    }
    return refs;
  }

  private sourcesFor(kind: ResourceKind, sourceIds: readonly ResourceSourceId[]): SourceRecord[] {
    const bySource = this.sources.get(kind);
    const seen = new Set<ResourceSourceId>();
    const sources: SourceRecord[] = [];
    for (const sourceId of sourceIds) {
      assertSourceId(sourceId);
      if (seen.has(sourceId)) continue;
      seen.add(sourceId);
      const source = bySource?.get(sourceId);
      if (!source) {
        continue;
      }
      sources.push(source);
    }
    return sources;
  }

  private nextRevision(kind: ResourceKind, sourceId: ResourceSourceId): string {
    this.revisionSequence += 1;
    return `${kind}:${sourceId}:${this.revisionSequence}`;
  }
}

function snapshotResourceValue<T extends RegistryValue>(kind: ResourceKind, value: T): T {
  if (kind === "agent") {
    assertJsonValue(value, "Agent definition");
    for (const phase of (value as AgentDefinition).bundledPhases ?? []) assertPhaseDeclaration(phase);
    return copyJsonValue(value) as T;
  }
  if (kind === "skill") {
    assertJsonValue(value, "Skill definition");
    return copyJsonValue(value) as T;
  }
  if (kind !== "phase") return value;
  const registration = value as PhaseRegistrationValue;
  const withBehavior = phaseBehaviorOf(registration);
  if (withBehavior) {
    return Object.freeze({
      ...withBehavior,
      behavior: Object.freeze({ ...withBehavior.behavior }),
      definition: snapshotPhaseDefinition(withBehavior.definition),
    }) as unknown as T;
  }
  return snapshotPhaseDefinition(registration as PhaseDefinition) as unknown as T;
}

function assertPhaseDeclaration(phase: PhaseDefinition): void {
  for (const key of ["run", "extensionFactory", "executor", "behavior", "skills"]) {
    if (Object.hasOwn(phase, key)) throw new TypeError(`Phase declaration cannot include "${key}".`);
  }
}

function snapshotPhaseDefinition(phase: PhaseDefinition): PhaseDefinition {
  assertJsonValue(phase, "Phase definition");
  assertPhaseDeclaration(phase);
  return copyJsonValue({
    ...phase,
    disableAutoInvocation: phase.disableAutoInvocation ?? false,
    disableImplicitInvocation: phase.disableImplicitInvocation ?? false,
  });
}

function phaseBehaviorOf(value: PhaseRegistrationValue): Readonly<{
  definition: PhaseDefinition;
  behavior:
    | Readonly<{ kind: "handler"; id: string; version: string; run: PhaseRunHandler }>
    | Readonly<{ kind: "factory"; id: string; version: string; factory: ExtensionFactory }>;
}> | undefined {
  if (
    typeof value === "object" && value !== null
    && "behavior" in value && "definition" in value
  ) {
    return value as Extract<PhaseRegistrationValue, { behavior: unknown }>;
  }
  return undefined;
}

function phaseDefinitionOf(value: PhaseRegistrationValue): PhaseDefinition {
  return phaseBehaviorOf(value)?.definition ?? value as PhaseDefinition;
}

function resourceNameOf(kind: ResourceKind, value: RegistryValue): string {
  return kind === "phase"
    ? phaseDefinitionOf(value as PhaseRegistrationValue).name
    : (value as NamedResource).name;
}

function toolBindingRef(tool: Tool): PhaseBindingRef {
  return {
    kind: CORE_TOOL_NAMES.has(tool.name) || tool.core === true ? "builtin" : "extension",
    id: tool.name,
    version: tool.version,
  };
}

export function toToolSnapshot(tool: Tool, sourceId: ResourceSourceId): ToolSnapshot {
  const { execute: _execute, present: _present, version: _version, parameters, ...rest } = tool;
  const definition: ToolDeclaration = {
    ...rest,
    parameters: JSON.parse(JSON.stringify(parameters)) as ToolDeclaration["parameters"],
  };
  return Object.freeze({
    definition: copyJsonValue(definition),
    origin: Object.freeze({ kind: "tool", sourceId, name: tool.name }),
    binding: Object.freeze(toolBindingRef(tool)),
  });
}

function toPhaseSnapshot(
  value: PhaseRegistrationValue,
  sourceId: ResourceSourceId,
  moduleBinding: PhaseBindingRef | undefined,
): PhaseSnapshot {
  const registration = phaseBehaviorOf(value);
  const definition = registration?.definition ?? value as PhaseDefinition;
  const origin: PhaseOrigin = Object.freeze({
    kind: "source",
    ref: Object.freeze({ kind: "phase", sourceId, name: definition.name }),
  });
  let binding = moduleBinding;
  if (registration) {
    binding = Object.freeze({
      kind: "extension",
      id: registration.behavior.id,
      version: registration.behavior.version,
    });
  }
  if (!binding && definition.core === true) {
    const builtin = builtinPhaseBindingFor(definition.name);
    if (builtin) binding = Object.freeze({ ...builtin });
  }
  return Object.freeze({
    definition,
    origin,
    ...(binding ? { binding } : {}),
  });
}

function assertSourceId(sourceId: string): void {
  if (typeof sourceId !== "string" || !SOURCE_ID.test(sourceId)) {
    throw new ResourceRegistryError("invalid_source_id", `Invalid resource source "${String(sourceId)}".`);
  }
}

function assertNamedResource(value: unknown, kind: ResourceKind, sourceId: ResourceSourceId): asserts value is NamedResource {
  if (!value || typeof value !== "object" || typeof (value as NamedResource).name !== "string") {
    throw new ResourceRegistryError("invalid_resource_name", `Invalid ${kind} resource in source "${sourceId}".`);
  }
  const name = (value as NamedResource).name;
  if (!RESOURCE_NAME_PATTERN.test(name)) {
    throw new ResourceRegistryError("invalid_resource_name", `Invalid ${capitalize(kind)} resource name "${name}".`);
  }
}

function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

/** Names reserved for Rowan's own execution machinery. The concrete route
 * Tool is assembled by the loop and cannot be shadowed by a host source. */
function isImplicitCoreName(kind: ResourceKind, name: string): boolean {
  return kind === "tool" && name === "route";
}
