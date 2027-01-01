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
  DurableConsumer,
  DurableRunEvent,
  DurableRunOptions,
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
import { isControlMetadata, isControlRun } from "./durable-store";
import { RuntimeError } from "./errors";
import { projectSnapshotContext } from "./extensions";
import { RuntimeBootstrapRegistry, RuntimeExtensionLifetime } from "./extension-lifetime";
import { LiveInteractions } from "./live-interactions";
import { resolveCatalogModelStream } from "./model-stream";
import { pageAgents, pageRuns } from "./read-models";
import type { LoadResult, ResourceLoadInput, ResourceUnloadInput, ResourceView } from "./resource-registry";
import {
  abortError,
  computeRunUsage,
  controlRunPhase,
  executeDurableRun,
  isCompactControlRun,
  isYieldingControlPhaseRun,
  normalizePhaseRegistry,
  resolveContextWindowForModel,
  startEphemeralRun,
  type ActiveExecution,
  type DurableRunExecutorHost,
  type EphemeralRunHost,
  type ResolvedModelStream,
  type TurnPreparationResult,
} from "./run-executor";
import { startSessionFilesConsumer } from "./session-files";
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
  respondInteraction(runId: RunId, input: {
    interactionId: string;
    input?: JsonValue;
    cancel?: boolean;
    metadata?: JsonObject;
    turnContexts?: readonly ContextCandidate[];
  }): Promise<void>;
  cancel(runId: RunId, reason?: string): Promise<RunBoundary>;
}>;

