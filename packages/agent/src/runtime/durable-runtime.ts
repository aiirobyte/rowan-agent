import { rm } from "node:fs/promises";
import type { ModelRef, ScopeRef, StreamFn } from "@mori-ai/models";
import type {
  AgentId,
  ConfigToken,
  ContextCandidate,
  ContextConfiguration,
  JsonObject,
  JsonValue,
  Message,
  MessageId,
  RunFailure,
  RunId,
  UserContent,
} from "../runtime-events";
import { createId, deferred, type Deferred } from "../utils";
import { preparePhasePayload } from "../harness/phases/input";
import { RunInteractionCancelledError, type RunInteractionRequest } from "../harness/phases/interactions";
import { InMemoryExtensionHost } from "../extensions/host";
import type { ExtensionAgentsRuntimeDelegate } from "../extensions/api";
import type { ExtensionHost } from "../extensions/types";
import type {
  AgentConfig,
  AgentDeletionRequest,
  AgentRecord,
  AgentRun,
  AgentRuntime as AgentRuntimeContract,
  AgentRuntimeOptions,
  AgentSummary,
  ContextStatus,
  ControlPhaseRunOptions,
  CreateAgentOptions,
  DurableConsumer,
  DurableRunEvent,
  DurableRunOptions,
  EphemeralAgentRunOptions,
  EphemeralRunOptions,
  EventCursor,
  ExecutionToken,
  HistorySeed,
  MessageRevisionResult,
  OwnedStore,
  Page,
  PortableWorkingSet,
  PortableWorkingSetSnapshot,
  PreparedTurn,
  ResourceGrantEntry,
  RunBoundary,
  RunEvent,
  RunRecord,
  RunSnapshot,
  RunState,
  RunSummary,
  UserInput,
  WorkingSetAnchor,
} from "./contracts";
import {
  assertMetadata,
  assertStartOptions,
  normalizeContextCandidates,
  normalizeModelRef,
  normalizeScopeRef,
  normalizeUserInput,
} from "./contracts";
import {
  canonicalAgentConfigDigest,
  configurationSnapshotDigest,
  expandResourceGrants,
  isConfigurationSnapshot,
  parseAgentConfig,
  resolveConfigurationSnapshot,
  resolveTurnContexts,
  sha256Hex,
  type ConfigurationSnapshot,
} from "./configuration-snapshot";
import { canonicalJson } from "./json";
import { DelegationCoordinator } from "./delegation";
import { DurableToolExecutor } from "./durable-tool-executor";
import { InMemoryStore, isControlMetadata, isControlRun } from "./durable-store";
import { RuntimeError } from "./errors";
import { projectSnapshotContext } from "./extensions";
import { RuntimeBootstrapRegistry, RuntimeExtensionLifetime } from "./extension-lifetime";
import { LiveInteractions } from "./live-interactions";
import { resolveCatalogModelStream } from "./model-stream";
import { pageAgents, pageRuns } from "./read-models";
import type { LoadResult, ResourceLoadInput, ResourceUnloadInput, ResourceView } from "./resource-registry";
import {
  abortError,
  assertEphemeralAgentId,
  computeRunUsage,
  controlRunPhase,
  ephemeralArchiveDir,
  executeRun,
  isCompactControlRun,
  isYieldingControlPhaseRun,
  MAX_TIMEOUT_MS,
  normalizePhaseRegistry,
  resolveContextWindowForModel,
  type ActiveExecution,
  type DurableRunExecutorHost,
  type ResolvedModelStream,
  type TurnPreparationResult,
} from "./run-executor";
import { startSessionFilesConsumer } from "./session-files";
import { isTerminalRunState } from "./state-machine";
import { TransientRunEventHub } from "./transient-run-events";
import { configurationView, decideContextConfiguration } from "./turn-configuration";

const DEFAULT_CONCURRENCY = 10;
const DEFAULT_POLL_MS = 25;
const MAX_CONSUMER_IDLE_POLL_MS = 250;
const RUN_STATE_CHECK_INTERVAL_MS = 1_000;
const OWNER_LEASE_MS = 30_000;
const OWNER_RENEWAL_MS = 10_000;
const MAX_PREPARE_RETRIES = 4;

type ConsumerSubscription = {
  consumerId: string;
  controller: AbortController;
  input: {
    consumerId: string;
    signal: AbortSignal;
    onEvent(event: DurableRunEvent, context: Readonly<{ signal: AbortSignal }>): void | Promise<void>;
  };
  caughtUp: Deferred;
  done: Deferred;
};

type DurableRunDelegate = Readonly<{
  snapshot(runId: RunId): Promise<RunSnapshot>;
  messages(runId: RunId): Promise<readonly Message[]>;
  observe(runId: RunId, options?: { after?: EventCursor; signal?: AbortSignal }): AsyncIterable<RunEvent>;
  wait(runId: RunId, options?: { signal?: AbortSignal }): Promise<RunBoundary>;
  respond(runId: RunId, input: {
    interactionId: string;
    input?: JsonValue;
    cancel?: boolean;
    metadata?: JsonObject;
    turnContexts?: readonly ContextCandidate[];
  }): Promise<void>;
  steer(runId: RunId, input: UserInput, handle: AgentRun): Promise<AgentRun>;
  cancel(runId: RunId, reason?: string): Promise<RunBoundary>;
}>;

type EphemeralRunMeta = {
  readonly agentId: AgentId;
  readonly oneShot: boolean;
  readonly originalConfig?: AgentConfig;
  readonly originalOptions?: EphemeralRunOptions;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  onCallerAbort?: () => void;
  timer?: ReturnType<typeof setTimeout>;
  timedOut?: Error;
  callerCancelled?: boolean;
  cancelReason?: string;
  frozen?: {
    snapshot: RunSnapshot;
    messages: readonly Message[];
    history: readonly Message[];
    events: readonly DurableRunEvent[];
    boundary: RunBoundary;
  };
  earlyEvents?: RunEvent[];
  readonly settled: Deferred<void>;
};

export class AgentRuntime implements AgentRuntimeContract {
  private readonly concurrency: number;
  private readonly owned: OwnedStore;
  private ephemeralOwned?: OwnedStore;
  private ephemeralInit?: Promise<OwnedStore>;
  private readonly ephemeralAgents = new Set<AgentId>();
  private readonly ephemeralParents = new Map<AgentId, AgentId>();
  private readonly ephemeralRuns = new Set<RunId>();
  private readonly ephemeralActiveAgents = new Set<AgentId>();
  private readonly ephemeralRunMeta = new Map<RunId, EphemeralRunMeta>();
  private readonly storeIncarnation: string;
  private readonly defaultModel?: ModelRef;
  private readonly resolveModelStream?: AgentRuntimeOptions["resolveModelStream"];
  private readonly resourcePolicy?: AgentRuntimeOptions["resources"];
  private readonly activeAgents = new Set<AgentId>();
  private readonly executions = new Map<RunId, ActiveExecution>();
  private readonly executionDone = new Map<RunId, Promise<void>>();
  private readonly cancellationRequested = new Set<RunId>();
  private readonly cancellationReasons = new Map<RunId, string>();
  private readonly steeringQueues = new Map<RunId, UserInput[]>();
  private readonly settlingRuns = new Set<RunId>();
  private readonly autoCompactionRuns = new Set<RunId>();
  private readonly consumers = new Map<string, ConsumerSubscription>();
  private readonly transientEvents = new TransientRunEventHub();
  readonly host: ExtensionHost;
  private readonly resources: RuntimeBootstrapRegistry;
  private readonly startedRuns = new Set<string>();
  private readonly liveInteractions: LiveInteractions;
  private readonly delegation: DelegationCoordinator;
  private readonly tools: DurableToolExecutor;
  private readonly ephemeralTasks = new Set<Promise<void>>();
  private readonly preparationControllers = new Map<RunId, AbortController>();
  private readonly durableExecutorHost: DurableRunExecutorHost;
  private heartbeat?: ReturnType<typeof setInterval>;
  private pumping = false;
  private closed = false;
  private readonly retryDelayMs?: number;

  private constructor(
    options: AgentRuntimeOptions & { host: ExtensionHost },
    owned: OwnedStore,
    resources: RuntimeBootstrapRegistry,
  ) {
    this.host = options.host;
    this.owned = owned;
    this.storeIncarnation = String(owned.lease.token).split(":")[0]!;
    this.defaultModel = options.defaultModel === undefined ? undefined : normalizeModelRef(options.defaultModel, "defaultModel");
    this.resolveModelStream = options.resolveModelStream;
    this.resourcePolicy = options.resources;
    this.concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
    this.resources = resources;
    this.retryDelayMs = options.retryDelayMs;
    this.liveInteractions = new LiveInteractions({
      storeForRun: (runId) => this.storeForRun(runId),
      activeExecutionId: (runId) => this.executions.get(runId)?.executionId,
    });
    this.delegation = new DelegationCoordinator({
      assertOpen: () => this.assertOpen(),
      requireAgent: (agentId) => this.requireAgent(agentId),
      createAgent: (config, createOptions) => this.createAgentInternal(config, createOptions),
      start: (agentId, input, startOptions) => this.startAgentRun(agentId, input, startOptions),
    });
    this.tools = new DurableToolExecutor({
      storeForRun: (runId) => this.storeForRun(runId),
      storeForAgent: (agentId) => this.storeForAgent(agentId),
      executions: this.executions,
      transientEvents: this.transientEvents,
      isClosed: () => this.closed,
      archiveDirFor: (agentId, runId) => this.archiveDirFor(agentId, runId),
    });
    this.durableExecutorHost = {
      owned,
      resources: this.resources,
      executions: this.executions,
      cancellationRequested: this.cancellationRequested,
      cancellationReasons: this.cancellationReasons,
      startedRuns: this.startedRuns,
      transientEvents: this.transientEvents,
      autoCompactionRuns: this.autoCompactionRuns,
      ...(this.retryDelayMs === undefined ? {} : { retryDelayMs: this.retryDelayMs }),
      isClosed: () => this.closed,
      requireAgent: (agentId) => this.requireAgent(agentId),
      prepareTurnFor: (input) => this.prepareTurnFor(input),
      registerPreparationController: (runId, controller) => {
        this.preparationControllers.set(runId, controller);
        return () => {
          if (this.preparationControllers.get(runId) === controller) {
            this.preparationControllers.delete(runId);
          }
        };
      },
      archiveDirFor: (agentId, runId) => this.archiveDirFor(agentId, runId),
      cancelLiveInteractions: (runId, reason) => this.cancelLiveInteractions(runId, reason),
      handleRunEnd: (runId, agentId, outcome) => this.handleRunEnd(runId, agentId, outcome),
      liveInteract: (runId, request, signal, execution, expectedRevision, onRevision) =>
        this.liveInteract(runId, request, signal, execution, expectedRevision, onRevision),
      delegate: (parentAgentId, delegateOptions) => this.delegation.delegate(parentAgentId, delegateOptions),
      drainSteering: (runId) => {
        const queued = this.steeringQueues.get(runId);
        if (!queued || queued.length === 0) return [];
        this.steeringQueues.delete(runId);
        return queued;
      },
      pump: () => this.pump(),
      failQueued: (run, message, store) => this.failQueued(run, message, store),
      tools: this.tools,
    };
  }

