# 0015: Unified Resource Loading, Phase Binding and Simplified Runtime Config

Status: ready-for-agent

## Parent

[PRD-0012](../prd/0012-unified-resource-loading-phase-binding-and-simplified-runtime-config.md) · [ADR-0020](../adr/0020-unified-resource-loading-phase-binding-and-simplified-runtime-config.md)

## What to build

Implement S1 through S4 in order as one breaking release. Each slice must
build on its own. Start with a failing behavioural test, record the failure,
make it pass, delete the displaced path and rerun the checks. Keep the prior
slices green. Stop at a failed gate, fix the finding and repeat the gate.

Paths below use `src/`, `test/` and `scripts/` relative to `packages/agent/`.
Braces enumerate files. Commands run from the repository root. TypeScript
blocks specify the changed contracts. Reuse existing types and methods for
unlisted fields. Each symbol has one implementation.

`bun run build` type-checks all packages including tests. `bun run build:packages`
also checks the exact export lists. In the slice that breaks a caller, update
its imports, literals and expectations, including `src/{index,runtime}.ts`,
`src/runtime/index.ts`, `scripts/public-interface.ts`,
`test/public-exports.test.ts`, `test/fixtures/configuration.ts` and
`packages/cli/src/cli.ts` as affected. S4 verifies the complete surface.
Never introduce temporary aliases, dual readers, casts to conceal stale calls
or a second implementation to keep intermediate builds green.

Use the existing modules. The only new production file planned is
`src/runtime/phase-bindings.ts`. No wrapper files, speculative interfaces,
generic plugin framework, generated replacements or moving production logic
outside the measured tree. The initial tree at `06c849ec08d14e6117af27ede046c2c4b2dc7da4`
contains 79 files and 23,726 lines. Measure the cumulative delta after each
slice using the S4 command. The final delta must be negative.

Each `/reclaim-code-entropy` invocation below is a separate read-only review
of the actual slice diff, including new files, by an independent reviewer.
Supply its starting revision or worktree diff, the tests and the LOC delta.
Require file and line evidence for findings. The implementer fixes findings
and requests a fresh review until the reviewer returns `ENTROPY_GATE=CLEAN`.
A self-review or a printed success string cannot pass this gate.

## Acceptance criteria

### S1 — Unified Resource Discovery, Diagnostics and Symmetric Skills

**Files.** Modify `src/harness/{loader,resource-validation,definitions,skills}.ts`,
`src/harness/phases/{loader,types,index,core-phases}.ts`,
`src/harness/tools/route-tool.ts`, `src/loop/runners.ts`,
`src/extensions/{runner,types}.ts` and
`src/runtime/{resource-registry,extension-lifetime,configuration-snapshot,config-provider,turn-configuration}.ts`.
Put the shared discovery loop in `harness/loader.ts` and diagnostic types and
validation in `resource-validation.ts`. Keep marker-specific parsing beside
each existing parser. Add `loadAgent(s)` to `definitions.ts`. Create no files.

**Contract.** Move the existing Resource kind vocabulary to the shared
boundary. Keep `ResourceRef = Readonly<{ kind: ResourceKind; sourceId: string; name: string }>`.
Replace the declaration field `Phase.skills` with
`bundledSkills?: readonly Skill[]` now. S2 replaces `Phase` itself.

```ts
type FileResourceKind = "agent" | "phase" | "skill";
type ResourceKind = FileResourceKind | "tool";
type ResourceDiagnosticCode =
  | "path_missing" | "path_unreadable" | "expected_directory"
  | "invalid_marker" | "invalid_frontmatter" | "invalid_metadata"
  | "invalid_resource_name" | "reserved_name" | "duplicate_name"
  | "illegal_nesting" | "executable_disabled" | "executable_load_failed"
  | "core_override_disabled";
type ResourceOwner = Readonly<{ kind: FileResourceKind; name: string; path: string }>;
type ResourceDiagnostic = Readonly<{
  kind: "invalid" | "missing" | "collision";
  code: ResourceDiagnosticCode;
  resourceKind: ResourceKind;
  sourceId?: string;
  path: string;
  name?: string;
  owners?: readonly ResourceOwner[];
  relatedPath?: string;
  message: string;
}>;
type ResourceLoadOptions = Readonly<{ sourceId?: ResourceSourceId; signal?: AbortSignal }>;
type ResourceLoadResult<T> = Readonly<{
  values: readonly T[];
  skipped: readonly ResourceDiagnostic[];
  warnings: readonly ResourceDiagnostic[];
}>;
type SourceDiagnostic = ResourceDiagnostic & { readonly sourceId: string };
type LoadResult = Readonly<{
  revision: string;
  registered: readonly ResourceRef[];
  skipped: readonly SourceDiagnostic[];
  warnings: readonly SourceDiagnostic[];
}>;
type ResourceLoader<T> = (
  path: string, options?: ResourceLoadOptions
) => Promise<ResourceLoadResult<T>>;
declare const loadAgent: ResourceLoader<AgentDefinition>;
declare const loadAgents: ResourceLoader<AgentDefinition>;
declare const loadPhase: ResourceLoader<Phase>;
declare const loadPhases: ResourceLoader<Phase>;
declare const loadSkill: ResourceLoader<Skill>;
declare const loadSkills: ResourceLoader<Skill>;
declare function requireSingleResource<T>(result: ResourceLoadResult<T>): T;
```

Extend `ExtensionActivationResult` with `warnings?: readonly SourceDiagnostic[]`.
Use `skipped?: readonly SourceDiagnostic[]` for resource failures and keep
Extension import errors in `errors`. Represent paths relative to the requested
root using `/`, or the supplied path when that root is missing.

**Delete.** Remove `DirectoryValues`, `loadDirectoryValues`, `loadDirectoryValue`,
`loadBundledSkills`, `markerFor` and `isMissingPath` from the Registry.
Delete `resolveSkillPath`, `resolvePhasePath`, `loadPhaseSkills`,
`findResourceMarkers`, `invalidPhaseBundle`, `reloadPhases` and its re-export,
parallel `readdir` loops, direct-child Skill support, loader-created Maps and
entry selection. Remove `warnResourceDiagnostics`, its calls and loader
`console.warn` catches. Delete the old singular throw/return and plural
array/registry signatures. Preserve `PhaseContext.skills`, effective Agent
Skills and the existing content formatters.

**Tests.** Modify `test/{agent-definition,definition-metadata,extension-surface}.test.ts`,
`test/harness/{loader,resource-loading,phase-input,phase-metadata,route-tool-input}.test.ts`
and `test/runtime/{resource-registry,core-resources,extension-host-api}.test.ts`.
Replace flat positive fixtures in these tests with `skills/<id>/SKILL.md`.
Keep a flat tree only as a rejection case.

