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
import type { Phase } from "../harness/phases/types";
import type { Skill } from "../protocol";
import { createCorePhases } from "../harness/phases/core-phases";
import { createRouteTool } from "../harness/tools/route-tool";
import type { Tool } from "./contracts";
import {
  ResourceRegistry,
  type ResourceDiagnostic,
  type ResourceLoadInput,
  type ResourceKind,
  type ResourceUnloadInput,
} from "./resource-registry";

export type ExtensionContribution = LoadedExtension;
export type ExtensionLoadInput = Readonly<{
  directory?: string;
  values?: readonly ExtensionContribution[];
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
  skipped?: readonly ResourceDiagnostic[];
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
    for (const extension of extensions) {
      try {
        await this.runner.loadExtensions([extension]);
        active.push(extension.name);
      } catch (error) {
        errors.push({
          path: extension.path,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    this.runner.bind();
    this.frozen = true;
    return { active, errors };
  }

  tools(): readonly RegisteredTool[] {
    return this.runner.getAllRegisteredTools();
  }

  phases(): readonly Phase[] {
    return this.runner.getPhases();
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

  constructor(private readonly extensions: RuntimeExtensionLifetime = new RuntimeExtensionLifetime()) {
    super();
    this.extensions.onResourceChange((kind) => this.recommit(kind));
  }

  private recommit(kind: "tool" | "phase" | "skill"): Promise<void> {
    const next = this.commitQueue.then(async () => {
      const entries: (readonly [string, unknown])[] = kind === "tool"
        ? this.extensions.tools().map((tool) => [tool.sourceId, adaptExtensionTool(tool)] as const)
        : kind === "phase"
          ? this.extensions.registeredPhases().map((reg) => [reg.sourceId, this.extensions.extensionRunner.adaptToPhase(reg)] as const)
          : this.extensions.registeredSkills().map((reg) => [reg.sourceId, reg.definition] as const);
      const bySource = new Map<string, unknown[]>();
      for (const [sourceId, value] of entries) bySource.set(sourceId, [...(bySource.get(sourceId) ?? []), value]);

      const known = this.knownSources.get(kind) ?? new Set<string>();
      this.knownSources.set(kind, known);
      for (const [sourceId, values] of bySource) {
        known.add(sourceId);
        if (kind === "tool") await this.load({ kind, sourceId, values: values as Tool[] });
        else if (kind === "phase") await this.load({ kind, sourceId, values: values as Phase[] });
        else await this.load({ kind, sourceId, values: values as Skill[] });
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

  override async load(input: ResourceLoadInput): Promise<import("./resource-registry").LoadResult> {
    const phaseSourceId = input.kind === "phase"
      && input.sourceId !== "rowan.extensions"
      && !input.sourceId.startsWith("rowan.extensions:")
      ? input.sourceId
      : undefined;
    if (phaseSourceId !== undefined) {
      await this.extensions.extensionRunner.deactivatePhasesForSource(phaseSourceId);
    }
    const result = await super.load(input);
    if (phaseSourceId !== undefined) {
      const phases = this.resolveView({
        agents: [],
        tools: [],
        skills: [],
        phases: [phaseSourceId],
      }).phases;
      for (const phase of phases) {
        await this.extensions.extensionRunner.activatePhase(phase, undefined, phaseSourceId);
      }
    }
    return result;
  }

  override async unload(input: ResourceUnloadInput): Promise<import("./resource-registry").LoadResult> {
    if (input.kind === "phase") {
      await this.extensions.extensionRunner.deactivatePhasesForSource(input.sourceId);
    }
    return super.unload(input);
  }

  /** Install Rowan-owned implicit resources before any host source is read. */
  async ensureCoreResources(): Promise<void> {
    await this.replaceImplicit("tool", "rowan.core", [createRouteTool([]) as unknown as import("./contracts").Tool]);
    await this.replaceImplicit("phase", "rowan.core", createCorePhases());
  }

  async loadExtensions(input: readonly LoadedExtension[] | ExtensionLoadInput): Promise<ExtensionActivationResult> {
    const loaded = Array.isArray(input)
      ? { extensions: [...(input as readonly LoadedExtension[])], errors: [] as Array<{ path: string; error: string }> }
      : (() => {
          const descriptor = input as ExtensionLoadInput;
          return descriptor.directory
            ? loadExtensionsFromPath(descriptor.directory)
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
      revision: `extensions:${Date.now()}`,
      registered: result.active,
      skipped: normalized.errors.map((error) => ({
        kind: "invalid",
        sourceId: "rowan.extensions",
        path: error.path,
        message: error.error,
      })),
    };
  }

  get extensionRunner(): import("../extensions").ExtensionRunner {
    return this.extensions.extensionRunner;
  }

  get extensionTools(): readonly RegisteredTool[] { return this.extensions.tools(); }

  get extensionPhases(): readonly Phase[] { return this.extensions.phases(); }

  async closeExtensions(): Promise<void> {
    await this.extensions.close();
  }
}

function adaptExtensionTool(input: RegisteredTool): import("./contracts").Tool {
  const definition = input.definition;
  return {
    name: definition.name,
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
