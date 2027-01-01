import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentId, JsonValue } from "../runtime-events";
import type {
  PhaseDefinition,
  PhaseExecutor,
  PhaseRunHandler,
} from "../harness/phases/types";
import { COMPACT_PHASE_ID, runCompactPhase } from "../harness/phases/core-phases";
import type { ResourceRef } from "../harness/resource-validation";
import type { ExtensionFactory } from "../extensions/api";
import { createExtensionRunner, type ExtensionHost, type ExtensionRunner } from "../extensions";
import { scopeKey } from "../extensions/host";
import type { ScopeRef } from "@mori-ai/models";
import type { LoopConfig } from "../loop/types";
import { canonicalJson } from "./json";

/** Where a Phase declaration came from. */
export type PhaseOrigin =
  | Readonly<{ kind: "source"; ref: ResourceRef }>
  | Readonly<{ kind: "agent"; owner: ResourceRef; phaseName: string }>
  | Readonly<{ kind: "inline"; phaseName: string }>;

/** Three-field binding reference shared by Phase and Tool snapshots. */
export type PhaseBindingRef = Readonly<{
  kind: "module" | "extension" | "builtin";
  id: string;
  version: string;
}>;

export type ToolBindingRef = PhaseBindingRef;

/** Immutable Phase declaration plus origin and pinned behaviour. */
export type PhaseSnapshot = Readonly<{
  definition: PhaseDefinition;
  origin: PhaseOrigin;
  binding?: PhaseBindingRef;
}>;

export type PhaseRegistrySnapshot = Readonly<{
  entryPhaseId: string | null;
  entries: readonly PhaseSnapshot[];
}>;

/** In-memory only: never persisted or exposed on snapshots. */
export type PhaseBinding =
  | Readonly<{ ref: PhaseBindingRef; run: PhaseRunHandler }>
  | Readonly<{ ref: PhaseBindingRef; factory: ExtensionFactory }>
  | Readonly<{ ref: PhaseBindingRef; modulePath: string }>;

type PublishedBinding = PhaseBinding & Readonly<{ origin?: PhaseOrigin }>;

export type PhaseActivationContext = Readonly<{
  agentId: AgentId;
  scope: ScopeRef;
  origin: PhaseOrigin;
  signal: AbortSignal;
}>;

export type PhaseActivationHooks = Pick<
  LoopConfig,
  "beforePhase" | "afterPhase" | "beforePrompt" | "beforeToolCall" | "afterToolCall"
>;

export type ActivatedPhase = Readonly<{
  executor: PhaseExecutor;
  hooks?: PhaseActivationHooks;
  dispose(): Promise<void>;
}>;

export interface PhaseBindingRegistry {
  publish(source: ResourceRef, revision: string, bindings: readonly PublishedBinding[]): void;
  resolve(ref: PhaseBindingRef, context: PhaseActivationContext): Promise<ActivatedPhase>;
  retireSource(sourceId: string, kind: "agent" | "phase", revision: string): Promise<void>;
  close(): Promise<void>;
}

export type PhaseBindingErrorCode =
  | "phase_binding_unavailable"
  | "tool_binding_unavailable"
  | "executable_load_failed";

export class PhaseBindingError extends Error {
  constructor(
    public readonly code: PhaseBindingErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "PhaseBindingError";
  }
}

const COMPACT_BINDING_VERSION = "1";

/** Versioned builtin behaviour for Rowan's `compact` Phase. */
export const COMPACT_PHASE_BINDING: PhaseBinding = Object.freeze({
  ref: Object.freeze({ kind: "builtin", id: COMPACT_PHASE_ID, version: COMPACT_BINDING_VERSION }),
  run: runCompactPhase,
});

export function builtinPhaseBindings(): readonly PhaseBinding[] {
  return [COMPACT_PHASE_BINDING];
}

/** The versioned builtin binding for one core Phase name, when it has one. */
export function builtinPhaseBindingFor(name: string): PhaseBindingRef | undefined {
  return builtinPhaseBindings().find((candidate) => candidate.ref.id === name)?.ref;
}

export function phaseBindingKey(ref: PhaseBindingRef): string {
  return canonicalJson([ref.kind, ref.id, ref.version]);
}

export function phaseOriginKey(origin: PhaseOrigin): string {
  return canonicalJson(origin as unknown as JsonValue);
}

function sourceKey(source: Pick<ResourceRef, "kind" | "sourceId">): string {
  return canonicalJson([source.kind, source.sourceId]);
}