  static async init(options: AgentRuntimeOptions): Promise<AgentRuntime> {
    if (!options.store) throw new TypeError("AgentRuntime requires a DurableStore");
    const host = options.host ?? new InMemoryExtensionHost();
    const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
    if (!Number.isInteger(concurrency) || concurrency <= 0) throw new TypeError("concurrency must be a positive integer");
    const owned = await options.store.openOwner({ ownerId: createId("owner"), leaseMs: OWNER_LEASE_MS });
    const extensions = new RuntimeExtensionLifetime({ host });
    const runtime = new AgentRuntime(
      { ...options, concurrency, host },
      owned,
      new RuntimeBootstrapRegistry(extensions),
    );
    try {
      const extensionAgentsRuntimeDelegate: ExtensionAgentsRuntimeDelegate = {
        listAgents: (input) => runtime.listAgents(input),
        history: (agentId) => runtime.history(agentId),
        contextStatus: (agentId, contextOptions) => runtime.contextStatus(agentId, contextOptions),
        listRuns: (input) => runtime.listRuns(input),
        snapshot: (runId) => runtime.snapshot(runId),
        runPhase: (agentId, phaseOptions) => runtime.run(agentId, phaseOptions),
        consume: (input) => runtime.consume(input),
      };
      runtime.resources.extensionRunner.setRuntime(extensionAgentsRuntimeDelegate);
      await runtime.resources.ensureCoreResources();
      await options.bootstrap?.(runtime.resources);
      runtime.startHeartbeat();
      void runtime.pump();
      if (options.sessionFiles) {
        await startSessionFilesConsumer(runtime, options.sessionFiles);
      }
      return runtime;
    } catch (error) {
      await runtime.resources.closeExtensions().catch(() => undefined);
      await owned.sealAndReleaseOwner().catch(() => undefined);
      throw error;
    }
  }

  private grantsFor(input: Readonly<{ agentId: AgentId; agentMetadata?: JsonObject; scope: ScopeRef }>): readonly ResourceGrantEntry[] {
    return this.resourcePolicy ? this.resourcePolicy(input) : [];
  }

  private viewFor(input: Readonly<{ agentId: AgentId; agentMetadata?: JsonObject; scope: ScopeRef }>): ResourceView {
    return expandResourceGrants(this.grantsFor(input), (kind, id) => this.resources.isImplicitSource(kind, id));
  }

  private assertSnapshotAuthorized(
    snapshot: ConfigurationSnapshot,
    input: Readonly<{ agentId: AgentId; agentMetadata?: JsonObject; scope: ScopeRef; requireLiveBindings?: boolean }>,
  ): void {
    const view = this.viewFor(input);
    const checkSource = (kind: keyof ResourceView, sourceId: string): void => {
      if (sourceId === "rowan.core" || sourceId === "inline") return;
      if (!view[kind].includes(sourceId)) {
        throw new RuntimeError("configuration_unavailable", {
          agentId: input.agentId,
          retryable: false,
          reason: `Source "${sourceId}" for ${kind} is not authorised for this Agent.`,
        });
      }
    };
    if (snapshot.resources.agent) checkSource("agents", snapshot.resources.agent.sourceId);
    for (const tool of snapshot.resources.tools) {
      checkSource("tools", tool.origin.sourceId);
      if (input.requireLiveBindings && tool.origin.sourceId !== "rowan.core") {
        if (!this.resources.resolveToolBinding(tool.binding, tool.origin)) {
          throw new RuntimeError("configuration_unavailable", {
            agentId: input.agentId,
            retryable: false,
            reason: `Tool binding "${tool.definition.name}@${tool.binding.version}" is unavailable.`,
          });
        }
      }
    }
    for (const origin of snapshot.resources.skillOrigins) {
      if (origin === "inline") continue;
      checkSource(origin.kind === "agent" ? "agents" : "skills", origin.sourceId);
    }
    for (const phase of snapshot.resources.phases.entries) {
      if (phase.origin.kind === "source") {
        checkSource("phases", phase.origin.ref.sourceId);
      } else if (phase.origin.kind === "agent") {
        checkSource("agents", phase.origin.owner.sourceId);
      }
      if (input.requireLiveBindings && phase.binding && phase.binding.kind !== "builtin") {
        const sourceId = phase.origin.kind === "source"
          ? phase.origin.ref.sourceId
          : phase.origin.kind === "agent"
            ? phase.origin.owner.sourceId
            : undefined;
        if (phase.binding.kind === "extension") {
          if (!sourceId || !this.resources.resolvePhaseBinding(phase.binding, sourceId, phase.definition.name)) {
            throw new RuntimeError("configuration_unavailable", {
              agentId: input.agentId,
              retryable: false,
              reason: `Phase binding "${phase.definition.name}@${phase.binding.version}" is unavailable.`,
            });
          }
        }
      }
    }
  }

  private async resolveStreamsForSnapshot(input: Readonly<{
    snapshot: ConfigurationSnapshot;
    agentId: AgentId;
    agentMetadata?: JsonObject;
    runId: RunId;
    scope: ScopeRef;
    ephemeral: boolean;
    pinned: boolean;
    allowDeferred: boolean;
    signal: AbortSignal;
  }>): Promise<
    | { kind: "available"; snapshot: ConfigurationSnapshot; model: ModelRef; stream: StreamFn; contextWindow?: number }
    | { kind: "deferred"; retryAfterMs?: number }
    | { kind: "unavailable"; reason: string }
  > {
    const resolveOne = async (requested: ModelRef): Promise<
      | { kind: "available"; resolved: ResolvedModelStream }
      | { kind: "deferred"; retryAfterMs?: number }
      | { kind: "unavailable"; reason: string }
    > => {
      if (this.resolveModelStream) {
        const res = await this.resolveModelStream({
          agentId: input.agentId,
          ...(input.agentMetadata === undefined ? {} : { agentMetadata: input.agentMetadata }),
          runId: input.runId,
          scope: input.scope,
          model: requested,
          ephemeral: input.ephemeral,
          signal: input.signal,
        });
        if (res) {
          if (res.kind === "unavailable") return res;
          if (res.kind === "deferred") {
            if (!input.allowDeferred) {
              return {
                kind: "unavailable",
                reason: `Model stream resolution deferred${res.retryAfterMs === undefined ? "" : ` for ${res.retryAfterMs}ms`}.`,
              };
            }
            return res;
          }
          const resolvedModel = normalizeModelRef(res.model, "resolveModelStream.model");
          if (input.pinned && (resolvedModel.provider !== requested.provider || resolvedModel.id !== requested.id)) {
            return {
              kind: "unavailable",
              reason: `Pinned model "${requested.provider}/${requested.id}" cannot be remapped to "${resolvedModel.provider}/${resolvedModel.id}" on recovery.`,
            };
          }
          return {
            kind: "available",
            resolved: {
              model: resolvedModel,
              stream: res.stream,
              ...(res.contextWindow === undefined ? {} : { contextWindow: res.contextWindow }),
            },
          };
        }
      }
      const catalogResolved = await resolveCatalogModelStream(requested);
      return { kind: "available", resolved: catalogResolved };
    };

    const baseRes = await resolveOne(input.snapshot.model);
    if (baseRes.kind !== "available") return baseRes;

    const streamsByModelKey = new Map<string, StreamFn>([
      [modelKey(baseRes.resolved.model), baseRes.resolved.stream],
    ]);

    let phasesChanged = false;
    const nextEntries = [];
    for (const entry of input.snapshot.resources.phases.entries) {
      if (!entry.definition.model) {
        nextEntries.push(entry);
        continue;
      }
      const phaseRes = await resolveOne(entry.definition.model);
      if (phaseRes.kind !== "available") return phaseRes;
      streamsByModelKey.set(modelKey(phaseRes.resolved.model), phaseRes.resolved.stream);
      if (!sameModel(phaseRes.resolved.model, entry.definition.model)) {
        phasesChanged = true;
        nextEntries.push({ ...entry, definition: { ...entry.definition, model: phaseRes.resolved.model } });
      } else {
        nextEntries.push(entry);
      }
    }

    const modelChanged = !sameModel(baseRes.resolved.model, input.snapshot.model);
    const finalSnapshot: ConfigurationSnapshot = (modelChanged || phasesChanged)
      ? Object.freeze({
          ...input.snapshot,
          model: baseRes.resolved.model,
          resources: Object.freeze({
            ...input.snapshot.resources,
            phases: Object.freeze({
              ...input.snapshot.resources.phases,
              entries: phasesChanged ? Object.freeze(nextEntries) : input.snapshot.resources.phases.entries,
            }),
          }),
        })
      : input.snapshot;

    const dispatchStream: StreamFn = streamsByModelKey.size === 1
      ? baseRes.resolved.stream
      : (request, callContext) => (streamsByModelKey.get(modelKey(request.model)) ?? baseRes.resolved.stream)(request, callContext);

    return {
      kind: "available",
      snapshot: finalSnapshot,
      model: baseRes.resolved.model,
      stream: dispatchStream,
      ...(baseRes.resolved.contextWindow === undefined ? {} : { contextWindow: baseRes.resolved.contextWindow }),
    };
  }

