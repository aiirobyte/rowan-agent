export { AgentRuntime } from "./runtime/durable-runtime";
export { InMemoryStore } from "./runtime/durable-store";
export { SqliteStore, type SqliteStoreOptions } from "./runtime/sqlite-durable-store";
export { ResourceRegistryError } from "./runtime/resource-registry";
export { ExtensionLifetimeError } from "./runtime/extension-lifetime";
export { RuntimeError, isRuntimeError } from "./runtime/errors";
export { mergeToolCall } from "./runtime/contracts";
export { loadSkill, loadSkills } from "./harness/skills";
export { loadPhase, loadPhases } from "./harness/phases/loader";
export { loadAgent, loadAgents } from "./harness/definitions";
export { requireSingleResource } from "./harness/resource-validation";
export {
  COMPACT_PHASE_ID,
  DEFAULT_PHASE_ID,
  STOP_PHASE_ID,
  createCompactPhase,
  createCorePhases,
  createDefaultPhase,
  createStopPhase,
} from "./harness/phases/core-phases";
export { loadExtensionsFromPath as loadExtensions } from "./extensions/loader";
export { InMemoryExtensionHost } from "./extensions/host";
export { parseAgentDefinition } from "./harness/definitions";
export { parseFrontmatter } from "./harness/loader";
export { createRuntimeCoreTools as createCoreTools } from "./runtime/core-tools";

import type { ExtensionActivationResult, ExtensionLoadInput } from "./runtime/extension-lifetime";
import type { LoadedExtension } from "./extensions";
import type { LoadResult, ResourceLoadInput, ResourceUnloadInput } from "./runtime/resource-registry";

export interface RuntimeBootstrapRegistry {
  load(input: ResourceLoadInput): Promise<LoadResult>;
  unload(input: ResourceUnloadInput): Promise<LoadResult>;
  loadExtensions(input: readonly LoadedExtension[] | ExtensionLoadInput): Promise<ExtensionActivationResult>;
}

export type { AgentGenerationOptions } from "./runtime/configuration-snapshot";
export type {
  AgentConfig,
  AgentRuntimeOptions,
  DurableStore,
  EntryPhaseSpec,
  ExecutionCheckpoint,
  ExecutionId,
  ExecutionToken,
  HistorySeed,
  ModelStreamResolution,
  ModelStreamResolveInput,
  ModelStreamResolver,
  ModelRetry,
  OpaqueId,
  Outcome,
  OwnerLease,
  OwnerToken,
  PortableWorkingSet,
  PortableWorkingSetSnapshot,
  WorkingSetAnchor,
  ResourceGrantEntry,
  RetentionResult,
  RunOptions,
  DurableRunOptions,
  ControlPhaseRunOptions,
  CreateAgentOptions,
  EphemeralAgentRunOptions,
  EphemeralRunOptions,
} from "./runtime/contracts";
export type {
  AnyRuntimeError,
  RuntimeErrorCode,
  RuntimeErrorDetails,
} from "./runtime/errors";
export type {
  ExtensionActivationError,
  ExtensionActivationResult,
  ExtensionContribution,
  ExtensionLoadInput,
  ExtensionLifetimeErrorCode,
} from "./runtime/extension-lifetime";
export type {
  ExtensionHost,
  HostApiExtension,
  HostApiKind,
  LoadExtensionsResult,
  LoadedExtension,
} from "./extensions";
export type { FrontmatterResult } from "./harness/loader";
export type { CoreToolContext } from "./harness/tools";
export type {
  FileResourceKind,
  LoadResult,
  ResourceDiagnostic,
  ResourceDiagnosticCode,
  ResourceLoadInput,
  ResourceLoadOptions,
  ResourceLoadResult,
  ResourceLoader,
  ResourceKind,
  ResourceOwner,
  ResourceRef,
  ResourceRegistryErrorCode,
  ResourceSourceId,
  ResourceUnloadInput,
  SourceDiagnostic,
} from "./runtime/resource-registry";