type PublishedSource = {
  source: ResourceRef;
  revision: string;
  keys: Set<string>;
};

type ActivationRecord = {
  key: string;
  ref: PhaseBindingRef;
  binding: PhaseBinding;
  context: PhaseActivationContext;
  sourceKey: string;
  revision: string;
  leases: number;
  retired: boolean;
  disposed: boolean;
  activation?: Promise<ActivatedPhase>;
  activated?: ActivatedPhase;
  disposing?: Promise<void>;
  drainWaiters: Array<() => void>;
};

export type PhaseBindingRegistryOptions = {
  /** Working directory for an isolated Extension phase runner. */
  cwd?: string;
  /** Host consulted when an Extension Phase factory asks for namespaces. */
  host?: ExtensionHost;
  /** Test seam; production always imports jiti lazily on activation. */
  loadModule?: (modulePath: string) => Promise<unknown>;
};

async function loadModuleWithJiti(modulePath: string): Promise<unknown> {
  const { createJiti } = await import("jiti");
  const moduleUrl = import.meta.url;
  let alias: Record<string, string> = {};
  if (moduleUrl) {
    const agentSourcePath = fileURLToPath(new URL("../index.ts", moduleUrl));
    if (existsSync(agentSourcePath)) alias = { "@mori-ai/rowan-agent": agentSourcePath };
  }
  const jiti = createJiti(moduleUrl || process.cwd(), {
    fsCache: false,
    moduleCache: false,
    tryNative: false,
    alias,
  });
  return jiti.import(modulePath);
}

function moduleExports(mod: unknown): {
  run?: PhaseRunHandler;
  factory?: ExtensionFactory;
} {
  const namespace = mod && typeof mod === "object" ? mod as Record<string, unknown> : {};
  const exportedDefault = typeof mod === "function" ? mod : namespace.default;
  const run = namespace.run;
  const hasFactory = typeof exportedDefault === "function";
  const hasRun = typeof run === "function";
  if (hasFactory && hasRun) {
    throw new PhaseBindingError(
      "executable_load_failed",
      "Phase module cannot export both run and default.",
    );
  }
  return {
    ...(hasRun ? { run: run as PhaseRunHandler } : {}),
    ...(hasFactory ? { factory: exportedDefault as ExtensionFactory } : {}),
  };
}

function abortError(): Error {
  const error = new Error("Phase activation was cancelled.");
  error.name = "AbortError";
  return error;
}