  /** Single Turn preparation path shared by claim, pre-pin, reply, and boundary answer. */
  private async prepareTurnFor(input: Readonly<{
    agent: AgentRecord;
    runId: RunId;
    scope: ScopeRef;
    pinnedConfigToken?: ConfigToken;
    inputTurnContexts?: readonly ContextCandidate[];
    needsContextConfig: boolean;
    resolveModelStream: boolean;
    allowDeferred: boolean;
    ephemeral?: boolean;
    signal: AbortSignal;
  }>): Promise<TurnPreparationResult> {
    const { agent, runId, scope } = input;
    const store = this.storeForAgent(agent.id);
    const history = await store.history(agent.id);
    const lastMessage = history.at(-1);
    const expectedHistoryHead = lastMessage
      ? { id: lastMessage.id, revision: lastMessage.messageRevision ?? 0 }
      : null;
    const messages = input.needsContextConfig ? await store.contextMessages(agent.id) : [];
    const expectedConfigDigest = canonicalAgentConfigDigest(agent.currentConfig);

    let snapshot: ConfigurationSnapshot;
    let sourceRevisions: PreparedTurn["expectedSourceRevisions"] = { agent: [], tool: [], skill: [], phase: [] };
    if (input.pinnedConfigToken !== undefined) {
      const stored = await store.getSnapshot(agent.id, input.pinnedConfigToken);
      if (!stored) {
        return { kind: "unavailable", reason: "Pinned configuration snapshot is not retained." };
      }
      this.assertSnapshotAuthorized(stored, { agentId: agent.id, agentMetadata: agent.metadata, scope });
      snapshot = stored;
    } else {
      const view = this.viewFor({ agentId: agent.id, agentMetadata: agent.metadata, scope });
      const resolved = resolveConfigurationSnapshot(this.resources, agent.currentConfig, {
        view,
        defaultModel: this.defaultModel,
      });
      snapshot = resolved.snapshot;
      sourceRevisions = resolved.sourceRevisions;
    }

    let resolvedStream: ResolvedModelStream | undefined;
    if (input.resolveModelStream) {
      const modelRes = await this.resolveStreamsForSnapshot({
        snapshot,
        agentId: agent.id,
        ...(agent.metadata === undefined ? {} : { agentMetadata: agent.metadata }),
        runId,
        scope,
        ephemeral: input.ephemeral === true,
        pinned: input.pinnedConfigToken !== undefined,
        allowDeferred: input.allowDeferred,
        signal: input.signal,
      });
      if (modelRes.kind === "deferred") return modelRes;
      if (modelRes.kind === "unavailable") return modelRes;
      snapshot = modelRes.snapshot;
      resolvedStream = {
        model: modelRes.model,
        stream: modelRes.stream,
        ...(modelRes.contextWindow === undefined ? {} : { contextWindow: modelRes.contextWindow }),
      };
    }

    const turnContexts = resolveTurnContexts(
      snapshot.contexts,
      agent.currentConfig.turnContexts,
      input.inputTurnContexts,
    );

    let configuration: Omit<ContextConfiguration, "token"> | undefined;
    if (input.needsContextConfig) {
      const view = configurationView(snapshot);
      const decided = await decideContextConfiguration({
        messages,
        token: "__pending__" as ConfigToken,
        view,
        resolveView: async (token) => {
          const prev = await store.getSnapshot(agent.id, token);
          return prev ? configurationView(prev) : undefined;
        },
      });
      if (decided !== undefined) {
        const { token: _omitToken, ...rest } = decided;
        configuration = rest;
      }
    }

    // Recheck grants immediately before handing off to synchronous Store commit.
    if (input.pinnedConfigToken === undefined) {
      const recheckView = this.viewFor({ agentId: agent.id, agentMetadata: agent.metadata, scope });
      const currentRevisions = this.resources.resolveView(recheckView).revisions;
      if (canonicalJson(currentRevisions as never) !== canonicalJson(sourceRevisions as never)) {
        return { kind: "stale" };
      }
    }

    return {
      kind: "ready",
      turn: {
        snapshot,
        turnContexts,
        ...(configuration === undefined ? {} : { configuration }),
        expectedConfigDigest,
        expectedHistoryHead,
        expectedSourceRevisions: sourceRevisions,
      },
      ...(resolvedStream === undefined ? {} : { resolvedModelStream: resolvedStream }),
    };
  }

  private cancelLiveInteractions(runId: RunId, reason: string): void {
    this.liveInteractions.cancel(runId, reason);
  }

  private async handleRunEnd(runId: RunId, agentId: AgentId, outcome: unknown): Promise<void> {
    this.cancelLiveInteractions(runId, "Run ended.");
    if (this.startedRuns.has(runId)) {
      this.startedRuns.delete(runId);
      await this.resources.extensionRunner.emitRunEnd({ runId, agentId, outcome });
    }
    this.resources.extensionRunner.dropRunState(runId);
  }

  async load(input: ResourceLoadInput): Promise<LoadResult> {
    this.assertOpen();
    return this.resources.load(input);
  }

  async unload(input: ResourceUnloadInput): Promise<LoadResult> {
    this.assertOpen();
    return this.resources.unload(input);
  }

  private ensureEphemeralOwned(): Promise<OwnedStore> {
    if (this.ephemeralOwned) return Promise.resolve(this.ephemeralOwned);
    if (!this.ephemeralInit) {
      const store = new InMemoryStore();
      this.ephemeralInit = store.openOwner({ ownerId: createId("ephemeral-owner"), leaseMs: OWNER_LEASE_MS }).then((owned) => {
        this.ephemeralOwned = owned;
        return owned;
      });
    }
    return this.ephemeralInit;
  }

  private storeForAgent(agentId: AgentId): OwnedStore {
    return this.ephemeralAgents.has(agentId) && this.ephemeralOwned ? this.ephemeralOwned : this.owned;
  }

  private storeForRun(runId: RunId): OwnedStore {
    return this.ephemeralRuns.has(runId) && this.ephemeralOwned ? this.ephemeralOwned : this.owned;
  }

  private durableExecutionCount(): number {
    let count = 0;
    for (const runId of this.executions.keys()) {
      if (!this.ephemeralRuns.has(runId)) count += 1;
    }
    return count;
  }

  private async createAgentInternal(
    config: AgentConfig,
    options: CreateAgentOptions = {},
  ): Promise<AgentId> {
    this.assertOpen();
    if (options.agentId !== undefined) assertEphemeralAgentId(options.agentId);
    const parsed = parseAgentConfig(config);
    if (options.ephemeral) {
      if (options.parentAgentId !== undefined) await this.requireAgent(options.parentAgentId);
      const store = await this.ensureEphemeralOwned();
      const created = await store.createAgentWithConfiguration({
        configuration: parsed,
        ...(options.agentId === undefined ? {} : { agentId: options.agentId }),
        ...(options.metadata === undefined ? {} : { metadata: options.metadata }),
        ...(options.parentAgentId !== undefined && this.ephemeralAgents.has(options.parentAgentId)
          ? { parentAgentId: options.parentAgentId }
          : {}),
        ...(options.historySeed === undefined ? {} : { historySeed: options.historySeed }),
        idempotencyKey: options.idempotencyKey ?? crypto.randomUUID(),
      });
      this.ephemeralAgents.add(created.id);
      if (options.parentAgentId !== undefined) this.ephemeralParents.set(created.id, options.parentAgentId);
      return created.id;
    }
    const created = await this.owned.createAgentWithConfiguration({
      configuration: parsed,
      ...(options.agentId === undefined ? {} : { agentId: options.agentId }),
      ...(options.metadata === undefined ? {} : { metadata: options.metadata }),
      ...(options.parentAgentId === undefined ? {} : { parentAgentId: options.parentAgentId }),
      ...(options.historySeed === undefined ? {} : { historySeed: options.historySeed }),
      idempotencyKey: options.idempotencyKey ?? crypto.randomUUID(),
    });
    return created.id;
  }

  async createAgent(
    config: AgentConfig,
    options: CreateAgentOptions = {},
  ): Promise<AgentId> {
    return this.createAgentInternal(config, options);
  }

  async updateAgentConfig(agentId: AgentId, config: AgentConfig, options: { idempotencyKey: string }): Promise<void> {
    this.assertOpen();
    const parsed = parseAgentConfig(config);
    await this.storeForAgent(agentId).updateAgentConfig({
      agentId,
      configuration: parsed,
      idempotencyKey: options.idempotencyKey,
    });
  }

  async deleteAgent(input: AgentDeletionRequest): Promise<void> {
    this.assertOpen();
    const store = this.storeForAgent(input.agentId);
    const runs = await store.listRuns({ agentId: input.agentId });
    for (const run of runs) {
      if (["queued", "running", "input_required"].includes(run.state)) {
        await this.cancel(run.id, "Agent deleted.");
      }
    }
    await store.deleteAgent(input);
    if (this.ephemeralAgents.delete(input.agentId)) {
      this.ephemeralParents.delete(input.agentId);
      for (const run of runs) {
        this.ephemeralRuns.delete(run.id);
        this.cleanupEphemeralRunTimer(run.id);
        this.ephemeralRunMeta.delete(run.id);
      }
    }
  }

  async revise(agentId: AgentId, input: {
    messageId: MessageId;
    expectedMessageRevision: number;
    content: UserContent;
    operationId: string;
    effectDigestConfirmation?: string;
  }): Promise<MessageRevisionResult> {
    this.assertOpen();
    const isEphemeral = this.ephemeralAgents.has(agentId);
    const result = await this.storeForAgent(agentId).reviseMessage({ agentId, ...input });
    if (isEphemeral) this.ephemeralRuns.add(result.replacementRun.id);
    for (const runId of result.invalidatedRunIds) {
      const execution = this.executions.get(runId);
      if (execution) {
        execution.controller.abort();
        this.transientEvents.clear(runId, execution.executionId);
      }
    }
    if (isEphemeral) this.pumpEphemeralAgent(agentId);
    else void this.pump();
    return result;
  }

  async compact(input: { now?: string; retentionMs?: number; pruneConsumedEvents?: boolean; pruneOrphanSnapshots?: boolean } = {}) {
    this.assertOpen();
    return this.owned.compact(input);
  }

  async exportWorkingSet(
    agentId: AgentId,
    options: { anchor?: WorkingSetAnchor } = {},
  ): Promise<PortableWorkingSet> {
    this.assertOpen();
    const agent = await this.requireAgent(agentId);
    const configuration = parseAgentConfig(agent.currentConfig);
    const configDigest = canonicalAgentConfigDigest(configuration);
    const scope = agent.scope ?? [];
    const window = this.owned.activeMessagesAfterCompaction
      ? await this.owned.activeMessagesAfterCompaction(agentId)
      : {
          compaction: await this.owned.getContextCompaction?.(agentId),
          messages: await this.owned.history(agentId),
        };
    const compaction = window.compaction;
    const activeMessages = window.messages;
    const referencedTokens = new Set<ConfigToken>();
    for (const message of activeMessages) {
      if (message.configuration?.token) referencedTokens.add(message.configuration.token);
    }
    if (compaction?.configuration?.token) referencedTokens.add(compaction.configuration.token);

    const snapshots: PortableWorkingSetSnapshot[] = [];
    for (const token of [...referencedTokens].sort((a, b) => String(a).localeCompare(String(b)))) {
      const snapshot = await this.owned.getSnapshot(agentId, token);
      if (!snapshot) {
        throw new RuntimeError("configuration_unavailable", {
          agentId,
          retryable: false,
          reason: `Referenced configuration snapshot "${token}" is missing.`,
        });
      }
      snapshots.push({
        token: String(token),
        digest: configurationSnapshotDigest(snapshot),
        snapshot,
      });
    }
    const anchor = options.anchor;
    const payload = {
      version: 1 as const,
      agentId,
      scope,
      configuration,
      configDigest,
      snapshots,
      ...(compaction === undefined ? {} : { compaction }),
      activeMessages,
      ...(anchor === undefined ? {} : { anchor }),
    };
    return {
      ...payload,
      workingSetDigest: sha256Hex(canonicalJson(payload as never)),
      exportedAt: new Date().toISOString(),
    };
  }