- [ ] All six loaders accept an exact marker or its directory. Singular missing marker returns zero with a diagnostic. Plural prefers a root marker even if malformed. Otherwise inspect direct child directories once, sorted by relative path using code-unit order. Ignore empty, unrelated and opaque host subtrees. Missing requested paths report `missing/path_missing`. Missing optional containers are silent. A file occupying a container reports `expected_directory`.
- [ ] Follow only Agent → `skills/` → Skill and Phase → `skills/` → Skill in S1. Reserve Agent `phases/` for S2. Check illegal markers at each resource boundary, including a marked direct child, a forbidden `phases/<id>/PHASE.md` under a Phase and a child under a Skill. Wrong-kind markers report `invalid_marker`, flat, repeated or deeper resources `illegal_nesting`. Never promote descendants or recurse through unrelated folders.
- [ ] Attribute read, YAML and validation failures to the smallest resource. Keep valid parents even with zero surviving children. Propagate cancellation, internal errors and systemic failures. Discard a malformed parent's descendants. Preserve the existing metadata vocabulary, Agent and Phase name/description defaults, required Skill description, JSON input and prompt-guideline validation. `PHASE.md` `skills:` stays host metadata. Frontmatter cannot supply bundles, Core status or behaviour.
- [ ] Trim names and compare case-sensitively. Enforce `/^[A-Za-z0-9][A-Za-z0-9._:-]*$/`, reserved Phases `previous` and `continue` and reserved Tool `route`. Directory mismatch, non-kebab spelling and overlong descriptions warn while retaining valid values. First valid sibling wins. Report subsequent duplicates as `collision/duplicate_name` with `relatedPath` pointing to the winner. Sort private arrays by name. Keep paths consistent within one scan, with outermost-first owners and stable diagnostic order.
- [ ] Standalone results include Source ID only when supplied. Registry load/unload supplies it on every diagnostic and returns both arrays even when empty. Register top-level refs only. Apply directory results as one replacement, including empty results for a missing root. Protect implicit Sources. Reject missing input, invalid explicit values, duplicates among values or across values and directory, and Tool directories atomically. Preserve the prior revision on rejection.
- [ ] Extension path registration requires exactly one valid parent. Forward child diagnostics to the caller's activation result and include diagnostics on failure. Keep selection warnings out of discovery. Assert no loader console output. Adapt CLI reads to `values` and diagnostics.

**Verify.**

```sh
bun test packages/agent/test/harness packages/agent/test/agent-definition.test.ts packages/agent/test/definition-metadata.test.ts packages/agent/test/extension-surface.test.ts
bun test packages/agent/test/runtime/resource-registry.test.ts packages/agent/test/runtime/core-resources.test.ts packages/agent/test/runtime/extension-host-api.test.ts
bun run build
bun run build:packages
```

- [ ] Run `/reclaim-code-entropy` read-only for S1. Require one scanner and diagnostic collector, zero flat fallback and `ENTROPY_GATE=CLEAN`.

### S2 — Pure PhaseDefinition, Runtime Binding and Agent Bundles

**Files.** Create `src/runtime/phase-bindings.ts` for the Runtime registry,
module activation and executor resolution. Modify `src/harness/{definitions,resource-selection}.ts`,
`src/harness/phases/{types,index,loader,core-phases}.ts`,
`src/harness/tools/{index,route-tool}.ts`, `src/protocol/agent.ts`,
`src/extensions/{api,types,index,runner,loader,host}.ts`,
`src/loop/{types,runners,execution,outcomes,stream-collector}.ts` and
`src/runtime/{json,contracts,resource-registry,configuration-snapshot,config-provider,extension-lifetime,extensions,core-tools,durable-runtime,execution,run-executor,turn-configuration,sqlite-durable-store}.ts`.
Use `scripts/storage-benchmark.ts` for its programmatic Tool registrations.
Rename the internal `loop/types.ts` `AgentConfig` to `LoopConfig` throughout.

**Declaration and registration contracts.** Both Phase loaders now return
`Promise<ResourceLoadResult<PhaseDefinition>>`. Keep `Skill`, `PhaseSelection`,
`PhaseSelectionInput`, `PhaseInput`, `PhaseContext`, `PhaseRunHandler` and
`ExtensionFactory`. Make Skill fields readonly. Only data enters Definitions.

```ts
type PhaseDefinition = Readonly<{
  name: string;
  description: string;
  content: string;
  filePath: string;
  baseDir: string;
  tools?: readonly string[];
  bundledSkills?: readonly Skill[];
  target?: string;
  promptGuidelines?: readonly string[];
  input?: PhaseInput;
  isolated?: boolean;
  model?: ModelRef;
  disableAutoInvocation?: boolean;
  disableImplicitInvocation?: boolean;
  metadata?: JsonObject;
}>;
type AgentDefinition = Readonly<{
  name: string;
  description: string;
  prompt: string;
  tools?: readonly string[];
  skills?: readonly string[];
  phases?: PhaseSelection;
  contexts?: readonly string[];
  model?: ModelRef;
  metadata?: JsonObject;
  bundledSkills?: readonly Skill[];
  bundledPhases?: readonly PhaseDefinition[];
}>;
type PhaseBehaviorRegistration =
  | Readonly<{ kind: "handler"; id: string; version: string; run: PhaseRunHandler }>
  | Readonly<{ kind: "factory"; id: string; version: string; factory: ExtensionFactory }>;
type PhaseRegistration = string | PhaseDefinition | Readonly<{
  definition: PhaseDefinition;
  behavior: PhaseBehaviorRegistration;
}>;
type ResourceLoadInput =
  | (ResourceSourceInput<AgentDefinition> & Readonly<{
      kind: "agent"; allowExecutablePhases?: boolean; allowCorePhaseOverrides?: boolean;
    }>)
  | (ResourceSourceInput<Exclude<PhaseRegistration, string>> & Readonly<{
      kind: "phase"; allowExecutablePhases?: boolean; allowCorePhaseOverrides?: boolean;
    }>)
  | (ResourceSourceInput<Skill> & Readonly<{ kind: "skill" }>)
  | Readonly<{ kind: "tool"; sourceId: string; values: readonly Tool[]; directory?: never }>;
```

Keep `ResourceSourceInput<T>` with `sourceId: string`, `directory?: string` and
`values?: readonly T[]`. Add `readonly version: string` to the existing executable
`Tool` contract. Scope and Source qualify the Tool name. Require a stable
implementation version from programmatic and Extension Tools. Set it on Core
Tool constructors and the synthetic route Tool. Preserve versions through
`createRuntimeCoreTools` and `adaptExtensionTool`. Strip them from model-facing schemas.
Use string Phase registration only in `api.phases.register(path, scope?)`.
For Extension paths add `allowExecutablePhases?: boolean` to `ExtensionLoadInput`
and propagate the host's grant to registration. Default false, including the
array form. Explicit behaviour descriptors are trusted registrations.