export class AgentRuntime implements AgentRuntimeContract {
  private readonly concurrency: number;
  private readonly owned: OwnedStore;
  private readonly storeIncarnation: string;
  private readonly defaultModel?: ModelRef;
  private readonly resolveModelStream?: AgentRuntimeOptions["resolveModelStream"];
  private readonly resourcePolicy?: AgentRuntimeOptions["resources"];
  private readonly activeAgents = new Set<AgentId>();
  private readonly executions = new Map<RunId, ActiveExecution>();
  private readonly executionDone = new Map<RunId, Promise<void>>();
  private readonly cancellationRequested = new Set<RunId>();
  private readonly cancellationReasons = new Map<RunId, string>();
  private readonly autoCompactionRuns = new Set<RunId>();
  private readonly consumers = new Map<string, ConsumerSubscription>();
  private readonly transientEvents = new TransientRunEventHub();
  readonly host: ExtensionHost;
  private readonly resources: RuntimeBootstrapRegistry;
  private readonly startedRuns = new Set<string>();
  private readonly liveInteractions: LiveInteractions;
  private readonly delegation: DelegationCoordinator;
  private readonly tools: DurableToolExecutor;
  private readonly ephemeralControllers = new Set<AbortController>();
  private readonly ephemeralTasks = new Set<Promise<void>>();
  private readonly preparationControllers = new Map<RunId, AbortController>();
  private readonly ephemeralHost: EphemeralRunHost;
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
      owned,
      activeExecutionId: (runId) => this.executions.get(runId)?.executionId,
    });
    this.delegation = new DelegationCoordinator({
      owned,
      assertOpen: () => this.assertOpen(),
      requireAgent: (agentId) => this.requireAgent(agentId),
      createAgent: (config, createOptions) => this.createAgentInternal(config, createOptions),
      start: (agentId, input, startOptions) => this.startDurableRun(agentId, input, startOptions),
      hasConsumer: (consumerId) => this.consumers.has(consumerId),
      consume: (input) => this.consume(input),
    });
    this.tools = new DurableToolExecutor({
      owned,
      executions: this.executions,
      transientEvents: this.transientEvents,
      isClosed: () => this.closed,
      archiveDirFor: (agentId) => this.archiveDirFor(agentId),
    });
    this.ephemeralHost = {
      resources: this.resources,
      ...(this.defaultModel === undefined ? {} : { defaultModel: this.defaultModel }),
      ...(this.resolveModelStream === undefined ? {} : { resolveModelStream: this.resolveModelStream }),
      grantsFor: (input) => this.grantsFor(input),
      resolveStreamsForSnapshot: (input) => this.resolveStreamsForSnapshot(input),
      assertOpen: () => this.assertOpen(),
      isClosed: () => this.closed,
      registerController: (controller) => {
        this.ephemeralControllers.add(controller);
        return () => { this.ephemeralControllers.delete(controller); };
      },
      registerTask: (task) => {
        this.ephemeralTasks.add(task);
        return () => { this.ephemeralTasks.delete(task); };
      },
    };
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
      archiveDirFor: (agentId) => this.archiveDirFor(agentId),
      cancelLiveInteractions: (runId, reason) => this.cancelLiveInteractions(runId, reason),
      handleRunEnd: (runId, agentId, outcome) => this.handleRunEnd(runId, agentId, outcome),
      liveInteract: (runId, request, signal, execution, expectedRevision, onRevision) =>
        this.liveInteract(runId, request, signal, execution, expectedRevision, onRevision),
      delegate: (parentAgentId, delegateOptions) => this.delegation.delegate(parentAgentId, delegateOptions),
      start: (agentId, input, startOptions) => this.startDurableRun(agentId, input, startOptions),
      pump: () => this.pump(),
      failQueued: (run, message) => this.failQueued(run, message),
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
      if ((await owned.listAgents()).some((agent) => agent.parentAgentId !== undefined)) runtime.delegation.reportChildRuns();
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
    signal: AbortSignal;
  }>): Promise<TurnPreparationResult> {
    const { agent, runId, scope } = input;
    const history = await this.owned.history(agent.id);
    const lastMessage = history.at(-1);
    const expectedHistoryHead = lastMessage
      ? { id: lastMessage.id, revision: lastMessage.messageRevision ?? 0 }
      : null;
    const messages = input.needsContextConfig ? await this.owned.contextMessages(agent.id) : [];
    const expectedConfigDigest = canonicalAgentConfigDigest(agent.currentConfig);

    let snapshot: ConfigurationSnapshot;
    let sourceRevisions: PreparedTurn["expectedSourceRevisions"] = { agent: [], tool: [], skill: [], phase: [] };
    if (input.pinnedConfigToken !== undefined) {
      const stored = await this.owned.getSnapshot(agent.id, input.pinnedConfigToken);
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
        ephemeral: false,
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
          const prev = await this.owned.getSnapshot(agent.id, token);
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

  private async createAgentInternal(
    config: AgentConfig,
    options: { idempotencyKey?: string; metadata?: JsonObject; parentAgentId?: AgentId; historySeed?: HistorySeed } = {},
  ): Promise<AgentId> {
    this.assertOpen();
    const parsed = parseAgentConfig(config);
    const created = await this.owned.createAgentWithConfiguration({
      configuration: parsed,
      ...(options.metadata === undefined ? {} : { metadata: options.metadata }),
      ...(options.parentAgentId === undefined ? {} : { parentAgentId: options.parentAgentId }),
      ...(options.historySeed === undefined ? {} : { historySeed: options.historySeed }),
      idempotencyKey: options.idempotencyKey ?? crypto.randomUUID(),
    });
    return created.id;
  }

  async createAgent(
    config: AgentConfig,
    options: { idempotencyKey?: string; metadata?: JsonObject; historySeed?: HistorySeed } = {},
  ): Promise<AgentId> {
    return this.createAgentInternal(config, options);
  }

  async updateAgentConfig(agentId: AgentId, config: AgentConfig, options: { idempotencyKey: string }): Promise<void> {
    this.assertOpen();
    const parsed = parseAgentConfig(config);
    await this.owned.updateAgentConfig({
      agentId,
      configuration: parsed,
      idempotencyKey: options.idempotencyKey,
    });
  }

  async deleteAgent(input: AgentDeletionRequest): Promise<void> {
    this.assertOpen();
    const runs = await this.owned.listRuns({ agentId: input.agentId });
    for (const run of runs) {
      if (["queued", "running", "input_required"].includes(run.state)) {
        await this.cancel(run.id, "Agent deleted.");
      }
    }
    await this.owned.deleteAgent(input);
  }

  async revise(agentId: AgentId, input: {
    messageId: MessageId;
    expectedMessageRevision: number;
    content: UserContent;
    operationId: string;
    effectDigestConfirmation?: string;
  }): Promise<MessageRevisionResult> {
    this.assertOpen();
    const result = await this.owned.reviseMessage({ agentId, ...input });
    for (const runId of result.invalidatedRunIds) {
      const execution = this.executions.get(runId);
      if (execution) {
        execution.controller.abort();
        this.transientEvents.clear(runId, execution.executionId);
      }
    }
    void this.pump();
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
    return this.owned.contextStatus(agentId, contextWindow);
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
    const agent = await this.requireAgent(agentId);
    if (!agent.activatedAt) throw new RuntimeError("agent_not_found", { agentId });
    const active = (await this.owned.listRuns({ agentId }))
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
    const run = await this.owned.createRun({
      agentId,
      input: options.input ?? "",
      metadata,
      ...(options.scope === undefined ? {} : { scope: options.scope }),
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(options.turnContexts === undefined ? {} : { turnContexts: options.turnContexts }),
      idempotencyKey: options.idempotencyKey ?? createId(`phase-${options.phase}`),
    });
    void this.pump();
    return this.createRunHandle(run.id);
  }

  private async startDurableRun(
    agentId: AgentId,
    input: UserInput,
    options: DurableRunOptions,
  ): Promise<AgentRun> {
    this.assertOpen();
    assertStartOptions(options);
    const normalizedTurnContexts = normalizeContextCandidates(options.turnContexts, "options.turnContexts");
    const agent0 = await this.requireAgent(agentId);
    if (!agent0.activatedAt) throw new RuntimeError("agent_not_found", { agentId });

    if (!isControlMetadata(options.metadata)) {
      const activeRuns = (await this.owned.listRuns({ agentId }))
        .filter((r) => !["completed", "failed", "cancelled"].includes(r.state));
      for (const run of activeRuns) {
        if (isYieldingControlPhaseRun(run)) {
          await this.cancel(run.id, "Yielded to input.");
        }
      }
    }

    for (let attempt = 0; attempt < MAX_PREPARE_RETRIES; attempt += 1) {
      const agent = await this.requireAgent(agentId);
      const effectiveScope = options.scope !== undefined
        ? normalizeScopeRef(options.scope, "options.scope")
        : (agent.scope ?? []);
      const waitingBoundary = !isControlMetadata(options.metadata)
        ? (await this.owned.listRuns({ agentId })).find((candidate) =>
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
          signal: new AbortController().signal,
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
        const run = await this.owned.createRun({
          agentId,
          input,
          ...(options.metadata === undefined ? {} : { metadata: options.metadata }),
          ...(options.scope === undefined ? {} : { scope: effectiveScope }),
          ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
          ...(normalizedTurnContexts === undefined ? {} : { turnContexts: normalizedTurnContexts }),
          ...(phasePayload === undefined ? {} : { phasePayload }),
          ...(options.entryPhases === undefined ? {} : { entryPhases: options.entryPhases }),
          ...(preparedTurn === undefined ? {} : { turn: preparedTurn }),
          idempotencyKey: options.idempotencyKey,
        });
        this.executions.get(run.id)?.onRevision(run.revision);
        this.liveInteractions.resolveReplied(run);
        void this.pump();
        return this.createRunHandle(run.id);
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

  run(agentId: AgentId, input: UserInput, options: DurableRunOptions): Promise<AgentRun>;
  run(agentId: AgentId, options: ControlPhaseRunOptions): Promise<AgentRun>;
  run(config: AgentConfig, input: UserInput, options?: EphemeralRunOptions): Promise<AgentRun>;
  run(
    first: AgentId | AgentConfig,
    second: UserInput | ControlPhaseRunOptions,
    third?: DurableRunOptions | EphemeralRunOptions,
  ): Promise<AgentRun> {
    if (typeof first === "string") {
      if (third !== undefined) {
        return this.startDurableRun(first, second as UserInput, third as DurableRunOptions);
      }
      if (
        second === null
        || typeof second !== "object"
        || Array.isArray(second)
        || typeof (second as { phase?: unknown }).phase !== "string"
        || (second as { phase: string }).phase.trim().length === 0
      ) {
        throw new TypeError("Control phase run requires an options object with a non-empty string phase");
      }
      return this.startControlPhaseRun(first, second as ControlPhaseRunOptions);
    }
    return startEphemeralRun(this.ephemeralHost, first, second as UserInput, third as EphemeralRunOptions | undefined);
  }

  getRun(runId: RunId): AgentRun {
    return this.createRunHandle(runId);
  }

  private createRunHandle(runId: RunId): AgentRun {
    const delegate: DurableRunDelegate = {
      snapshot: (id) => this.snapshot(id),
      messages: (id) => this.messages(id),
      observe: (id, options) => this.observe(id, options),
      wait: (id, options) => this.wait(id, options),
      respondInteraction: (id, input) => this.respondInteraction(id, input),
      cancel: (id, reason) => this.cancel(id, reason),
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
    for (const controller of this.ephemeralControllers) {
      controller.abort(new RuntimeError("runtime_closed", null));
    }
    this.ephemeralControllers.clear();
    if (this.ephemeralTasks.size > 0) {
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
    await this.owned.sealAndReleaseOwner();
  }

  private async snapshot(runId: RunId): Promise<RunSnapshot> {
    this.assertOpen();
    return this.owned.snapshotRun(runId);
  }

  private async messages(runId: RunId): Promise<readonly Message[]> {
    this.assertOpen();
    return this.owned.runMessages(runId);
  }

  async history(agentId: AgentId): Promise<readonly Message[]> {
    this.assertOpen();
    return this.owned.history(agentId);
  }

  private async respondInteraction(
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
    const live = this.liveInteractions.get(runId, input.interactionId);
    if (live) await live.ready;
    if (!input.cancel && input.input === undefined) {
      const error = new TypeError("respondInteraction requires input or cancel: true");
      live?.reject(error);
      throw error;
    }

    for (let attempt = 0; attempt < MAX_PREPARE_RETRIES; attempt += 1) {
      const snapshot = await this.owned.snapshotRun(runId);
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
        const run = (await this.owned.listRuns({ agentId: snapshot.agentId })).find(({ id }) => id === runId);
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
        const answered = await this.owned.answerInteraction({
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
        if (answered.state === "queued") void this.pump();
        return;
      } catch (error) {
        if (error instanceof RuntimeError && error.code === "run_state_conflict" && preparedTurn !== undefined && attempt + 1 < MAX_PREPARE_RETRIES) {
          continue;
        }
        throw error;
      }
    }
    throw new RuntimeError("configuration_unavailable", {
      agentId: (await this.owned.snapshotRun(runId)).agentId,
      runId,
      retryable: true,
      reason: "Boundary interaction preparation repeatedly raced with concurrent state changes.",
    });
  }

  private async cancel(runId: RunId, reason?: string): Promise<RunBoundary> {
    this.assertOpen();
    this.cancelLiveInteractions(runId, reason ?? "Agent run stopped.");
    const done = this.executionDone.get(runId);
    if (done) {
      this.cancellationRequested.add(runId);
      this.cancellationReasons.set(runId, reason ?? "Agent run stopped.");
      this.executions.get(runId)?.controller.abort();
      this.preparationControllers.get(runId)?.abort();
      await done;
      return boundaryFromSnapshot(await this.owned.snapshotRun(runId));
    }
    const snapshot = await this.owned.snapshotRun(runId);
    await this.owned.cancelRun({ runId, expectedRevision: snapshot.revision, ...(reason === undefined ? {} : { reason }) });
    const active = this.executions.get(runId);
    if (active) this.transientEvents.clear(runId, active.executionId);
    active?.controller.abort();
    if (this.startedRuns.has(runId)) {
      await this.handleRunEnd(runId, snapshot.agentId, { id: createId("out"), status: "cancelled", message: reason ?? "Agent run stopped." });
    } else {
      this.resources.extensionRunner.dropRunState(runId);
    }
    return boundaryFromSnapshot(await this.owned.snapshotRun(runId));
  }

  private async pump(): Promise<void> {
    if (this.pumping || this.closed) return;
    this.pumping = true;
    try {
      while (!this.closed && this.executions.size < this.concurrency) {
        const queued = await this.owned.listRuns({ states: ["queued"] });
        const next = queued
          .filter((run) => !this.activeAgents.has(run.agentId))
          .sort((left, right) => Number(isCompactControlRun(right)) - Number(isCompactControlRun(left)))[0];
        if (!next) return;
        this.activeAgents.add(next.agentId);
        const task = executeDurableRun(this.durableExecutorHost, next).finally(() => {
          const execution = this.executions.get(next.id);
          if (execution) this.transientEvents.clear(next.id, execution.executionId, true);
          this.activeAgents.delete(next.agentId);
          this.executions.delete(next.id);
          this.cancellationRequested.delete(next.id);
          this.cancellationReasons.delete(next.id);
          void this.owned.snapshotRun(next.id).then((snapshot) => {
            if (snapshot.state !== "queued") this.autoCompactionRuns.delete(next.id);
          }).catch(() => undefined);
          this.executionDone.delete(next.id);
          void this.pump();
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

  private async *observe(runId: RunId, options: { after?: EventCursor; signal?: AbortSignal } = {}): AsyncIterable<RunEvent> {
    let cursor = options.after;
    const subscription = this.transientEvents.subscribe(runId);
    let nextRunStateCheckAtMs = 0;
    try {
      while (true) {
        const published = subscription.shift();
        if (published) {
          yield published;
          continue;
        }
        const observationVersion = subscription.checkpoint();
        const aborted = options.signal?.aborted === true;
        if (aborted || Date.now() >= nextRunStateCheckAtMs) {
          nextRunStateCheckAtMs = Date.now() + RUN_STATE_CHECK_INTERVAL_MS;
          const snapshot = await this.owned.snapshotRun(runId);
          const terminal = ["completed", "failed", "cancelled"].includes(snapshot.state);
          if (aborted && !terminal) throw abortError();
          if (terminal) {
            const pending = await this.owned.listEvents(cursor ? { after: cursor } : {});
            if (!pending.some((event) => event.runId === runId)) return;
          }
        }
        const events = await this.owned.listEvents(cursor ? { after: cursor } : {});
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

  private async boundaryForSnapshot(snapshot: RunSnapshot): Promise<RunBoundary> {
    if (snapshot.state === "completed") {
      const usage = computeRunUsage(await this.owned.runMessages(snapshot.runId));
      return {
        type: "completed",
        outcome: snapshot.outcome,
        ...(snapshot.output ? { output: snapshot.output } : {}),
        ...(usage ? { usage } : {}),
      };
    }
    return boundaryFromSnapshot(snapshot);
  }

  private async wait(runId: RunId, options: { signal?: AbortSignal } = {}): Promise<RunBoundary> {
    while (true) {
      if (options.signal?.aborted) throw abortError();
      const snapshot = await this.snapshot(runId);
      if (["input_required", "completed", "failed", "cancelled"].includes(snapshot.state)) {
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
    const agent = (await this.owned.listAgents()).find((candidate) => candidate.id === agentId);
    if (!agent) throw new RuntimeError("agent_not_found", { agentId });
    return agent;
  }

  private archiveDirFor(agentId: AgentId): string | undefined {
    const store = this.owned as unknown as { contextArchiveDir?: (id: AgentId) => string };
    return store.contextArchiveDir?.(agentId);
  }

  private async failQueued(run: RunRecord, message: string): Promise<void> {
    await this.owned.failQueuedRun({ runId: run.id, expectedRevision: run.revision, failure: { code: "configuration_unavailable", message } }).catch((error) => {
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
  respondInteraction(input: { interactionId: string; input?: JsonValue; cancel?: boolean; metadata?: JsonObject; turnContexts?: readonly ContextCandidate[] }): Promise<void> {
    return this.runtime.respondInteraction(this.id, input);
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
