import {
  createExtensionRunner,
  type ExtensionRunner,
} from "../extensions";
import type {
  LoadedExtension,
  RegisteredPhase,
  RegisteredSkill,
  RegisteredTool,
} from "../extensions";
import { loadExtensionsFromPath } from "../extensions/loader";
import type { PhaseDefinition } from "../harness/phases/types";
import type { Skill } from "../protocol";
import { COMPACT_PHASE_ID, createCorePhases } from "../harness/phases/core-phases";
import { createRouteTool } from "../harness/tools/route-tool";
import {
  builtinPhaseBindings,
  createPhaseBindingRegistry,
  type PhaseBinding,
  type PhaseBindingRegistry,
} from "./phase-bindings";
import {
  ResourceRegistry,
  type ResourceLoadInput,
  type ResourceKind,
  type ResourceUnloadInput,
  type SourceDiagnostic,
} from "./resource-registry";

export type ExtensionContribution = LoadedExtension;
export type ExtensionLoadInput = Readonly<{
  directory?: string;
  values?: readonly ExtensionContribution[];
  /** Host grant enabling Extension-registered Phase bundles to bind executable code. */
  allowExecutablePhases?: boolean;
}>;

export type ExtensionActivationError = Readonly<{
  path: string;
  error: string;
}>;

export type ExtensionActivationResult = Readonly<{
  active: readonly string[];
  errors: readonly ExtensionActivationError[];
  revision?: string;
  registered?: readonly string[];
  skipped?: readonly SourceDiagnostic[];
  warnings?: readonly SourceDiagnostic[];
}>;

export type ExtensionLifetimeErrorCode = "extensions_frozen" | "extensions_closed";

export class ExtensionLifetimeError extends Error {
  readonly code: ExtensionLifetimeErrorCode;

  constructor(code: ExtensionLifetimeErrorCode, message: string) {
    super(message);
    this.name = "ExtensionLifetimeError";
    this.code = code;
  }
}

/** Runtime-global Extension activation and lifetime boundary. */
export class RuntimeExtensionLifetime {
  private readonly runner: ExtensionRunner;
  private frozen = false;
  private closed = false;

  constructor(options: { cwd?: string; host?: import("../extensions").ExtensionHost } = {}) {
    this.runner = createExtensionRunner(options);
  }