**Snapshot and execution contracts.** Keep these internal. Use the existing
JSON guard plus one recursive copy/freeze routine in `runtime/json.ts`.
Validate each typed declaration once with its harness rules and call that
routine for registered, inline and decoded data. Reject unknown executable
fields, accessors, cycles, functions, non-finite values and non-JSON metadata
before copying. Project TypeBox Tool schemas to their JSON representation
before validation. Preserve ordered arrays on round-trip.

```ts
type PhaseOrigin =
  | Readonly<{ kind: "source"; ref: ResourceRef }>
  | Readonly<{ kind: "agent"; owner: ResourceRef; phaseName: string }>
  | Readonly<{ kind: "inline"; phaseName: string }>;
type PhaseBindingRef = Readonly<{
  kind: "module" | "extension" | "builtin";
  id: string;
  version: string;
}>;
type PhaseSnapshot = Readonly<{
  definition: PhaseDefinition;
  origin: PhaseOrigin;
  binding?: PhaseBindingRef;
}>;
type PhaseRegistrySnapshot = Readonly<{
  entryPhaseId: string | null;
  entries: readonly PhaseSnapshot[];
}>;
type ToolSnapshot = Readonly<{
  definition: Omit<Tool, "execute" | "present" | "version" | "parameters"> &
    Readonly<{ parameters: JsonObject }>;
  origin: ResourceRef;
  binding: PhaseBindingRef;
}>;
type PhaseExecutor =
  | Readonly<{ kind: "model" }>
  | Readonly<{ kind: "handler"; run: PhaseRunHandler }>;
type PhaseBinding =
  | Readonly<{ ref: PhaseBindingRef; run: PhaseRunHandler }>
  | Readonly<{ ref: PhaseBindingRef; factory: ExtensionFactory }>
  | Readonly<{ ref: PhaseBindingRef; modulePath: string }>;
type PhaseActivationContext = Readonly<{
  agentId: AgentId;
  scope: ScopeRef;
  origin: PhaseOrigin;
  signal: AbortSignal;
}>;
type ActivatedPhase = Readonly<{
  executor: PhaseExecutor;
  hooks?: Pick<LoopConfig, "beforePhase" | "afterPhase" | "beforePrompt"
    | "beforeToolCall" | "afterToolCall">;
  dispose(): Promise<void>;
}>;
interface PhaseBindingRegistry {
  publish(source: ResourceRef, revision: string, bindings: readonly PhaseBinding[]): void;
  resolve(ref: PhaseBindingRef, context: PhaseActivationContext): Promise<ActivatedPhase>;
  retireSource(sourceId: string, kind: "agent" | "phase", revision: string): Promise<void>;
  close(): Promise<void>;
}
declare function resolvePhaseExecutor(
  phase: PhaseSnapshot, bindings: PhaseBindingRegistry, context: PhaseActivationContext
): Promise<ActivatedPhase>;
```

Implement the registry directly, without a second interface file. Publish each
top-level owner's staged bindings in the same synchronous Source swap. Use
`PhaseBinding` only in memory. Replace `scopeToKey` in S2 with
`canonicalJson(scope.map(({ kind, id }) => [kind, id]))` so hook namespaces
are already collision-free before S3 uses them for visibility.
`ToolSnapshot.binding` shares the same three-field encoding. Tool dispatch
stays in existing Tool assembly. An internal lookup Map may index the ordered
entries. Loop execution consumes `phase: PhaseDefinition` and
`executor: PhaseExecutor`. The existing model executor handles an unbound
declaration without a Registry call. Keep `PhaseRegistrySnapshot` and Tool
arrays in the S2 snapshot, then narrow its enclosing fields in S3.

Report missing behaviour using the existing `RunFailure` envelope. Before
claim use `configuration_unavailable` with the stable reason at the start of
the message. During execution use `execution_failed` with
`details: { code: "phase_binding_unavailable" | "tool_binding_unavailable" | "executable_load_failed" }`.

**Delete.** Remove `Phase`, unused `PhaseConfig`, the `PhaseDefinition = Phase` alias in
`extensions/types.ts`, duplicate `PhaseRun`, `Phase.run`, `Phase.extensionFactory`,
`Phase.skills`, public `PhaseRegistry`, `discoverPhaseCode` and `loadPhaseCode`
from the harness. Remove eager `jiti` imports including `extensions/loader.ts`,
`activeExtensionPhases`, name-keyed `activatePhase`, `getPhaseHandler`,
`deactivatePhase`, `deactivatePhasesForSource`, `adaptToPhase`, `createPhaseRegistry` and the
deactivate-before-load overrides in `RuntimeBootstrapRegistry`. Delete
`selectedRefs`, `findRehydratedResource`, `rehydrateConfigurationSnapshot`,
`needsPhaseRehydration`, `needsToolRehydration`, custom Map codecs, duplicate
`snapshotPhaseRegistry`, `snapshotPhase`, `snapshotDefinition` and freeze
copies. Remove every `phase.run` branch and live same-name fallback.

**Tests.** Create `test/runtime/phase-bindings.test.ts`. Modify
`test/{agent-definition,phase-config,phase-model-override,extensions-loader,extension-surface}.test.ts`,
`test/harness/{resource-loading,internal-model-loop,route-tool-input,tools}.test.ts`,
`test/harness/context/{prompt-builder,resource-formatter}.test.ts`,
`test/runtime/{control-run-metadata,observe-boundaries,persist-thinking,phase-metadata,phase-streaming,provider-context,runtime-events,tool-call-tolerance}.test.ts`,
`test/runtime/{resource-registry,configuration-snapshot,configuration-persistence,definition-resolution,extension-host-api,extension-lifetime,runtime-bootstrap,scoped-extension-resources,host-overrides-core,core-resources,resource-removal,single-loop,route-semantics,phase-normalization,phase-payload,entry-fanout,control-phase-run,compact-phase,tool-presentation}.test.ts`.
Exercise the module fixtures in `test/fixtures/phases/{custom,dup,review}/index.ts`.