function createRegistry(options: PhaseBindingRegistryOptions = {}): PhaseBindingRegistry {
  const loadModule = options.loadModule ?? loadModuleWithJiti;
  const bindings = new Map<string, { binding: PhaseBinding; sourceKey: string; revision: string }>();
  const published = new Map<string, PublishedSource>();
  const activations = new Map<string, ActivationRecord>();
  const retired = new Set<ActivationRecord>();
  let closed = false;

  function retireRecord(record: ActivationRecord): void {
    record.retired = true;
    retired.add(record);
    if (record.leases === 0) scheduleDispose(record);
  }

  function deletePublishedBinding(bindingKey: string): void {
    bindings.delete(bindingKey);
  }

  function scheduleDispose(record: ActivationRecord): void {
    if (record.disposing || record.disposed) return;
    record.disposing = (async () => {
      try {
        if (record.activation) await record.activation.catch(() => undefined);
        const activated = record.activated;
        if (activated) await activated.dispose();
      } finally {
        record.disposed = true;
        retired.delete(record);
        if (activations.get(record.key) === record) activations.delete(record.key);
        for (const wake of record.drainWaiters.splice(0)) wake();
      }
    })();
    void record.disposing.catch(() => undefined);
  }

  async function activate(
    binding: PhaseBinding,
    context: PhaseActivationContext,
  ): Promise<ActivatedPhase> {
    if (context.signal.aborted) throw abortError();
    if ("run" in binding) {
      return { executor: { kind: "handler", run: binding.run }, dispose: async () => {} };
    }
    if ("factory" in binding) {
      const phaseRunner = createExtensionRunner({
        cwd: options.cwd,
        ...(options.host ? { host: options.host } : {}),
      });
      try {
        const loaded = await phaseRunner.loadPhaseFactory({
          name: binding.ref.id,
          path: binding.ref.id,
          factory: binding.factory,
        });
        if (context.signal.aborted) {
          await loaded.dispose();
          await phaseRunner.close();
          throw abortError();
        }
        return {
          executor: loaded.run ? { kind: "handler", run: loaded.run } : { kind: "model" },
          hooks: phaseRunnerHooks(phaseRunner),
          dispose: async () => {
            await loaded.dispose();
            await phaseRunner.close();
          },
        };
      } catch (error) {
        if (error instanceof PhaseBindingError) throw error;
        if (error instanceof Error && error.name === "AbortError") throw error;
        await phaseRunner.close().catch(() => undefined);
        throw new PhaseBindingError(
          "executable_load_failed",
          `Phase factory "${binding.ref.id}" failed to activate: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    let mod: unknown;
    if (!context.signal.aborted) {
      let version: string | undefined;
      try {
        version = phaseModuleVersion(binding.modulePath);
      } catch {
        // Missing or unreadable artifacts cannot satisfy a pinned binding.
      }
      if (binding.ref.version !== version) {
        throw new PhaseBindingError("phase_binding_unavailable", `Phase module "${binding.modulePath}" no longer matches its pinned version.`);
      }
    }
    try {
      mod = await loadModule(binding.modulePath);
    } catch (error) {
      throw new PhaseBindingError(
        "executable_load_failed",
        `Phase module "${binding.modulePath}" failed to load: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (context.signal.aborted) throw abortError();
    const exported = moduleExports(mod);
    if (exported.run) {
      return { executor: { kind: "handler", run: exported.run }, dispose: async () => {} };
    }
    if (exported.factory) {
      return activate(
        { ref: binding.ref, factory: exported.factory },
        context,
      );
    }
    throw new PhaseBindingError(
      "executable_load_failed",
      `Phase module "${binding.modulePath}" must export a run() function or a default factory.`,
    );
  }

  return {
    publish(source, revision, sourceBindings) {
      if (closed) return;
      const key = sourceKey(source);
      const previous = published.get(key);
      const nextKeys = new Set<string>();
      for (const binding of sourceBindings) {
        const origin = binding.origin ?? { kind: "source", ref: source };
        const bindingKey = `${phaseOriginKey(origin)}:${phaseBindingKey(binding.ref)}`;
        bindings.set(bindingKey, { binding, sourceKey: key, revision });
        nextKeys.add(bindingKey);
      }
      for (const oldKey of previous?.keys ?? []) {
        if (nextKeys.has(oldKey)) continue;
        deletePublishedBinding(oldKey);
      }
      published.set(key, { source, revision, keys: nextKeys });
      for (const record of activations.values()) {
        if (record.sourceKey !== key) continue;
        if (record.revision === revision) continue;
        retireRecord(record);
      }
    },

    async resolve(ref, context) {
      if (closed) {
        throw new PhaseBindingError(
          "phase_binding_unavailable",
          `Phase binding "${ref.kind}:${ref.id}@${ref.version}" is unavailable: registry is closed.`,
        );
      }
      const origin: PhaseOrigin = ref.kind === "builtin"
        ? { kind: "source", ref: { kind: "phase", sourceId: "rowan.core", name: ref.id } }
        : context.origin;
      const bindingKey = `${phaseOriginKey(origin)}:${phaseBindingKey(ref)}`;
      const publishedBinding = bindings.get(bindingKey);
      if (!publishedBinding) {
        throw new PhaseBindingError("phase_binding_unavailable",
          `Phase binding "${ref.kind}:${ref.id}@${ref.version}" is not registered for its pinned origin.`);
      }
      const key = canonicalJson([bindingKey, phaseOriginKey(context.origin), context.agentId, scopeKey(context.scope)]);
      let record = activations.get(key);
      if (!record || record.disposed || record.retired) {
        record = {
          key,
          ref,
          binding: publishedBinding.binding,
          context,
          sourceKey: publishedBinding.sourceKey,
          revision: publishedBinding.revision,
          leases: 0,
          retired: false,
          disposed: false,
          drainWaiters: [],
        };
        activations.set(key, record);
      }
      record.leases += 1;
      if (!record.activation) {
        record.activation = activate(record.binding, context).then(
          (activated) => {
            record!.activated = activated;
            return activated;
          },
        );
      }
      let activated: ActivatedPhase;
      try {
        activated = await record.activation;
      } catch (error) {
        retireRecord(record);
        releaseLease(record);
        throw error;
      }
      if (context.signal.aborted) {
        releaseLease(record);
        throw abortError();
      }
      let released = false;
      const target = record;
      return {
        ...activated,
        dispose: async () => {
          if (released) return;
          released = true;
          releaseLease(target);
        },
      };
    },

    async retireSource(sourceId, kind, revision) {
      const targetSourceKey = sourceKey({ kind, sourceId });
      const pending: Promise<void>[] = [];
      const retire = (record: ActivationRecord) => {
        retireRecord(record);
        if (record.disposing) pending.push(record.disposing);
      };
      for (const record of new Set([...activations.values(), ...retired])) {
        if (record.sourceKey === targetSourceKey && record.revision !== revision) retire(record);
      }
      for (const [key, entry] of [...published]) {
        if (entry.source.kind === kind && entry.source.sourceId === sourceId && entry.revision !== revision) {
          published.delete(key);
          for (const bindingKey of entry.keys) deletePublishedBinding(bindingKey);
        }
      }
      await Promise.allSettled(pending);
    },

    async close() {
      if (closed) return;
      closed = true;
      const pending: Promise<void>[] = [];
      for (const record of new Set([...activations.values(), ...retired])) {
        record.retired = true;
        if (record.leases === 0) {
          scheduleDispose(record);
          if (record.disposing) pending.push(record.disposing);
          continue;
        }
        pending.push(new Promise<void>((resolve) => record.drainWaiters.push(resolve)));
      }
      await Promise.allSettled(pending);
      activations.clear();
      bindings.clear();
      published.clear();
    },
  };

  function releaseLease(record: ActivationRecord): void {
    if (record.leases > 0) record.leases -= 1;
    if (record.leases === 0) {
      if (record.retired || closed) scheduleDispose(record);
    }
  }
}

export function phaseRunnerHooks(runner: ExtensionRunner): PhaseActivationHooks {
  return {
    beforePhase: (phaseId, input) => runner.emitBeforePhase(phaseId, input),
    afterPhase: (phaseId, output) => runner.emitAfterPhase(phaseId, output),
    beforePrompt: (phaseId, input) => runner.emitBeforePrompt(phaseId, input),
    beforeToolCall: (input) =>
      runner.emitBeforeToolCall(input.tool, input.args, input.context as never) as never,
    afterToolCall: (input) =>
      runner.emitAfterToolCall(input.tool, input.result, input.context as never),
  };
}

export function createPhaseBindingRegistry(
  options?: PhaseBindingRegistryOptions,
): PhaseBindingRegistry {
  return createRegistry(options);
}

/** Resolve the executor for one Phase snapshot. Unbound declarations stay model-driven. */
export async function resolvePhaseExecutor(
  phase: PhaseSnapshot,
  bindings: PhaseBindingRegistry,
  context: PhaseActivationContext,
): Promise<ActivatedPhase> {
  if (!phase.binding) {
    return { executor: { kind: "model" }, dispose: async () => {} };
  }
  return bindings.resolve(phase.binding, context);
}

/** Locate the first executable entry (index.ts then index.js) inside a Phase directory. */
export function discoverPhaseModule(directory: string): string | undefined {
  for (const candidate of ["index.ts", "index.js"]) {
    const fullPath = join(directory, candidate);
    if (existsSync(fullPath)) return fullPath;
  }
  return undefined;
}

export function phaseModuleDirectory(filePath: string): string {
  return dirname(filePath);
}

export function phaseModuleVersion(modulePath: string, authorizedRoot?: string): string {
  const root = dirname(modulePath);
  const canonicalModule = realpathSync(modulePath);
  const entry = basename(modulePath);
  const fromAuthorizedRoot = authorizedRoot === undefined ? "" : relative(realpathSync(authorizedRoot), canonicalModule);
  if (canonicalModule !== join(realpathSync(root), entry)
    || isAbsolute(fromAuthorizedRoot) || fromAuthorizedRoot === ".." || fromAuthorizedRoot.startsWith(`..${sep}`)) {
    throw new Error("Phase module resolves outside its registered path.");
  }
  const digest = createHash("sha256");
  const visit = (directory: string, prefix: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name))) {
      const path = join(directory, entry.name);
      const relative = `${prefix}${entry.name}`;
      if (entry.isDirectory()) visit(path, `${relative}/`);
      else if (entry.isFile() && !/^(PHASE|SKILL)\.md$/.test(entry.name)) {
        const bytes = readFileSync(path);
        digest.update(`${relative.length}:${relative}:${bytes.length}:`).update(bytes);
      } else if (entry.isSymbolicLink()) {
        throw new Error(`Symbolic link "${relative}" is not allowed in a Phase module artifact.`);
      }
    }
  };
  digest.update(`${entry}\0`);
  visit(root, "");
  return digest.digest("hex");
}