  async hydrateWorkingSet(
    workingSet: PortableWorkingSet,
    options: {
      idempotencyKey?: string;
      metadata?: JsonObject;
      expectedAnchor?: WorkingSetAnchor;
      expectedConfigDigest?: string;
    } = {},
  ): Promise<AgentId> {
    this.assertOpen();
    if (!workingSet || workingSet.version !== 1) {
      throw new RuntimeError("invalid_argument", { argument: "workingSet.version", reason: "Unsupported working set version; expected 1." });
    }
    const parsedConfig = parseAgentConfig(workingSet.configuration);
    const scope = normalizeScopeRef(workingSet.scope, "workingSet.scope");
    const computedConfigDigest = canonicalAgentConfigDigest(parsedConfig);
    if (computedConfigDigest !== workingSet.configDigest) {
      throw new RuntimeError("invalid_argument", {
        argument: "workingSet.configDigest",
        reason: `Config digest mismatch: expected ${workingSet.configDigest}, got ${computedConfigDigest}.`,
      });
    }
    if (!Array.isArray(workingSet.snapshots)) {
      throw new RuntimeError("invalid_argument", { argument: "workingSet.snapshots", reason: "Working set snapshots must be an array." });
    }
    const tokenSet = new Set<string>();
    for (const item of workingSet.snapshots) {
      if (!item || typeof item.token !== "string" || item.token.trim() === "" || !isConfigurationSnapshot(item.snapshot)) {
        throw new RuntimeError("invalid_argument", { argument: "workingSet.snapshots", reason: "Invalid snapshot entry in working set." });
      }
      if (tokenSet.has(item.token)) {
        throw new RuntimeError("invalid_argument", { argument: "workingSet.snapshots", reason: `Duplicate snapshot token "${item.token}".` });
      }
      const actualDigest = configurationSnapshotDigest(item.snapshot);
      if (actualDigest !== item.digest) {
        throw new RuntimeError("invalid_argument", {
          argument: "workingSet.snapshots",
          reason: `Snapshot "${item.token}" digest mismatch.`,
        });
      }
      tokenSet.add(item.token);
    }
    for (const msg of workingSet.activeMessages) {
      if (msg.configuration?.token && !tokenSet.has(String(msg.configuration.token))) {
        throw new RuntimeError("invalid_argument", {
          argument: "workingSet.activeMessages",
          reason: `Dangling snapshot token "${msg.configuration.token}" in activeMessages.`,
        });
      }
    }
    if (workingSet.compaction?.configuration?.token && !tokenSet.has(String(workingSet.compaction.configuration.token))) {
      throw new RuntimeError("invalid_argument", {
        argument: "workingSet.compaction",
        reason: `Dangling snapshot token "${workingSet.compaction.configuration.token}" in compaction.`,
      });
    }

    const sortedSnapshots = [...workingSet.snapshots].sort((a, b) => a.token.localeCompare(b.token));
    const computedWorkingSetDigest = sha256Hex(canonicalJson({
      version: workingSet.version,
      agentId: workingSet.agentId,
      scope,
      configuration: workingSet.configuration,
      configDigest: workingSet.configDigest,
      snapshots: sortedSnapshots,
      ...(workingSet.compaction === undefined ? {} : { compaction: workingSet.compaction }),
      activeMessages: workingSet.activeMessages,
      ...(workingSet.anchor === undefined ? {} : { anchor: workingSet.anchor }),
    } as never));
    if (computedWorkingSetDigest !== workingSet.workingSetDigest) {
      throw new RuntimeError("invalid_argument", {
        argument: "workingSet.workingSetDigest",
        reason: `Working set digest mismatch: expected ${workingSet.workingSetDigest}, got ${computedWorkingSetDigest}.`,
      });
    }
    if (options.expectedConfigDigest !== undefined && options.expectedConfigDigest !== workingSet.configDigest) {
      throw new RuntimeError("invalid_argument", {
        argument: "expectedConfigDigest",
        reason: `Expected config digest ${options.expectedConfigDigest}, got ${workingSet.configDigest}.`,
      });
    }
    if (options.expectedAnchor !== undefined) {
      const actual = workingSet.anchor;
      if (
        !actual
        || actual.bindingId !== options.expectedAnchor.bindingId
        || actual.generation !== options.expectedAnchor.generation
        || actual.throughSeq !== options.expectedAnchor.throughSeq
      ) {
        throw new RuntimeError("invalid_argument", {
          argument: "expectedAnchor",
          reason: `Anchor mismatch: expected ${JSON.stringify(options.expectedAnchor)}, got ${JSON.stringify(actual ?? null)}.`,
        });
      }
    }

    // Verify current host scope, resource grants, bindings, and model authorization.
    const probeRunId = createId("hydrate") as RunId;
    const probeSignal = new AbortController().signal;
    for (const item of sortedSnapshots) {
      this.assertSnapshotAuthorized(item.snapshot, {
        agentId: workingSet.agentId,
        ...(options.metadata === undefined ? {} : { agentMetadata: options.metadata }),
        scope,
        requireLiveBindings: true,
      });
      if (this.resolveModelStream) {
        const modelRes = await this.resolveStreamsForSnapshot({
          snapshot: item.snapshot,
          agentId: workingSet.agentId,
          ...(options.metadata === undefined ? {} : { agentMetadata: options.metadata }),
          runId: probeRunId,
          scope,
          ephemeral: false,
          pinned: true,
          allowDeferred: false,
          signal: probeSignal,
        });
        if (modelRes.kind !== "available") {
          throw new RuntimeError("configuration_unavailable", {
            agentId: workingSet.agentId,
            retryable: false,
            reason: modelRes.kind === "unavailable" ? modelRes.reason : "Model unavailable during hydration.",
          });
        }
      }
    }

    const created = await this.owned.createAgentWithConfiguration({
      configuration: parsedConfig,
      workingSet: { ...workingSet, scope, snapshots: sortedSnapshots },
      ...(options.metadata === undefined ? {} : { metadata: options.metadata }),
      idempotencyKey: options.idempotencyKey ?? crypto.randomUUID(),
    });
    return created.id;
  }

  private async contextStatus(agentId: AgentId, options: { contextWindow?: number } = {}): Promise<ContextStatus> {
    this.assertOpen();
    const agent = await this.requireAgent(agentId);
    const contextWindow = options.contextWindow ?? await this.resolveContextWindow(agent);
    return this.storeForAgent(agentId).contextStatus(agentId, contextWindow);
  }

  private async startControlPhaseRun(
    agentId: AgentId,
    options: ControlPhaseRunOptions,
  ): Promise<AgentRun> {
    this.assertOpen();
    if (options.metadata !== undefined) {
      assertMetadata(options.metadata, "metadata");
      if (Object.prototype.hasOwnProperty.call(options.metadata, "rowan")) {
        throw new TypeError("metadata.rowan is reserved for Rowan Control Run metadata");
      }
    }
    const isEphemeral = this.ephemeralAgents.has(agentId);
    const store = this.storeForAgent(agentId);
    const agent = await this.requireAgent(agentId);
    if (!agent.activatedAt) throw new RuntimeError("agent_not_found", { agentId });
    const active = (await store.listRuns({ agentId }))
      .filter((run) => ["queued", "running", "input_required"].includes(run.state));
    const existing = active.find((run) => controlRunPhase(run) === options.phase);
    if (existing) return this.createRunHandle(existing.id);
    const blocking = active.find((run) => !isControlRun(run)
      && (run.state === "queued" || run.state === "running" || (run.state === "input_required" && run.execution !== undefined)));
    if (blocking) throw new RuntimeError("context_busy", { agentId, runId: blocking.id, actual: blocking.state });
    const metadata: JsonObject = {
      ...(options.metadata ?? {}),
      rowan: {
        kind: "phase",
        phase: options.phase,
        ...(options.payload === undefined ? {} : { payload: options.payload }),
        ...(options.yieldToInput ? { yieldToInput: true } : {}),
      },
    };
    const run = await store.createRun({
      agentId,
      input: options.input ?? "",
      metadata,
      ...(options.scope === undefined ? {} : { scope: options.scope }),
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(options.turnContexts === undefined ? {} : { turnContexts: options.turnContexts }),
      idempotencyKey: options.idempotencyKey ?? createId(`phase-${options.phase}`),
    });
    if (isEphemeral) {
      this.ephemeralRuns.add(run.id);
      this.pumpEphemeralAgent(agentId);
    } else {
      void this.pump();
    }
    return this.createRunHandle(run.id);
  }

  private validateEphemeralControlOptions(options: Readonly<{ signal?: AbortSignal; timeoutMs?: number }>): void {
    if (
      options.timeoutMs !== undefined
      && (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0 || options.timeoutMs > MAX_TIMEOUT_MS)
    ) {
      throw new RangeError(`timeoutMs must be a positive finite number no greater than ${MAX_TIMEOUT_MS}`);
    }
    if (options.signal?.aborted) {
      throw options.signal.reason !== undefined ? options.signal.reason : abortError("Ephemeral run aborted.");
    }
    if (options.signal != null && typeof options.signal.addEventListener !== "function") {
      throw new TypeError("options.signal must be an AbortSignal");
    }
  }