- [ ] Compose `AGENT.md` → `phases/<id>/PHASE.md` → `skills/<id>/SKILL.md` using S1. Bad grandchildren retain valid ancestors, owners and siblings. Invalid parents register no bindings. Private children follow the Agent Source revision and unload. Mutating original arrays, JSON input, metadata, models or nested Skills cannot alter a registered or restored Definition.
- [ ] Carry origin with each candidate. Eligible private Phase wins over ordered visible Sources, then Core. Private Phases enter `selectResources` before Definition and override selection. Mark Core names on candidates only. Default `allowCorePhaseOverrides` to false for directory Bundles. Skip denied replacements with `core_override_disabled` before choosing winners. Trusted explicit registrations may replace Core and inherit Core selection status. A removed winner never reveals another source. Record only selected origins. A private Phase has the Agent ref and no fictitious Phase ref.
- [ ] Omission keeps the universe, `[]` keeps remaining Core, negatives remove, positives retain Core plus matches, exclusion wins. Missing names warn, `+` and `!` fail. Narrow monotonically. Resolve surviving explicit entry, then `default`, sole auto-invocable Phase, then `null`. Explicit `entry: null` clears inheritance. Synthesise `route` exactly when at least two selected Phases allow auto invocation. Preserve implicit invocation controls, Single Loop, Phase-less entry, `previous`, `continue`, removed `stop` and Control semantics.
- [ ] Merge selected Skills, Agent private Skills, then executing Phase private Skills by name. Recompute on transitions and parallel forks. Phase Tool narrowing also applies to Provider calls. Assert disabled and replaced Core behaviour, route schema, entry payload defaults, parallel output, retries and Handler vs model stop decisions.
- [ ] Standalone loaders never import. Only the Runtime inspects the winning declaration's trusted directory for `index.ts` then `index.js`. With execution disabled, surface `executable_disabled` and keep the declaration. A public preview reports the skipped module too. Test a top-level side effect counter and zero `jiti` loading on a fully declarative Run. Reject escaping module paths. Build descriptors alongside the load, using the original authorised location, never a path supplied in JSON.
- [ ] Before Ready register Core, host behaviours, historic artefacts supplied by the host and global Extensions. Publish a Source and its descriptors atomically before pumping Runs. Key behaviour by canonical Source, owner, name and registration ID plus kind and version. Use a host-pinned immutable artefact or a digest of the complete executable build including dependencies. Detect changed dependencies even with identical entry bytes. Reject a version mismatch before import. Process-local revisions only fence concurrent writes.
- [ ] Use dynamic `await import("jiti")` after authorisation and only on activation. Accept exactly one callable named `run` or default Factory. Both, neither, bad exports and duplicate `api.phases.execute` fail with `executable_load_failed`. A hooks-only Factory uses the model. A registered Handler receives the same context and execution services as a direct Handler. Bind `compact` as a versioned builtin using `execution.runInternalModelLoop`. Keep `default` and `stop` unbound.
- [ ] Single-flight activation per exact Binding, Agent and canonical Scope. Isolate private hooks, state and cleanup, including two Agents with private `review` and parallel users of one Binding. Reject local Factory attempts to register global resources. Reuse Extension rollback, reverse cleanup, Factory and host disposers exactly once. Release leases on success, failure and cancellation. Failed replacement keeps old registration. Successful replacement/unload retires only the old revision after its last lease. Close drains and disposes.
- [ ] Optional preflight failure before pin reports the skipped executable contribution. After pin, denied, missing or wrong-version behaviour fails with `phase_binding_unavailable` or `tool_binding_unavailable`. Activation errors fail that execution. Never substitute another source, fall back to the model or replace pinned data. Verify JSON round-trip and cold restart without the original declaration tree, changed live prompts, same-name alternatives, unavailable historical code and exact Tool `present`/`execute` recovery.

**Verify.**

```sh
bun test packages/agent/test/harness packages/agent/test/extension-surface.test.ts packages/agent/test/extensions-loader.test.ts packages/agent/test/phase-config.test.ts packages/agent/test/phase-model-override.test.ts
bun test packages/agent/test/runtime/phase-bindings.test.ts packages/agent/test/runtime/extension-lifetime.test.ts packages/agent/test/runtime/scoped-extension-resources.test.ts packages/agent/test/runtime/configuration-persistence.test.ts
bun test packages/agent/test/runtime/resource-removal.test.ts packages/agent/test/runtime/single-loop.test.ts packages/agent/test/runtime/route-semantics.test.ts packages/agent/test/runtime/entry-fanout.test.ts packages/agent/test/runtime/compact-phase.test.ts packages/agent/test/runtime/tool-presentation.test.ts
bun run build
bun run build:packages
```

- [ ] Run `/reclaim-code-entropy` read-only for S2. Trace one immutable declaration path, one Binding lifecycle and one executor dispatch through serial, parallel and recovered execution. Require `ENTROPY_GATE=CLEAN`.

### S3 — Simplified Runtime Configuration, Flat rowan:1 Store and ScopeRef

**Files.** Modify `src/runtime/{configuration-snapshot,contracts,errors,json,idempotency,resource-registry,extension-lifetime,extensions,model-stream,turn-configuration,model-context,run-executor,durable-runtime,durable-tool-executor,delegation,execution,read-models,store-kernel,durable-store,sqlite-durable-store}.ts`,
`src/runtime-events.ts`, `src/harness/definitions.ts`,
`src/harness/context/prompt-builder.ts`, `src/loop/{execution,types,runners}.ts`,
`src/extensions/{host,runner}.ts`, `scripts/storage-benchmark.ts` and
`packages/cli/test/config-persistence.test.ts`. Create no production files.
Reuse `prepareTurn` in `run-executor.ts` and the existing Store transaction
and JSON primitives.

**Host contracts.** One parser returns a validated, detached `AgentConfig`.
Keep the existing `ScopeRef` from `@mori-ai/models`. Keep the three Run
overloads and share their common fields. In the fragments below, merge
members into the named existing interfaces or object types.