  async activate(extensions: readonly LoadedExtension[]): Promise<ExtensionActivationResult> {
    if (this.closed) throw new ExtensionLifetimeError("extensions_closed", "The Extension Runtime has been closed.");
    if (this.frozen) throw new ExtensionLifetimeError("extensions_frozen", "Extensions are frozen until Runtime restart.");
    const active: string[] = [];
    const errors: ExtensionActivationError[] = [];
    const skipped: SourceDiagnostic[] = [];
    const warnings: SourceDiagnostic[] = [];
    for (const extension of extensions) {
      try {
        await this.runner.loadExtensions([extension]);
        active.push(extension.name);
      } catch (error) {
        errors.push({
          path: extension.path,
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        const diagnostics = this.runner.consumeActivationDiagnostics();
        skipped.push(...diagnostics.skipped);
        warnings.push(...diagnostics.warnings);
      }
    }
    this.runner.bind();
    this.frozen = true;
    return { active, errors, skipped, warnings };
  }

  tools(): readonly RegisteredTool[] {
    return this.runner.getAllRegisteredTools();
  }

  phases(): readonly PhaseDefinition[] {
    return this.runner.getRegisteredPhases().map((registration) => registration.definition);
  }

  registeredPhases(): readonly RegisteredPhase[] {
    return this.runner.getRegisteredPhases();
  }

  skills(): readonly Skill[] {
    return this.runner.getSkills();
  }

  registeredSkills(): readonly RegisteredSkill[] {
    return this.runner.getRegisteredSkills();
  }

  get extensionRunner(): ExtensionRunner {
    return this.runner;
  }

  get extensionHost(): import("../extensions").ExtensionHost {
    return this.runner.extensionHost;
  }

  onResourceChange(listener: (kind: "tool" | "phase" | "skill") => Promise<void> | void): () => void {
    return this.runner.onResourceChange(listener);
  }

  dropRunState(runId: string): void {
    this.runner.dropRunState(runId);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.runner.close();
  }
}

/** Bootstrap-only Registry facade; its Extension method disappears after init. */
export class RuntimeBootstrapRegistry extends ResourceRegistry {
  private readonly knownSources = new Map<ResourceKind, Set<string>>();
  private commitQueue: Promise<void> = Promise.resolve();
  /** In-memory Phase behaviour bindings for this Runtime. */
  readonly phaseBindings: PhaseBindingRegistry;

  constructor(private readonly extensions: RuntimeExtensionLifetime = new RuntimeExtensionLifetime()) {
    super();
    this.phaseBindings = createPhaseBindingRegistry({ host: extensions.extensionHost });
    this.extensions.onResourceChange((kind) => this.recommit(kind));
  }

  private recommit(kind: "tool" | "phase" | "skill"): Promise<void> {
    const next = this.commitQueue.then(async () => {
      const entries: (readonly [string, unknown])[] = kind === "tool"
        ? this.extensions.tools().map((tool) => [tool.sourceId, adaptExtensionTool(tool)] as const)
        : kind === "phase"
          ? this.extensions.registeredPhases().map((reg) => [
              reg.sourceId,
              reg.behavior === undefined
                ? reg.definition
                : { definition: reg.definition, behavior: reg.behavior },
            ] as const)
          : this.extensions.registeredSkills().map((reg) => [reg.sourceId, reg.definition] as const);
      const bySource = new Map<string, unknown[]>();
      for (const [sourceId, value] of entries) bySource.set(sourceId, [...(bySource.get(sourceId) ?? []), value]);

      const known = this.knownSources.get(kind) ?? new Set<string>();
      this.knownSources.set(kind, known);
      for (const [sourceId, values] of bySource) {
        known.add(sourceId);
        const executablePaths = kind === "phase"
          ? new Set(this.extensions.registeredPhases()
              .filter((reg) => reg.sourceId === sourceId && reg.directoryRegistration && reg.allowExecutablePhases)
              .map((reg) => reg.definition.filePath))
          : undefined;
        const input = {
          kind,
          sourceId,
          values,
          ...(executablePaths?.size ? { allowExecutablePhases: true } : {}),
        } as ResourceLoadInput;
        await this.loadSource(input, executablePaths);
      }
      for (const sourceId of [...known]) {
        if (bySource.has(sourceId)) continue;
        known.delete(sourceId);
        await this.unload({ kind, sourceId });
      }
    });
    this.commitQueue = next.catch(() => undefined);
    return next;
  }

  get extensionHost(): import("../extensions").ExtensionHost {
    return this.extensions.extensionHost;
  }

  protected override sourceCommitted(kind: ResourceKind, sourceId: string, revision: string): void {
    if (kind === "phase" || kind === "agent") this.publishPhaseBindings(kind, sourceId, revision);
  }

  override async unload(input: ResourceUnloadInput): Promise<import("./resource-registry").LoadResult> {
    const result = await super.unload(input);
    if (input.kind === "phase" || input.kind === "agent") {
      await this.phaseBindings.retireSource(input.sourceId, input.kind, "");
    }
    return result;
  }

  /** Install Rowan-owned implicit resources before any host source is read. */
  async ensureCoreResources(): Promise<void> {
    await this.replaceImplicit("tool", "rowan.core", [createRouteTool([]) as unknown as import("./contracts").Tool]);
    await this.replaceImplicit("phase", "rowan.core", createCorePhases());
    for (const binding of builtinPhaseBindings()) {
      this.phaseBindings.publish(
        { kind: "phase", sourceId: "rowan.core", name: COMPACT_PHASE_ID },
        "builtin",
        [binding],
      );
    }
  }

  async loadExtensions(input: readonly LoadedExtension[] | ExtensionLoadInput): Promise<ExtensionActivationResult> {
    const loaded = Array.isArray(input)
      ? { extensions: [...(input as readonly LoadedExtension[])], errors: [] as Array<{ path: string; error: string }> }
      : await (() => {
          const descriptor = input as ExtensionLoadInput;
          return descriptor.directory
            ? loadExtensionsFromPath(descriptor.directory, {
                allowExecutablePhases: descriptor.allowExecutablePhases === true,
              })
            : Promise.resolve({ extensions: [...(descriptor.values ?? [])], errors: [] as Array<{ path: string; error: string }> });
        })();
    const normalized = await loaded;
    const result = await this.extensions.activate(normalized.extensions);
    // Extension contributions are committed to their per-Scope sources.
    await this.recommit("tool");
    await this.recommit("phase");
    await this.recommit("skill");
    return {
      ...result,
      errors: [...result.errors, ...normalized.errors],
      revision: `extensions:${Date.now()}`,
      registered: result.active,
      skipped: result.skipped ?? [],
      warnings: result.warnings ?? [],
    };
  }

  get extensionRunner(): import("../extensions").ExtensionRunner {
    return this.extensions.extensionRunner;
  }

  get extensionTools(): readonly RegisteredTool[] { return this.extensions.tools(); }

  get extensionPhases(): readonly PhaseDefinition[] { return this.extensions.phases(); }

  async closeExtensions(): Promise<void> {
    await this.phaseBindings.close();
    await this.extensions.close();
  }

  private publishPhaseBindings(kind: "phase" | "agent", sourceId: string, revision: string): void {
    const view = this.resolveView({
      agents: kind === "agent" ? [sourceId] : [],
      tools: [],
      skills: [],
      phases: kind === "phase" ? [sourceId] : [],
    });
    const snapshots = kind === "phase"
      ? view.phases.filter(({ origin }) => origin.kind === "source" && origin.ref.sourceId === sourceId)
      : view.agents.flatMap((agent) => this.bundledPhaseSnapshots(agent, { kind, sourceId, name: agent.name }));
    const bindings: Array<PhaseBinding & { origin: import("./phase-bindings").PhaseOrigin }> = [];
    for (const snapshot of snapshots) {
      if (!snapshot.binding) continue;
      const binding = snapshot.binding.kind === "module"
        ? { ref: snapshot.binding, modulePath: snapshot.binding.id }
        : this.resolvePhaseBinding(snapshot.binding, sourceId, snapshot.definition.name);
      if (binding) bindings.push({ ...binding, origin: snapshot.origin });
    }
    this.phaseBindings.publish({ kind, sourceId, name: sourceId }, revision, bindings);
  }
}

function adaptExtensionTool(input: RegisteredTool): import("./contracts").Tool {
  const definition = input.definition;
  return {
    name: definition.name,
    version: definition.version,
    description: definition.description,
    parameters: definition.parameters as never,
    ...(definition.promptSnippet ? { promptSnippet: definition.promptSnippet } : {}),
    ...(definition.promptGuidelines ? { promptGuidelines: definition.promptGuidelines } : {}),
    ...(definition.kind ? { kind: definition.kind } : {}),
    ...(definition.annotations ? { annotations: definition.annotations } : {}),
    ...(definition._meta !== undefined ? { _meta: definition._meta } : {}),
    ...(definition.present ? { present: definition.present } : {}),
    execute: async (args, context, signal) => definition.execute(args, context, signal),
  };
}