  private registerEphemeralRunMeta(
    runId: RunId,
    agentId: AgentId,
    options: Readonly<{
      oneShot: boolean;
      originalConfig?: AgentConfig;
      originalOptions?: EphemeralRunOptions;
      signal?: AbortSignal;
      timeoutMs?: number;
    }>,
  ): EphemeralRunMeta {
    const meta: EphemeralRunMeta = {
      agentId,
      oneShot: options.oneShot,
      ...(options.originalConfig === undefined ? {} : { originalConfig: options.originalConfig }),
      ...(options.originalOptions === undefined ? {} : { originalOptions: options.originalOptions }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      ...(options.oneShot ? { earlyEvents: [] } : {}),
      settled: deferred<void>(),
    };
    if (options.signal) {
      meta.onCallerAbort = () => {
        const reason = options.signal!.reason instanceof Error
          ? options.signal!.reason.message
          : String(options.signal!.reason ?? "Ephemeral run aborted.");
        meta.callerCancelled = true;
        meta.cancelReason = reason;
        this.triggerEphemeralTermination(runId, { reason, abortValue: options.signal!.reason ?? abortError(reason) });
      };
      options.signal.addEventListener("abort", meta.onCallerAbort, { once: true });
    }
    if (options.timeoutMs !== undefined) {
      meta.timer = setTimeout(() => {
        if (meta.timedOut || meta.callerCancelled) return;
        const err = new Error(`Ephemeral run timed out after ${options.timeoutMs}ms.`);
        err.name = "TimeoutError";
        meta.timedOut = err;
        this.triggerEphemeralTermination(runId, {
          failure: { code: "timeout", message: err.message, timeoutMs: options.timeoutMs! },
          reason: err.message,
          abortValue: err,
        });
      }, options.timeoutMs);
    }
    this.ephemeralRunMeta.set(runId, meta);
    return meta;
  }

  private triggerEphemeralTermination(
    runId: RunId,
    input: Readonly<{ failure?: RunFailure; reason: string; abortValue: unknown }>,
  ): void {
    if (!input.failure) {
      this.cancellationRequested.add(runId);
      this.cancellationReasons.set(runId, input.reason);
    }
    this.cancelLiveInteractions(runId, input.reason);
    const hasActiveWork = this.executions.has(runId) || this.executionDone.has(runId) || this.preparationControllers.has(runId);
    this.preparationControllers.get(runId)?.abort(input.abortValue);
    this.executions.get(runId)?.controller.abort(input.abortValue);
    if (!hasActiveWork) {
      const task = this.settleInactiveEphemeralRun(runId, input.failure, input.reason).finally(() => {
        this.ephemeralTasks.delete(task);
      });
      this.ephemeralTasks.add(task);
    }
  }

  private async settleInactiveEphemeralRun(
    runId: RunId,
    failure: RunFailure | undefined,
    reason: string,
  ): Promise<void> {
    const store = this.ephemeralOwned;
    const meta = this.ephemeralRunMeta.get(runId);
    if (!store || !meta) return;
    const snapshot = await store.snapshotRun(runId).catch(() => undefined);
    if (!snapshot || isTerminalRunState(snapshot.state)) {
      await this.finalizeEphemeralRun(runId, store, meta);
      return;
    }
    // If an executor claimed the run concurrently while awaiting snapshot, let it handle settlement.
    if (this.executions.has(runId) || this.executionDone.has(runId)) {
      this.executions.get(runId)?.controller.abort(meta.timedOut ?? abortError(reason));
      return;
    }
    this.settlingRuns.add(runId);
    try {
      if (this.startedRuns.has(runId)) {
        const endOutcome = failure
          ? { id: createId("out"), status: "failed", message: failure.message, error: failure }
          : { id: createId("out"), status: "cancelled", message: reason };
        await this.handleRunEnd(runId, snapshot.agentId, endOutcome);
      } else {
        this.resources.extensionRunner.dropRunState(runId);
      }
      await rm(ephemeralArchiveDir(runId), { recursive: true, force: true }).catch(() => undefined);
      await store.cancelRun({
        runId,
        expectedRevision: snapshot.revision,
        ...(failure ? { failure } : { reason }),
      }).catch(() => undefined);
      await this.finalizeEphemeralRun(runId, store, meta);
    } finally {
      this.settlingRuns.delete(runId);
    }
  }

  private cleanupEphemeralRunTimer(runId: RunId): void {
    const meta = this.ephemeralRunMeta.get(runId);
    if (!meta) return;
    if (meta.timer !== undefined) {
      clearTimeout(meta.timer);
      meta.timer = undefined;
    }
    if (meta.onCallerAbort && meta.signal) {
      meta.signal.removeEventListener("abort", meta.onCallerAbort);
      meta.onCallerAbort = undefined;
    }
  }

  private async startAgentRun(
    agentId: AgentId,
    input: UserInput,
    options: EphemeralAgentRunOptions,
  ): Promise<AgentRun> {
    this.assertOpen();
    assertStartOptions(options);
    const isEphemeral = this.ephemeralAgents.has(agentId);
    if (isEphemeral) {
      this.validateEphemeralControlOptions(options);
      if (options.metadata !== undefined) assertMetadata(options.metadata, "metadata");
    }
    const store = this.storeForAgent(agentId);
    const normalizedTurnContexts = normalizeContextCandidates(options.turnContexts, "options.turnContexts");
    const agent0 = await this.requireAgent(agentId);
    if (!agent0.activatedAt) throw new RuntimeError("agent_not_found", { agentId });

    if (!isControlMetadata(options.metadata)) {
      const activeRuns = (await store.listRuns({ agentId }))
        .filter((r) => !["completed", "failed", "cancelled"].includes(r.state));
      for (const run of activeRuns) {
        if (isYieldingControlPhaseRun(run)) {
          await this.cancel(run.id, "Yielded to input.");
        }
      }
    }

    const idempotencyKey = options.idempotencyKey ?? (isEphemeral ? createId("ephemeral-run") : undefined);
    if (idempotencyKey === undefined) {
      throw new TypeError("Durable run requires options.idempotencyKey");
    }

    for (let attempt = 0; attempt < MAX_PREPARE_RETRIES; attempt += 1) {
      const agent = await this.requireAgent(agentId);
      const effectiveScope = options.scope !== undefined
        ? normalizeScopeRef(options.scope, "options.scope")
        : (agent.scope ?? []);
      const waitingBoundary = !isControlMetadata(options.metadata)
        ? (await store.listRuns({ agentId })).find((candidate) =>
            candidate.state === "input_required"
            && candidate.execution === undefined
            && (candidate.openInteractions ?? []).some((interaction) =>
              interaction.kind === "user_input" && interaction.turnBoundary === true))
        : undefined;

      const needsPrePin = options.phasePayload !== undefined || options.entryPhases !== undefined;
      let preparedTurn: PreparedTurn | undefined;
      let phasePayload: JsonValue | undefined;

      if (waitingBoundary || needsPrePin) {
        const prepared = await this.prepareTurnFor({
          agent,
          runId: waitingBoundary?.id ?? (createId("prep") as RunId),
          scope: effectiveScope,
          ...(normalizedTurnContexts === undefined ? {} : { inputTurnContexts: normalizedTurnContexts }),
          needsContextConfig: Boolean(waitingBoundary),
          resolveModelStream: Boolean(waitingBoundary),
          allowDeferred: false,
          ...(isEphemeral ? { ephemeral: true } : {}),
          signal: options.signal ?? new AbortController().signal,
        });
        if (prepared.kind === "stale") continue;
        if (prepared.kind !== "ready") {
          throw new RuntimeError("configuration_unavailable", {
            agentId,
            retryable: prepared.kind === "deferred",
            reason: prepared.kind === "unavailable" ? prepared.reason : "Configuration is deferred.",
          });
        }
        preparedTurn = prepared.turn;
        if (options.phasePayload !== undefined) {
          const context = projectSnapshotContext(prepared.turn.snapshot);
          const entryPhaseId = normalizePhaseRegistry(context.phases).entryPhaseId;
          const phase = entryPhaseId ? context.phases?.phases.get(entryPhaseId) : undefined;
          phasePayload = preparePhasePayload(phase?.input, options.phasePayload);
        }
      }

      try {
        const run = await store.createRun({
          agentId,
          input,
          ...(options.metadata === undefined ? {} : { metadata: options.metadata }),
          ...(options.scope === undefined ? {} : { scope: effectiveScope }),
          ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
          ...(normalizedTurnContexts === undefined ? {} : { turnContexts: normalizedTurnContexts }),
          ...(phasePayload === undefined ? {} : { phasePayload }),
          ...(options.entryPhases === undefined ? {} : { entryPhases: options.entryPhases }),
          ...(preparedTurn === undefined ? {} : { turn: preparedTurn }),
          idempotencyKey,
        });
        const meta = this.registerCreatedRun(run, isEphemeral, {
          oneShot: false,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
          ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        });
        return this.createRunHandle(run.id, meta);
      } catch (error) {
        if (error instanceof RuntimeError && error.code === "run_state_conflict" && preparedTurn !== undefined && attempt + 1 < MAX_PREPARE_RETRIES) {
          continue;
        }
        throw error;
      }
    }
    throw new RuntimeError("configuration_unavailable", {
      agentId,
      retryable: true,
      reason: "Turn preparation repeatedly raced with concurrent state changes.",
    });
  }

  private async startEphemeralOneShot(
    config: AgentConfig,
    input: UserInput,
    options: EphemeralRunOptions = {},
    historySeed?: HistorySeed,
  ): Promise<AgentRun> {
    this.assertOpen();
    this.validateEphemeralControlOptions(options);
    assertStartOptions(options);
    if (options.agentId !== undefined) assertEphemeralAgentId(options.agentId);
    if (options.metadata !== undefined) assertMetadata(options.metadata, "metadata");

    const oneShot = options.keepAgent !== true;
    const agentId = await this.createAgentInternal(config, {
      ephemeral: true,
      ...(options.agentId === undefined ? {} : { agentId: options.agentId }),
      ...(options.parentAgentId === undefined ? {} : { parentAgentId: options.parentAgentId }),
      ...(options.metadata === undefined ? {} : { metadata: options.metadata }),
      ...(historySeed === undefined ? {} : { historySeed }),
      idempotencyKey: createId("ephemeral-agent"),
    });
    const store = this.storeForAgent(agentId);
    const scope = options.scope === undefined ? undefined : normalizeScopeRef(options.scope, "options.scope");
    const turnContexts = normalizeContextCandidates(options.turnContexts, "options.turnContexts");
    let run: RunRecord;
    try {
      run = await store.createRun({
        agentId,
        input,
        ...(options.metadata === undefined ? {} : { metadata: options.metadata }),
        ...(scope === undefined ? {} : { scope }),
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        ...(turnContexts === undefined ? {} : { turnContexts }),
        ...(options.phasePayload === undefined ? {} : { phasePayload: options.phasePayload }),
        ...(options.entryPhases === undefined ? {} : { entryPhases: options.entryPhases }),
        idempotencyKey: createId("ephemeral-run"),
      });
    } catch (error) {
      await store.deleteAgent({ agentId, expectedRunIds: [], confirmation: "agent-delete-v1" }).catch(() => undefined);
      this.ephemeralAgents.delete(agentId);
      this.ephemeralParents.delete(agentId);
      throw error;
    }

    const meta = this.registerCreatedRun(run, true, {
      oneShot,
      ...(oneShot ? { originalConfig: config, originalOptions: options } : {}),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    });
    return this.createRunHandle(run.id, meta);
  }

  private registerCreatedRun(
    run: RunRecord,
    isEphemeral: boolean,
    ephemeralOptions: Readonly<{
      oneShot: boolean;
      originalConfig?: AgentConfig;
      originalOptions?: EphemeralRunOptions;
      signal?: AbortSignal;
      timeoutMs?: number;
    }>,
  ): EphemeralRunMeta | undefined {
    let meta: EphemeralRunMeta | undefined;
    if (isEphemeral) {
      this.ephemeralRuns.add(run.id);
      meta = this.ephemeralRunMeta.get(run.id) ?? this.registerEphemeralRunMeta(run.id, run.agentId, ephemeralOptions);
    }
    this.executions.get(run.id)?.onRevision(run.revision);
    this.liveInteractions.resolveReplied(run);
    if (isEphemeral) this.pumpEphemeralAgent(run.agentId);
    else void this.pump();
    return meta;
  }

  run(agentId: AgentId, input: UserInput, options: DurableRunOptions | EphemeralAgentRunOptions): Promise<AgentRun>;
  run(agentId: AgentId, input: UserInput): Promise<AgentRun>;
  run(agentId: AgentId, options: ControlPhaseRunOptions): Promise<AgentRun>;
  run(config: AgentConfig, input: UserInput, options?: EphemeralRunOptions): Promise<AgentRun>;
  run(
    first: AgentId | AgentConfig,
    second: UserInput | ControlPhaseRunOptions,
    third?: DurableRunOptions | EphemeralAgentRunOptions | EphemeralRunOptions,
  ): Promise<AgentRun> {
    if (typeof first === "string") {
      if (third !== undefined) {
        return this.startAgentRun(first, second as UserInput, third as EphemeralAgentRunOptions);
      }
      const isControlPhase = second !== null
        && typeof second === "object"
        && !Array.isArray(second)
        && typeof (second as { phase?: unknown }).phase === "string"
        && (second as { phase: string }).phase.trim().length > 0;
      if (isControlPhase) {
        return this.startControlPhaseRun(first, second as ControlPhaseRunOptions);
      }
      if (this.ephemeralAgents.has(first)) {
        return this.startAgentRun(first, second as UserInput, {});
      }
      throw new TypeError("Control phase run requires an options object with a non-empty string phase");
    }
    return this.startEphemeralOneShot(first, second as UserInput, third as EphemeralRunOptions | undefined);
  }

  getRun(runId: RunId): AgentRun {
    return this.createRunHandle(runId);
  }

  private createRunHandle(runId: RunId, pinnedMeta?: EphemeralRunMeta): AgentRun {
    const delegate: DurableRunDelegate = {
      snapshot: (id) => pinnedMeta?.frozen ? Promise.resolve(structuredClone(pinnedMeta.frozen.snapshot)) : this.snapshot(id),
      messages: (id) => pinnedMeta?.frozen ? Promise.resolve(structuredClone(pinnedMeta.frozen.messages)) : this.messages(id),
      observe: (id, options) => this.observe(id, options, pinnedMeta),
      wait: (id, options) => this.wait(id, options, pinnedMeta),
      respond: (id, input) => {
        if (pinnedMeta?.frozen) {
          return Promise.reject(new RuntimeError("input_request_conflict", { runId: id, interactionId: input.interactionId, reason: "not_found" }));
        }
        return this.respond(id, input);
      },
      steer: (id, input, handle) => this.steer(id, input, handle, pinnedMeta),
      cancel: (id, reason) => pinnedMeta?.frozen ? Promise.resolve(structuredClone(pinnedMeta.frozen.boundary)) : this.cancel(id, reason),
    };
    return new DurableRun(delegate, runId);
  }

  async listAgents(input: { after?: import("../runtime-events").AgentListCursor; limit?: number } = {}): Promise<Page<AgentSummary, import("../runtime-events").AgentListCursor>> {
    this.assertOpen();
    if (this.owned.listAgentsPage) return this.owned.listAgentsPage(input);
    return pageAgents(await this.owned.listAgents(), { ...input, storeIncarnation: this.storeIncarnation });
  }

  async listRuns(input: { agentId?: AgentId; states?: readonly RunState[]; after?: import("../runtime-events").RunListCursor; limit?: number } = {}): Promise<Page<RunSummary, import("../runtime-events").RunListCursor>> {
    this.assertOpen();
    if (this.owned.listRunsPage) return this.owned.listRunsPage(input);
    return pageRuns(await this.owned.listRuns(input), { ...input, storeIncarnation: this.storeIncarnation });
  }

  async consume(input: { consumerId: string; signal: AbortSignal; onEvent(event: DurableRunEvent, context: Readonly<{ signal: AbortSignal }>): void | Promise<void> }): Promise<DurableConsumer> {
    this.assertOpen();
    if (input.consumerId.trim().length === 0) throw new TypeError("consumerId must be non-empty");
    if (input.signal.aborted) throw abortError();
    if (this.consumers.has(input.consumerId)) throw new RuntimeError("consumer_already_active", { consumerId: input.consumerId });
    const controller = new AbortController();
    const subscription: ConsumerSubscription = { consumerId: input.consumerId, controller, input, caughtUp: deferred(), done: deferred() };
    this.consumers.set(input.consumerId, subscription);
    const onAbort = () => controller.abort();
    input.signal.addEventListener("abort", onAbort, { once: true });
    void this.runConsumer(subscription).catch((error) => {
      subscription.caughtUp.reject(error);
    }).finally(() => {
      input.signal.removeEventListener("abort", onAbort);
      this.consumers.delete(input.consumerId);
      subscription.done.resolve();
    });
    return { caughtUp: subscription.caughtUp.promise, done: subscription.done.promise, stop: () => controller.abort() };
  }

  private liveInteract(
    runId: RunId,
    request: RunInteractionRequest,
    signal: AbortSignal,
    execution: ExecutionToken,
    expectedRevision: number,
    onRevision: (revision: number) => void,
  ): Promise<JsonValue> {
    return this.liveInteractions.wait(runId, request, signal, execution, expectedRevision, onRevision);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.heartbeat) clearInterval(this.heartbeat);
    for (const runId of [...this.ephemeralRuns]) {
      const meta = this.ephemeralRunMeta.get(runId);
      if (meta && !meta.timedOut) {
        meta.callerCancelled = true;
        meta.cancelReason = "Runtime closed.";
      }
      this.cleanupEphemeralRunTimer(runId);
      this.triggerEphemeralTermination(runId, {
        reason: "Runtime closed.",
        abortValue: new RuntimeError("runtime_closed", null),
      });
    }
    while (this.ephemeralTasks.size > 0) {
      await Promise.allSettled([...this.ephemeralTasks]);
    }
    for (const controller of this.preparationControllers.values()) {
      controller.abort(new RuntimeError("runtime_closed", null));
    }
    this.preparationControllers.clear();
    for (const execution of this.executions.values()) execution.controller.abort();
    this.executions.clear();
    for (const runId of this.liveInteractions.runIds()) {
      this.cancelLiveInteractions(runId, "Runtime closed.");
    }
    this.transientEvents.close();
    for (const subscription of this.consumers.values()) subscription.controller.abort();
    await this.resources.closeExtensions();
    await this.ephemeralOwned?.sealAndReleaseOwner().catch(() => undefined);
    this.ephemeralOwned = undefined;
    this.ephemeralInit = undefined;
    this.ephemeralAgents.clear();
    this.ephemeralParents.clear();
    this.ephemeralRuns.clear();
    this.ephemeralRunMeta.clear();
    this.steeringQueues.clear();
    this.settlingRuns.clear();
    await this.owned.sealAndReleaseOwner();
  }