```ts
type AgentConfig = Readonly<{
  definition:
    | string
    | Readonly<{ sourceId: string; name: string }>
    | Readonly<Pick<AgentDefinition, "prompt"> & Partial<Omit<AgentDefinition, "prompt">>>;
  model?: ModelRef | string;
  generation?: AgentGenerationOptions;
  contexts?: readonly ContextCandidate[];
  turnContexts?: readonly ContextCandidate[];
  maxAttempts?: number;
  overrides?: Readonly<{
    prompt?: string;
    tools?: readonly string[];
    skills?: readonly string[];
    phases?: PhaseSelectionInput;
  }>;
}>;
declare function parseAgentConfig(value: unknown): AgentConfig;
type RunOptions = Readonly<{
  scope?: ScopeRef;
  cwd?: string;
  turnContexts?: readonly ContextCandidate[];
  metadata?: JsonObject;
}>;
type DurableRunOptions = RunOptions & Readonly<{
  idempotencyKey: string;
  phasePayload?: JsonValue;
  entryPhases?: readonly EntryPhaseSpec[];
}>;
type EphemeralRunOptions = RunOptions &
  Pick<DurableRunOptions, "phasePayload" | "entryPhases"> &
  Readonly<{ agentId?: AgentId; signal?: AbortSignal; timeoutMs?: number }>;
type ControlPhaseRunOptions = RunOptions & Readonly<{
  phase: string;
  payload?: JsonValue;
  input?: UserInput;
  yieldToInput?: boolean;
  idempotencyKey?: string;
}>;
type ModelStreamResolveInput = Readonly<{
  agentId: AgentId;
  agentMetadata?: JsonObject;
  runId: RunId;
  scope: ScopeRef;
  model: ModelRef;
  ephemeral: boolean;
  signal: AbortSignal;
}>;
type ModelStreamResolver = (input: ModelStreamResolveInput) =>
  ModelStreamResolution | undefined | Promise<ModelStreamResolution | undefined>;
interface AgentRuntimeOptions {
  defaultModel?: ModelRef;
  resolveModelStream?: ModelStreamResolver;
  resources?: (input: Readonly<{
    agentId: AgentId; agentMetadata?: JsonObject; scope: ScopeRef;
  }>) => readonly (string | ScopeRef | Readonly<{
    sourceId: string; kinds: readonly ResourceKind[];
  }>)[];
}
interface AgentRuntime {
  createAgent(config: AgentConfig, options?: {
    idempotencyKey?: string; metadata?: JsonObject; historySeed?: HistorySeed;
  }): Promise<AgentId>;
  updateAgentConfig(agentId: AgentId, config: AgentConfig,
    options: { idempotencyKey: string }): Promise<void>;
  run(agentId: AgentId, input: UserInput, options: DurableRunOptions): Promise<AgentRun>;
  run(agentId: AgentId, options: ControlPhaseRunOptions): Promise<AgentRun>;
  run(config: AgentConfig, input: UserInput, options?: EphemeralRunOptions): Promise<AgentRun>;
}
```

`AgentGenerationOptions` remains `ModelGenerationOptions & Readonly<{ providerOptions?: JsonObject }>`.
Preserve the existing available, deferred and unavailable `ModelStreamResolution`
union, including `contextWindow`. Delegation `create` returns `AgentConfig | Promise<AgentConfig>`.
Add `turnContexts?: readonly ContextCandidate[]` to `AgentRun.respondInteraction`
input for boundary answers. Reject it on non-boundary answers and cancellation.

**Store contracts.** Use seven top-level snapshot fields. Store references
alongside the selected values. The Agent ref and the positionally aligned
Skill origins below complete the origin information already in S2. Derive
revisions for optimistic validation from the Registry during preparation only.

```ts
type ConfigurationSnapshot = Readonly<{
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
type PreparedTurn = Readonly<{
  snapshot: ConfigurationSnapshot;
  turnContexts: readonly ContextCandidate[];
  configuration?: Omit<ContextConfiguration, "token">;
  expectedConfigDigest: string;
  expectedHistoryHead: Readonly<{ id: MessageId; revision: number }> | null;
  expectedSourceRevisions: Readonly<Record<ResourceKind, readonly string[]>>;
}>;
interface StoreRepository {
  putSnapshot(agentId: AgentId, snapshot: ConfigurationSnapshot): ConfigToken;
  getSnapshot(agentId: AgentId, token: ConfigToken): ConfigurationSnapshot | undefined;
}
interface OwnedStore {
  createAgentWithConfiguration(input: {
    idempotencyKey: string; agentId?: AgentId; metadata?: JsonObject;
    parentAgentId?: AgentId; configuration: AgentConfig; historySeed?: HistorySeed;
    compaction?: ContextCompactionRecord;
    workingSet?: PortableWorkingSet;
  }): Promise<AgentRecord>;
  updateAgentConfig(input: {
    agentId: AgentId; configuration: AgentConfig; idempotencyKey: string;
  }): Promise<AgentRecord>;
  getSnapshot(agentId: AgentId, token: ConfigToken): Promise<ConfigurationSnapshot | undefined>;
}
type PortableWorkingSet = Readonly<{
  version: 1;
  agentId: AgentId;
  scope: ScopeRef;
  configuration: AgentConfig;
  configDigest: string;
  snapshots: readonly Readonly<{ token: string; digest: string; snapshot: ConfigurationSnapshot }>[];
  compaction?: ContextCompactionRecord;
  activeMessages: readonly Message[];
  anchor?: WorkingSetAnchor;
  workingSetDigest: string;
  exportedAt: string;
}>;
```

- `AgentRecord` gains required `currentConfig: AgentConfig` and optional `scope?: ScopeRef`, unset until first authorised Run creation. `RunRecord` stores `scope: ScopeRef`, optional `cwd?: string`, pending `turnContexts?: readonly ContextCandidate[]` and `pinnedConfigToken?: ConfigToken`. Consume pending contexts on first input commit. Add `contexts?: readonly ContextCandidate[]` to `InteractionRecord`. Keep the opaque token internal to Store operations and records.
- Replace independent pin, context and configuration arguments on `OwnedStore.createRun`, `claimRun` and `answerInteraction` with `turn?: PreparedTurn`. For explicit pre-pin, write the snapshot and validated entry payload at enqueue, carry the resolved contexts pending claim and decide the notice against history at claim. For an ordinary queue write, store only invocation overrides. Use the existing Run revision and owner fencing. Compare canonical current request, observed history head, pending Interaction and Source revisions inside the commit boundary. Recheck effective grants immediately before the synchronous write. No external I/O under a write lock.
- Use one behaviour-free snapshot codec for memory, SQLite, export and import. Persist selected effective values only. A private Skill's origin is its Agent ref or `"inline"`. A Phase's private Skills stay on its declaration. Encode file locations as source-qualified logical paths before hashing. Resolve authorised local mounts separately. Never execute an imported path.
- Hash canonical `AgentConfig` for `configDigest` and `expectedConfigDigest`, the whole versioned snapshot for snapshot equality, and `configurationView` for `ContextConfiguration.digest`. Compute `workingSetDigest` over all Working Set fields except itself and `exportedAt`, sorting snapshots by token. Verify stored snapshot digests before execution. When a Turn already has a pin, fence on that pin and Run revision instead of the latest request.
- Hydration passes the validated `workingSet` to Agent creation. Require its request to match `configuration` and take history and compaction exclusively from the Working Set. Verify anchor, expected config digest, full digest, per-snapshot digest, token uniqueness and reference closure, current host Scope, model and binding grants. Import referenced rows, remap tokens in messages and compaction, preserve notice bytes and publish the Agent atomically. Reject dangling or substituted references.