  private async snapshot(runId: RunId): Promise<RunSnapshot> {
    this.assertOpen();
    return this.storeForRun(runId).snapshotRun(runId);
  }

  private async messages(runId: RunId): Promise<readonly Message[]> {
    this.assertOpen();
    return this.storeForRun(runId).runMessages(runId);
  }

  async history(agentId: AgentId): Promise<readonly Message[]> {
    this.assertOpen();
    return this.storeForAgent(agentId).history(agentId);
  }

  private async respond(
    runId: RunId,
    input: {
      interactionId: string;
      input?: JsonValue;
      cancel?: boolean;
      metadata?: JsonObject;
      turnContexts?: readonly ContextCandidate[];
    },
  ): Promise<void> {
    this.assertOpen();
    if (input.metadata !== undefined) assertMetadata(input.metadata, "input.metadata");
    const normalizedTurnContexts = normalizeContextCandidates(input.turnContexts, "input.turnContexts");
    const isEphemeral = this.ephemeralRuns.has(runId);
    const store = this.storeForRun(runId);
    const live = this.liveInteractions.get(runId, input.interactionId);
    if (live) await live.ready;
    if (!input.cancel && input.input === undefined) {
      const error = new TypeError("respond requires input or cancel: true");
      live?.reject(error);
      throw error;
    }

    for (let attempt = 0; attempt < MAX_PREPARE_RETRIES; attempt += 1) {
      const snapshot = await store.snapshotRun(runId);
      if (snapshot.state !== "input_required" || !snapshot.interactions.some((interaction) => interaction.id === input.interactionId)) {
        throw new RuntimeError("input_request_conflict", { runId, interactionId: input.interactionId, reason: "not_found" });
      }
      const target = snapshot.interactions.find((interaction) => interaction.id === input.interactionId)!;
      const isTurnBoundary = target.kind === "user_input" && target.turnBoundary === true;
      if (normalizedTurnContexts !== undefined && (input.cancel === true || !isTurnBoundary)) {
        throw new TypeError("turnContexts is only supported on non-cancelled turn-boundary user_input answers.");
      }

      let preparedTurn: PreparedTurn | undefined;
      if (!input.cancel && isTurnBoundary) {
        const run = (await store.listRuns({ agentId: snapshot.agentId })).find(({ id }) => id === runId);
        if (run !== undefined && run.execution === undefined) {
          const agent = await this.requireAgent(snapshot.agentId);
          const prepared = await this.prepareTurnFor({
            agent,
            runId,
            scope: run.scope,
            ...(normalizedTurnContexts === undefined ? {} : { inputTurnContexts: normalizedTurnContexts }),
            needsContextConfig: true,
            resolveModelStream: true,
            allowDeferred: false,
            ...(isEphemeral ? { ephemeral: true } : {}),
            signal: new AbortController().signal,
          });
          if (prepared.kind === "stale") continue;
          if (prepared.kind !== "ready") {
            throw new RuntimeError("configuration_unavailable", {
              agentId: agent.id,
              runId,
              retryable: prepared.kind === "deferred",
              reason: prepared.kind === "unavailable" ? prepared.reason : "Configuration is deferred.",
            });
          }
          preparedTurn = prepared.turn;
        }
      }

      try {
        const answered = await store.answerInteraction({
          runId,
          interactionId: input.interactionId,
          expectedRevision: snapshot.revision,
          input: input.input,
          cancel: input.cancel,
          metadata: input.metadata,
          ...(preparedTurn === undefined ? {} : { turn: preparedTurn }),
        });
        this.executions.get(runId)?.onRevision(answered.revision);
        if (live) {
          if (input.cancel) live.reject(new RunInteractionCancelledError("Run interaction cancelled."));
          else live.resolve(input.input!);
        }
        if (answered.state === "queued") {
          if (isEphemeral) this.pumpEphemeralAgent(answered.agentId);
          else void this.pump();
        }
        return;
      } catch (error) {
        if (error instanceof RuntimeError && error.code === "run_state_conflict" && preparedTurn !== undefined && attempt + 1 < MAX_PREPARE_RETRIES) {
          continue;
        }
        throw error;
      }
    }
    throw new RuntimeError("configuration_unavailable", {
      agentId: (await store.snapshotRun(runId)).agentId,
      runId,
      retryable: true,
      reason: "Boundary interaction preparation repeatedly raced with concurrent state changes.",
    });
  }

  private async continueAfterSettled(
    runId: RunId,
    snapshot: RunSnapshot | undefined,
    normalized: UserInput,
    meta?: EphemeralRunMeta,
  ): Promise<AgentRun> {
    if (meta?.oneShot) {
      if (!meta.frozen) await meta.settled.promise;
      return this.startEphemeralOneShot(meta.originalConfig!, normalized, meta.originalOptions, meta.frozen!.history);
    }
    const agentId = snapshot?.agentId ?? meta?.agentId;
    if (!agentId) throw new RuntimeError("run_not_found", { runId });
    return this.startAgentRun(agentId, normalized, { idempotencyKey: createId("steer") });
  }

  private async steer(runId: RunId, input: UserInput, handle: AgentRun, pinnedMeta?: EphemeralRunMeta): Promise<AgentRun> {
    this.assertOpen();
    const normalized = normalizeUserInput(input);
    const meta = pinnedMeta ?? this.ephemeralRunMeta.get(runId);
    if (meta?.oneShot && (meta.frozen || !this.ephemeralRuns.has(runId))) {
      return this.continueAfterSettled(runId, undefined, normalized, meta);
    }
    const store = this.storeForRun(runId);
    const snapshot = await store.snapshotRun(runId).catch((error) => {
      if (meta?.oneShot) return undefined;
      throw error;
    });
    if (!snapshot || isTerminalRunState(snapshot.state)) {
      return this.continueAfterSettled(runId, snapshot, normalized, meta);
    }
    // Check settlingRuns synchronously immediately before pushing (no await between check and enqueue).
    if (this.settlingRuns.has(runId)) {
      const done = this.executionDone.get(runId);
      if (done) await done;
      if (meta?.oneShot && !meta.frozen) await meta.settled.promise;
      return this.continueAfterSettled(runId, snapshot, normalized, meta);
    }
    const queue = this.steeringQueues.get(runId) ?? [];
    queue.push(normalized);
    this.steeringQueues.set(runId, queue);
    return handle;
  }

  private async cancel(runId: RunId, reason?: string): Promise<RunBoundary> {
    this.assertOpen();
    const effectiveReason = reason ?? "Agent run stopped.";
    const store = this.storeForRun(runId);
    const meta = this.ephemeralRunMeta.get(runId);
    if (meta) {
      meta.callerCancelled = true;
      meta.cancelReason = effectiveReason;
    }
    this.cancelLiveInteractions(runId, effectiveReason);
    const done = this.executionDone.get(runId);
    if (done) {
      this.cancellationRequested.add(runId);
      this.cancellationReasons.set(runId, effectiveReason);
      this.executions.get(runId)?.controller.abort(abortError(effectiveReason));
      this.preparationControllers.get(runId)?.abort(abortError(effectiveReason));
      await done;
      if (meta?.frozen) return structuredClone(meta.frozen.boundary);
      return this.boundaryForSnapshot(await store.snapshotRun(runId));
    }
    const snapshot = await store.snapshotRun(runId);
    await store.cancelRun({ runId, expectedRevision: snapshot.revision, ...(reason === undefined ? {} : { reason }) });
    const active = this.executions.get(runId);
    if (active) this.transientEvents.clear(runId, active.executionId);
    active?.controller.abort();
    if (this.startedRuns.has(runId)) {
      await this.handleRunEnd(runId, snapshot.agentId, { id: createId("out"), status: "cancelled", message: effectiveReason });
    } else {
      this.resources.extensionRunner.dropRunState(runId);
    }
    if (meta) {
      await this.finalizeEphemeralRun(runId, store, meta);
      if (meta.frozen) return structuredClone(meta.frozen.boundary);
    }
    return this.boundaryForSnapshot(await store.snapshotRun(runId));
  }

  private async finalizeEphemeralRun(runId: RunId, store: OwnedStore, meta: EphemeralRunMeta): Promise<void> {
    const snapshot = await store.snapshotRun(runId).catch(() => undefined);
    if (!snapshot || !isTerminalRunState(snapshot.state)) return;
    this.cleanupEphemeralRunTimer(runId);
    const leftovers = this.steeringQueues.get(runId);
    this.steeringQueues.delete(runId);
    if (meta.oneShot && !meta.frozen) {
      const [messages, history, allEvents] = await Promise.all([
        store.runMessages(runId),
        store.history(meta.agentId),
        store.listEvents(),
      ]);
      const boundary = await this.boundaryForSnapshot(snapshot, messages);
      const events = allEvents.filter((event) => event.runId === runId);
      meta.frozen = { snapshot, messages, history, events, boundary };
      this.ephemeralAgents.delete(meta.agentId);
      this.ephemeralParents.delete(meta.agentId);
      this.ephemeralRuns.delete(runId);
      await store.deleteAgent({ agentId: meta.agentId, expectedRunIds: [runId], confirmation: "agent-delete-v1" }).catch(() => undefined);
    }
    // Drop runtime-level meta entry once settled; any live one-shot handle retains its closed-over pinnedMeta.
    this.ephemeralRunMeta.delete(runId);
    meta.settled.resolve();
    if (leftovers?.length && !this.closed) {
      for (const item of leftovers) {
        void this.continueAfterSettled(runId, snapshot, item, meta).catch(() => undefined);
      }
    }
  }

  private async finishExecution(runId: RunId, store: OwnedStore, meta?: EphemeralRunMeta): Promise<void> {
    try {
      const execution = this.executions.get(runId);
      if (execution) this.transientEvents.clear(runId, execution.executionId, true);
      this.executions.delete(runId);
      this.cancellationRequested.delete(runId);
      this.cancellationReasons.delete(runId);
      this.settlingRuns.delete(runId);
      if (meta) {
        await this.finalizeEphemeralRun(runId, store, meta);
        return;
      }
      const snapshot = await store.snapshotRun(runId).catch(() => undefined);
      if (!snapshot || isTerminalRunState(snapshot.state)) {
        const leftovers = this.steeringQueues.get(runId);
        this.steeringQueues.delete(runId);
        if (leftovers?.length && snapshot && !this.closed) {
          for (const item of leftovers) {
            void this.continueAfterSettled(runId, snapshot, item).catch(() => undefined);
          }
        }
      }
      if (!snapshot || snapshot.state !== "queued") {
        this.autoCompactionRuns.delete(runId);
      }
    } finally {
      this.executionDone.delete(runId);
    }
  }

  private pumpEphemeralAgent(agentId: AgentId): void {
    if (this.closed || !this.ephemeralOwned || this.ephemeralActiveAgents.has(agentId)) return;
    this.ephemeralActiveAgents.add(agentId);
    const loop = async () => {
      const store = this.ephemeralOwned;
      if (!store) return;
      try {
        while (this.ephemeralOwned && this.ephemeralAgents.has(agentId)) {
          const queued = await store.listRuns({ agentId, states: ["queued"] });
          const next = queued[0];
          if (!next) return;
          const meta = this.ephemeralRunMeta.get(next.id);
          const task = executeRun(this.durableExecutorHost, next, {
            store,
            ephemeral: true,
            ...(meta?.timeoutMs === undefined ? {} : { timeoutMs: meta.timeoutMs }),
            timedOut: () => meta?.timedOut,
            cancelReason: () => meta?.cancelReason,
            markSettling: () => { this.settlingRuns.add(next.id); },
            ...(meta?.earlyEvents ? { onTransientEvent: (event) => { meta.earlyEvents?.push(event); } } : {}),
          }).finally(() => this.finishExecution(next.id, store, meta));
          this.executionDone.set(next.id, task);
          await task;
        }
      } finally {
        this.ephemeralActiveAgents.delete(agentId);
        this.ephemeralTasks.delete(taskPromise);
        if (!this.closed && this.ephemeralOwned && this.ephemeralAgents.has(agentId)) {
          const pending = await this.ephemeralOwned.listRuns({ agentId, states: ["queued"] }).catch(() => []);
          if (pending.length > 0) this.pumpEphemeralAgent(agentId);
        }
      }
    };
    const taskPromise = loop();
    this.ephemeralTasks.add(taskPromise);
    void taskPromise;
  }

  private async pump(): Promise<void> {
    if (this.pumping || this.closed) return;
    this.pumping = true;
    try {
      while (!this.closed && this.durableExecutionCount() < this.concurrency) {
        const queued = await this.owned.listRuns({ states: ["queued"] });
        const next = queued
          .filter((run) => !this.activeAgents.has(run.agentId))
          .sort((left, right) => Number(isCompactControlRun(right)) - Number(isCompactControlRun(left)))[0];
        if (!next) return;
        this.activeAgents.add(next.agentId);
        const task = executeRun(this.durableExecutorHost, next, {
          markSettling: () => { this.settlingRuns.add(next.id); },
        }).finally(() => {
          this.activeAgents.delete(next.agentId);
          void this.finishExecution(next.id, this.owned).finally(() => void this.pump());
        });
        this.executionDone.set(next.id, task);
        void task;
      }
    } catch (error) {
      if (error instanceof RuntimeError && error.code === "runtime_ownership_lost") {
        for (const execution of this.executions.values()) execution.controller.abort();
        return;
      }
      throw error;
    } finally {
      this.pumping = false;
    }
  }