**Canonical SQLite edit.** In `src/runtime/sqlite-durable-store.ts` keep
`SCHEMA_VALUE = "rowan:1"`. Edit `CANONICAL_SCHEMA_SQL` in place with these
two table definitions. Remove `config_operations` from `CANONICAL_TABLES`
and delete its table, index, queries and cleanup. Keep all other tables
and the existing `config_snapshots_agent_idx`. Update `AGENT_COLUMNS`,
row codecs, bind order, reads, writes, blob references, deletion and pruning.

```sql
CREATE TABLE agents (
  id TEXT PRIMARY KEY NOT NULL, agent_sequence INTEGER NOT NULL,
  metadata_json TEXT, parent_agent_id TEXT, config_json TEXT NOT NULL,
  scope_json TEXT, created_at TEXT NOT NULL, activated_at TEXT, updated_at TEXT NOT NULL
);
CREATE TABLE config_snapshots (
  token TEXT PRIMARY KEY NOT NULL, agent_id TEXT NOT NULL,
  digest TEXT NOT NULL, config_json TEXT NOT NULL, created_at TEXT NOT NULL,
  UNIQUE (agent_id, digest)
);
```

`agents.config_json` encodes the current request. `config_snapshots.config_json`
encodes only a pinned snapshot. Use the existing canonical JSON and SHA-256
helpers. Scope `create_agent` and `update_agent_config` replay through
`idempotency`, preserving `operation_receipts` for existing execution operations.
Include the canonical request and other semantic inputs in replay comparison,
including Scope, cwd and invocation contexts on Run creation. Identical replay
returns the original result without rewinding later changes. Changed payload
under the same key raises `idempotency_conflict`. Deduplicate snapshots by
`(agent_id, digest)` independently of operation replay.

Validate `runtime_meta.schema`, exact canonical tables and changed column
and unique-key shapes before ownership writes. Reject incompatible stores
with `unsupported_store_version`. Validate version and required shape on
every decode, including same-marker v0.50.0 payloads. Never attempt a second
decoder, ALTER, backfill, migration, automatic reset or version bump.

**Delete.** Remove `src/runtime/{config-commands,config-identity,config-provider}.ts`
and `test/runtime/config-provider.test.ts`. Transfer still relevant replay,
cancellation and retention assertions to Store tests. Delete the following
symbols, their exports and their callers' obsolete branches.

- `AgentConfiguration`, `AgentConfigurationBase`, `InlineAgentConfiguration`, `RegisteredAgentConfiguration`, `DefinitionLayer`, `WithNormalizedAgentFields`, `NormalizedAgentConfiguration`, `ValidatedAgentConfiguration`, `normalizeInlineAgentFields`, `normalizeRegisteredDefinition`, `applyDefinitionLayer`, `normalizeAgentConfiguration`, `isNormalizedAgentConfiguration`, `normalizedConfigurations`, `ensureNormalizedConfiguration`, `assertAgentConfiguration` and `validateAgentConfiguration`.
- `identity`, `currentConfigIdentity`, `configIdentity`, `currentConfigToken`, `configOperationId`, `CONFIG_IDENTITY_BYTES`, `assertConfigIdentity`, `autoConfigurationIdentity`, `configurationDigestKey`, `portablePhaseSelection`, `portableAgentConfiguration()`, the object-shape request/snapshot union and public `resolveConfiguration()`.
- `ConfigProvider`, `ConfigPutResult`, `ConfigResolution`, `ConfigCommandService`, `CONFIG_PROVIDER_DEADLINE_MS`, `InMemoryConfigProvider`, `InMemoryConfigRepository`, `SqliteConfigProviderAdapter`, `defaultConfigProvider`, `configs` on Runtime options, `storeOwnsConfigRepository`, `validateConfigResolution`, `putConfigSnapshot`, `resolveConfigSnapshot`, `updateAgentConfigToken`, `LiveConfig`, `hasNonSerializableStream`, `liveSnapshots` and `pendingLiveConfigs`.
- `agents.config_identity`, `agents.config_token`, `config_snapshots.identity`, `config_operations_agent_idx`, obsolete identity uniqueness and the `schema_version` alias. Remove `additionalContexts` everywhere. Delete `stream`, `cwd`, `ModelConfig` and `resourceView` from request and snapshot paths. Delete the resolver's `snapshot` argument and the catch-and-commit fallback on boundary preparation failure.

**Tests.** Modify `test/fixtures/configuration.ts`, `test/{agent-definition,phase-model-override,protocol-phase-types}.test.ts`,
`test/harness/context/prompt-builder.test.ts`, `test/loop/stream-output-limit.test.ts`,
`test/runtime/{contract,inline-configuration,definition-resolution,configuration-snapshot,configuration-persistence,agent-generation,model-stream-resolution,scoped-extension-resources,provider-context,turn-configuration,control-phase-run,phase-payload,run-interactions,interaction-answer-metadata,held-input-required,durable-runtime,ephemeral-run,child-agents,execution,message-revision,model-context,tool-interactions,tool-lifecycle,reference-events,store-contract,durable-store,sqlite-durable-store,blob-storage,compact-and-workingset,session-files}.test.ts`.
Migrate shared test inputs to final APIs. Keep executable fixtures on the
Runtime side and use scripted resolvers.