  private async runConsumer(subscription: ConsumerSubscription): Promise<void> {
    const registration = await this.owned.openConsumer(subscription.consumerId);
    let cursor: EventCursor | undefined = registration.cursor;
    const waterline = cursorSequence(registration.waterline);
    let caughtUp = false;
    let pollMs = DEFAULT_POLL_MS;
    while (!subscription.controller.signal.aborted && !this.closed) {
      const events = await this.owned.listEvents(cursor ? { after: cursor } : {});
      for (const event of events) {
        if (subscription.controller.signal.aborted || this.closed) return;
        let delivered = false;
        while (!delivered && !subscription.controller.signal.aborted && !this.closed) {
          try {
            await subscription.input.onEvent(event, { signal: subscription.controller.signal });
            delivered = true;
          } catch {
            await delay(DEFAULT_POLL_MS);
          }
        }
        if (!delivered) return;
        await this.owned.advanceConsumerCheckpoint({ consumerId: subscription.consumerId, cursor: event.cursor });
        cursor = event.cursor;
        if (!caughtUp && cursorSequence(event.cursor) >= waterline) {
          caughtUp = true;
          subscription.caughtUp.resolve();
        }
      }
      if (!caughtUp && events.length === 0) {
        caughtUp = true;
        subscription.caughtUp.resolve();
      }
      pollMs = events.length === 0
        ? Math.min(MAX_CONSUMER_IDLE_POLL_MS, pollMs * 2)
        : DEFAULT_POLL_MS;
      await delay(pollMs);
    }
    if (!caughtUp) subscription.caughtUp.resolve();
  }

  private async *observe(
    runId: RunId,
    options: { after?: EventCursor; signal?: AbortSignal } = {},
    pinnedMeta?: EphemeralRunMeta,
  ): AsyncIterable<RunEvent> {
    const meta = pinnedMeta ?? this.ephemeralRunMeta.get(runId);
    if (meta && options.after !== undefined) {
      throw new TypeError("Ephemeral runs do not support durable observe cursors (options.after).");
    }
    let cursor = options.after;
    let lastSeq = cursor ? cursorSequence(cursor) : 0;
    const subscription = this.transientEvents.subscribe(runId);
    if (meta?.earlyEvents) {
      const early = meta.earlyEvents;
      meta.earlyEvents = undefined;
      for (const event of early) yield event;
    }
    let nextRunStateCheckAtMs = 0;
    const yieldFrozenAndFinish = async function* (frozen: NonNullable<EphemeralRunMeta["frozen"]>) {
      while (true) {
        const transient = subscription.shift();
        if (!transient) break;
        yield transient;
      }
      for (const event of frozen.events) {
        const seq = cursorSequence(event.cursor);
        if (seq > lastSeq) {
          lastSeq = seq;
          yield structuredClone(event);
        }
      }
    };
    try {
      while (true) {
        const published = subscription.shift();
        if (published) {
          yield published;
          continue;
        }
        if (meta?.frozen) {
          yield* yieldFrozenAndFinish(meta.frozen);
          return;
        }
        const observationVersion = subscription.checkpoint();
        const aborted = options.signal?.aborted === true;
        const store = this.storeForRun(runId);
        if (aborted || Date.now() >= nextRunStateCheckAtMs) {
          nextRunStateCheckAtMs = Date.now() + RUN_STATE_CHECK_INTERVAL_MS;
          let snapshot: RunSnapshot;
          try {
            snapshot = await store.snapshotRun(runId);
          } catch (error) {
            if (meta?.frozen) {
              yield* yieldFrozenAndFinish(meta.frozen);
              return;
            }
            throw error;
          }
          const terminal = ["completed", "failed", "cancelled"].includes(snapshot.state);
          if (aborted && !terminal) throw abortError();
          if (terminal) {
            const pending = await store.listEvents(cursor ? { after: cursor } : {});
            if (!pending.some((event) => event.runId === runId)) return;
          }
        }
        let events: readonly DurableRunEvent[];
        try {
          events = await store.listEvents(cursor ? { after: cursor } : {});
        } catch (error) {
          if (meta?.frozen) {
            yield* yieldFrozenAndFinish(meta.frozen);
            return;
          }
          throw error;
        }
        const transientBeforeDurable = subscription.shift();
        if (transientBeforeDurable) {
          yield transientBeforeDurable;
          continue;
        }
        for (const event of events) {
          const transientBeforeEvent = subscription.shift();
          if (transientBeforeEvent) {
            yield transientBeforeEvent;
            continue;
          }
          cursor = event.cursor;
          lastSeq = Math.max(lastSeq, cursorSequence(event.cursor));
          if (event.runId !== runId) continue;
          if (event.kind === "message_committed") {
            subscription.clearMessage(event.message.id);
          } else if (event.kind === "tool_state_changed" && ["completed", "failed"].includes(event.transition.to)) {
            subscription.clearTool(event.toolCall.toolCallId);
          }
          if (event.kind === "run_state_changed" && ["completed", "failed", "cancelled"].includes(event.to)) {
            while (true) {
              const transient = subscription.shift();
              if (!transient) break;
              yield transient;
            }
            yield event;
            return;
          }
          yield event;
        }
        const transient = subscription.shift();
        if (transient) {
          yield transient;
          continue;
        }
        await Promise.race([subscription.changed(observationVersion), delay(DEFAULT_POLL_MS)]);
      }
    } finally {
      this.transientEvents.unsubscribe(runId, subscription);
    }
  }

  private async boundaryForSnapshot(snapshot: RunSnapshot, preloadedMessages?: readonly Message[]): Promise<RunBoundary> {
    const base = boundaryFromSnapshot(snapshot);
    if (base.type === "input_required") return base;
    const messages = preloadedMessages ?? await this.storeForRun(snapshot.runId).runMessages(snapshot.runId);
    const usage = computeRunUsage(messages);
    return usage ? { ...base, usage } : base;
  }

  private async wait(
    runId: RunId,
    options: { signal?: AbortSignal } = {},
    pinnedMeta?: EphemeralRunMeta,
  ): Promise<RunBoundary> {
    const meta = pinnedMeta ?? this.ephemeralRunMeta.get(runId);
    while (true) {
      if (options.signal?.aborted) throw abortError();
      if (meta?.frozen) return structuredClone(meta.frozen.boundary);
      let snapshot: RunSnapshot;
      try {
        snapshot = await this.snapshot(runId);
      } catch (error) {
        if (meta?.frozen) return structuredClone(meta.frozen.boundary);
        throw error;
      }
      if (["input_required", "completed", "failed", "cancelled"].includes(snapshot.state)) {
        if (meta?.oneShot && snapshot.state !== "input_required") {
          await meta.settled.promise;
          if (meta.frozen) return structuredClone(meta.frozen.boundary);
        }
        return this.boundaryForSnapshot(snapshot);
      }
      await delay(DEFAULT_POLL_MS);
    }
  }

  private assertOpen(): void {
    if (this.closed) throw new RuntimeError("runtime_closed", null);
  }

  private async resolveContextWindow(agent: AgentRecord): Promise<number> {
    const model = agent.currentConfig.model
      ? normalizeModelRef(agent.currentConfig.model, "config.model")
      : this.defaultModel;
    if (!model) return 128_000;
    return resolveContextWindowForModel(model);
  }

  private async requireAgent(agentId: AgentId): Promise<AgentRecord> {
    const agent = (await this.storeForAgent(agentId).listAgents()).find((candidate) => candidate.id === agentId);
    if (!agent) throw new RuntimeError("agent_not_found", { agentId });
    const parentAgentId = agent.parentAgentId ?? this.ephemeralParents.get(agentId);
    return parentAgentId !== undefined && agent.parentAgentId === undefined
      ? { ...agent, parentAgentId }
      : agent;
  }

  private archiveDirFor(agentId: AgentId, runId?: RunId): string | undefined {
    if (this.ephemeralAgents.has(agentId)) {
      return runId ? ephemeralArchiveDir(runId) : ephemeralArchiveDir(agentId as unknown as RunId);
    }
    const store = this.owned as unknown as { contextArchiveDir?: (id: AgentId) => string };
    return store.contextArchiveDir?.(agentId);
  }

  private async failQueued(run: RunRecord, message: string, store: OwnedStore = this.owned): Promise<void> {
    await store.failQueuedRun({ runId: run.id, expectedRevision: run.revision, failure: { code: "configuration_unavailable", message } }).catch((error) => {
      if (!(error instanceof RuntimeError) || !["run_state_conflict", "runtime_ownership_lost", "run_not_found"].includes(error.code)) throw error;
    });
  }

  private startHeartbeat(): void {
    this.heartbeat = setInterval(() => {
      void this.owned.renewOwner(OWNER_LEASE_MS).catch(() => {
        for (const execution of this.executions.values()) execution.controller.abort();
      });
    }, OWNER_RENEWAL_MS);
    this.heartbeat.unref?.();
  }
}

class DurableRun implements AgentRun {
  constructor(private readonly runtime: DurableRunDelegate, readonly id: RunId) {}
  snapshot(): Promise<RunSnapshot> { return this.runtime.snapshot(this.id); }
  messages(): Promise<readonly Message[]> { return this.runtime.messages(this.id); }
  observe(options?: { after?: EventCursor; signal?: AbortSignal }): AsyncIterable<RunEvent> { return this.runtime.observe(this.id, options); }
  wait(options?: { signal?: AbortSignal }): Promise<RunBoundary> { return this.runtime.wait(this.id, options); }
  respond(input: { interactionId: string; input?: JsonValue; cancel?: boolean; metadata?: JsonObject; turnContexts?: readonly ContextCandidate[] }): Promise<void> {
    return this.runtime.respond(this.id, input);
  }
  steer(input: UserInput): Promise<AgentRun> {
    return this.runtime.steer(this.id, input, this);
  }
  cancel(reason?: string): Promise<RunBoundary> { return this.runtime.cancel(this.id, reason); }
}

function boundaryFromSnapshot(snapshot: RunSnapshot): RunBoundary {
  switch (snapshot.state) {
    case "input_required": return {
      type: "input_required",
      interactions: snapshot.interactions,
      answers: snapshot.answers,
    };
    case "completed": return { type: "completed", outcome: snapshot.outcome, ...(snapshot.output ? { output: snapshot.output } : {}) };
    case "failed": return { type: "failed", failure: snapshot.failure };
    case "cancelled": return { type: "cancelled", ...(snapshot.reason ? { reason: snapshot.reason } : {}) };
    default: throw new Error(`Run ${snapshot.runId} is not at a boundary.`);
  }
}

function delay(ms: number): Promise<void> { return new Promise((resolve) => setTimeout(resolve, ms)); }

function cursorSequence(cursor: EventCursor): number { return Number(String(cursor).split(":").at(-1) ?? 0); }

function modelKey(model: ModelRef): string { return `${model.provider}\u0000${model.id}`; }

function sameModel(a: ModelRef, b: ModelRef): boolean { return a.provider === b.provider && a.id === b.id; }