- [ ] Validate exactly seven allowed keys, reject legacy keys even via untyped JSON, mixed reference/prompt forms, empty names, missing prompts, invalid model strings, invalid generation and attempts. Normalise a prompt-only Definition to name `inline` and description equal to name. Unqualified names resolve first visible winner. Qualified names search only the named authorised Source. Inline and equivalent registered input have equal selection and behaviour. Overrides replace prompt and narrow lists, never revive exclusions or replace private children.
- [ ] Preserve ordered `ScopeRef` segments. Encode keys as canonical JSON of ordered `[kind, id]` pairs, including delimiter-bearing segments. Expand string and kind-limited grants in order, deduplicating per kind. Scope entries expand to exact Extension Sources, including explicit `[]` for Global. Reject implicit-ID spoofing. No default Global, ancestor, Project or cross-Agent leakage. Check selected scoped vs Global collisions, permission revocation on recovery, and `beforeToolCall` on both model and Provider calls. Bind the conversation Scope atomically. Default the first missing Scope to `[]`, subsequent omissions to the bound Scope. Reject changes, including racing first writers.
- [ ] Resolve model in Phase → request → Definition → Runtime default order. Authorise each selected model and pin the actual non-secret ModelRef returned by the resolver. Write the resolved base model to `snapshot.model` and each explicit Phase override to that entry's copied `definition.model`. Use its matching stream and context window for Phase overrides and internal calls. Reject remapping to a different model on recovery. Undefined resolution uses the catalog. Deferred durable resolution stays queued, unavailable fails before first claim, cancellation and close abort resolution, ephemeral failure terminates. Test generation shallow merge from defaults through config to input `thinkingLevel` and `providerOptions`. Keep credential fields, transport clients and streams out of persistence, events and digest inputs. Validate allowlisted provider options at the host boundary.
- [ ] Resolve one effective Run cwd for Core Tools, Phase identity, Provider calls, Extension Tools and mounts. Recover the authorised local Run directory and remount on transfer. Stable `contexts` undergo Definition selection. Choose `input.turnContexts ?? config.turnContexts ?? []` from invocation options or the boundary answer. First name wins and selected stable names take precedence. Store the result as `contexts` on the opening UserMessage or InteractionRecord. Render `<turn_context>` once beside that input. Never repeat it in the prefix or the snapshot.
- [ ] Exercise claim, Agent Input reply and `respondInteraction` boundary answer through one preparation path. Resolve the latest request and resources outside the transaction. Atomically put/reuse the snapshot, pin, write the canonical message, update Interaction/Run state and emit events. Failed preparation leaves a waiting input answerable. Faults after insertion roll back the entire write. A stale preparation releases leases and retries against fresh state. Verify replay, conflict and concurrent replacement in both Stores.
- [ ] Queued unpinned work observes updates. Explicit prevalidated `phasePayload` and `entryPhases` keep their original defaults and execution. Retries, Tool permissions, non-boundary replies, parallel work, held executions, routes and restart reuse the pin. Control without input skips the message and notice. Ephemeral execution performs the same resolution without writing pins. Preserve `runtime_interrupted` and `tool_indeterminate` for lost owners. Never replay uncertain side effects.
- [ ] Derive `ConfigurationView` from pinned declarations without activating old behaviour. Compare the current prompt digest against the last Context Configuration. With A → B → C keep prefix A and announce B → C. First prefix has `prefix: true`. Equal digest adds no field or notice. Exclude model, generation, execution refs and Turn Contexts. A missing historical comparison snapshot triggers ADR-0019 prefix reset, never a replacement for a missing execution pin.
- [ ] Persist the exact leading `<configuration_update>` bytes, Tool/Skill/Phase changes and full changed instructions. Keep prefix Tool order, update changed schemas, append additions and reject removed calls until compaction. Route from current Phases. Reinject a surviving waiting Phase or drop its continuation and resolve entry. Verify overflow compaction uses the current pin and Control compaction uses the latest claim. Covered notices and removed Tools leave the rebuilt context.
- [ ] Assert 16 canonical tables, exact changed columns and unique index, `rowan:1`, version `1` JSON, no obsolete columns and rejection of legacy shapes. Reopen SQLite without live objects. Preserve snapshots for active pins, prefix, latest Context Configuration, retained messages, history seeds, compaction, and any other retained references. Test A surviving completed Runs, then collecting A and orphan blobs only after its last reference disappears. Check Working Set transfer to an empty Store with remapped tokens, unchanged notices and atomic rejection on tampering, missing code, invalid anchor or revoked grants.

**Verify.**

```sh
bun test packages/agent/test/runtime/contract.test.ts packages/agent/test/runtime/inline-configuration.test.ts packages/agent/test/runtime/definition-resolution.test.ts packages/agent/test/runtime/scoped-extension-resources.test.ts packages/agent/test/runtime/model-stream-resolution.test.ts
bun test packages/agent/test/runtime/turn-configuration.test.ts packages/agent/test/runtime/run-interactions.test.ts packages/agent/test/runtime/phase-payload.test.ts packages/agent/test/runtime/ephemeral-run.test.ts packages/agent/test/runtime/child-agents.test.ts
bun test packages/agent/test/runtime/store-contract.test.ts packages/agent/test/runtime/sqlite-durable-store.test.ts packages/agent/test/runtime/configuration-persistence.test.ts packages/agent/test/runtime/compact-and-workingset.test.ts packages/cli/test/config-persistence.test.ts
bun test packages/agent/test/runtime
bun run build
bun run build:packages
```

- [ ] Run `/reclaim-code-entropy` read-only for S3. Require one request parser, one Store write path, one Turn preparation path, no identity or Provider plumbing, no version bridge and `ENTROPY_GATE=CLEAN`.

### S4 — Public Interface, CLI, CONTEXT.md and Release Audit

**Files.** Finalise `src/{index,runtime}.ts`, `scripts/public-interface.ts`,
`src/runtime/{extension-lifetime,resource-registry}.ts`,
`test/{public-exports,browser-safe-authoring,extension-surface}.test.ts`,
`packages/cli/src/{cli,config}.ts` and
`packages/cli/test/{config,config-persistence,workspace,package-boundaries}.test.ts`.
Update `examples/{README.md,config.yaml,durable-runtime.ts}`,
`examples/extensions/{custom-tool,logger,phase-registration,package-extension/index,quick-review/index}.ts`,
`examples/phases/{research,verify}/index.ts` and root `CONTEXT.md`.
Create no files. Run the existing `scripts/check-public-interface.ts` and
`scripts/browser-safe-entry.ts` checks at full strictness.

**Contract.** These are the final changed exports, expressed as barrel
fragments using the S1–S3 declarations. Keep unrelated exports. Expose the
bootstrap capability as a type backed by the existing internal implementation.

```ts
// @mori-ai/rowan-agent
export type {
  AgentDefinition, PhaseDefinition, PhaseSelection, PhaseSelectionInput,
  Skill, ScopeRef, PhaseRegistration, PhaseBehaviorRegistration,
  PhaseContext, PhaseRunHandler, PhaseInput, PhaseOutput, ExtensionFactory,
};

// @mori-ai/rowan-agent/runtime
export { loadAgent, loadAgents, loadPhase, loadPhases, loadSkill, loadSkills };
export type {
  AgentConfig, AgentGenerationOptions, AgentRuntimeOptions, RunOptions,
  DurableRunOptions, EphemeralRunOptions, ControlPhaseRunOptions,
  ModelStreamResolver, ModelStreamResolveInput, ModelStreamResolution,
  ResourceLoadResult, ResourceLoadOptions, ResourceDiagnostic, ResourceDiagnosticCode,
  ResourceOwner, ResourceKind, ResourceRef, ResourceSourceId, ResourceLoadInput,
  ResourceUnloadInput, LoadResult, RuntimeBootstrapRegistry, PortableWorkingSet,
};
interface RuntimeBootstrapRegistry {
  load(input: ResourceLoadInput): Promise<LoadResult>;
  unload(input: ResourceUnloadInput): Promise<LoadResult>;
  loadExtensions(input: readonly LoadedExtension[] | ExtensionLoadInput):
    Promise<ExtensionActivationResult>;
}
```

Core Phase constructors return `PhaseDefinition` and `createCorePhases()`
returns `PhaseDefinition[]`. Keep `parseAgentDefinition` and `parseFrontmatter`
on Runtime. Use type-only imports from authoring. The CLI file type
`AgentConfigFile` gains `allowExecutablePhases?: boolean`. For the workspace
rename, add `readonly names?: Readonly<Record<string, string>>` on the
`kind: "phase"` directory input only. Apply the supplied name map once after
discovery and before validation of registration collisions, origin creation
and binding. Pass `names: { default: "workspace-default" }` from CLI. Keep
the source file path and the declared entry module associated with the winner.
The effective S4 Phase arm is

```ts
type PhaseSource = ResourceSourceInput<Exclude<PhaseRegistration, string>> & Readonly<{
  kind: "phase";
  names?: Readonly<Record<string, string>>;
  allowExecutablePhases?: boolean;
  allowCorePhaseOverrides?: boolean;
}>;
```

Inline this arm in `ResourceLoadInput`. Reject a name map without a directory.
Apply Core override policy to the final name.

**Delete.** Remove from the public interface and both export manifests all
S1–S3 deletions, the authoring `Phase` export and duplicate Runtime exports
of the four moved types `AgentDefinition`, `Skill`, `PhaseSelection` and
`PhaseSelectionInput`. Remove public values `ResourceRegistry`,
`RuntimeExtensionLifetime`, `RuntimeBootstrapRegistry`, `extensionSourceId`,
`brandConfigToken`, `resolveConfigurationSnapshot` and `isConfigurationSnapshot`.
Keep the narrow bootstrap type only. Remove public `ConfigToken`,
`ConfigurationSnapshot`, `PhaseRegistry`, `ResourceView`, `ResourceViewInput`,
`ResolvedResourceView`, `AgentRecord`, `RunRecord` and `RunClaim`. Keep
`parseAgentConfig`, binding internals and snapshot codecs private.
Delete CLI `cli-v2:` identity construction, `currentConfigIdentity` lookup,
manual Resource View, duplicate Phase Map construction, direct config stream,
and old example calls `api.on`, `api.phase.register` and `api.tool.register`.

**Tests and handoff.**

- [ ] Check exact runtime value exports and both emitted declaration lists against `public-interface.ts`. Assert zero overlap, including type/value collisions. Browser authoring must import without Node, YAML, SQLite, filesystem discovery or `jiti`. Check all six generic return types and reject deleted imports and fields at compile time.
- [ ] Register workspace directories through the shared Registry. Consume `values` where standalone loading is needed, including configured Skills. Surface `skipped` and `warnings` once on stderr with paths and owners. Preserve stdout command results, `--skill`, workspace entry and Core fallback. Use the renamed entry only if registered. Reject a rename collision without publishing a partial Source. Test a renamed `default` with a Handler, a conflicting `workspace-default`, an absent workspace directory and malformed siblings.
- [ ] Validate the CLI trust setting as boolean, default false. Pass an explicit grant to the relevant directory or Extension registration. Set `resources` to the CLI Source and explicitly authorised Extension Scopes. Resolve model credentials in the resolver. Supply `cwd` on the Run. For an existing Agent submit the current request with a fresh command key per intended update, reused only for retries. Verify A → B → A, reopen and pending replies.
- [ ] Type-check examples against the built package. Show prompt under `definition`, a `model` resolver argument, versioned Tool registration, `api.tools.register`, `api.phases.register`, `api.hooks.on`, a private `skills/` tree, a direct Handler and a local Factory. Exercise CLI and example registration with scripted models, no external credentials.
- [ ] Update the glossary entries for Configuration, Definition, Source, View, Bundle, Binding, Scope, Turn, Prefix and Working Set. Remove Definition Layer, identity and flat-layout guidance. Document the single breaking release, fresh Store requirement and host ownership of executable history.

**Verify.** Run targeted tests, then the complete build, suite and package
checks. The example check uses the emitted package declarations and the
repository's compiler settings in memory.

```sh
bun test packages/agent/test/public-exports.test.ts packages/agent/test/browser-safe-authoring.test.ts packages/agent/test/extension-surface.test.ts packages/cli/test
bun run build && bun run test && bun run build:packages
(cd packages/agent && bun scripts/check-public-interface.ts)
bun run rowan --help
node <<'JS'
const ts = require("typescript");
const config = ts.readConfigFile("tsconfig.base.json", ts.sys.readFile).config;
const paths = config.compilerOptions.paths;
for (const name of ["@mori-ai/rowan-agent", "@mori-ai/rowan-agent/runtime", "@mori-ai/models"]) {
  paths[name] = [paths[name][0].replace("/src/", "/dist/").replace(".ts", ".d.ts")];
}
const parsed = ts.parseJsonConfigFileContent({ ...config, include: ["examples/**/*.ts"] }, ts.sys, process.cwd());
const program = ts.createProgram(parsed.fileNames, parsed.options);
const errors = [...parsed.errors, ...ts.getPreEmitDiagnostics(program)];
for (const error of errors) console.error(ts.flattenDiagnosticMessageText(error.messageText, "\n"));
process.exitCode = errors.length ? 1 : 0;
JS
git diff --check 06c849ec08d14e6117af27ede046c2c4b2dc7da4
```

Measure all production files, including newly created files, as physical
newline counts. Use the same command for intermediate deltas, recording
positive intermediate results as outstanding work. S4 requires exit zero.

```sh
git archive 06c849ec08d14e6117af27ede046c2c4b2dc7da4 packages/agent/src | tar -xOf - | wc -l
find packages/agent/src -type f -exec cat {} + | wc -l | awk '{print "before", 23726, "after", $1, "delta", $1-23726; exit ($1 >= 23726)}'
git diff --stat 06c849ec08d14e6117af27ede046c2c4b2dc7da4 -- packages/agent/src
git status --short -- packages/agent/src
```

- [ ] Run final independent read-only `/reclaim-code-entropy` against the entire baseline delta, including untracked additions. Report targeted and full results, export counts, schema shape, files deleted and exact production LOC before/after. Reject duplicate scanners, freeze paths, config persistence or dispatch, compatibility branches, unneeded modules, line packing and code moved to evade the count. Require negative LOC and `ENTROPY_GATE=CLEAN` before release.

## Blocked by

S1 has no prerequisite. S2 requires S1, S3 requires S2 and S4 requires S3.
Each dependency includes the preceding slice's tests, builds and independent
entropy gate.
