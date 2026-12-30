import type { ScopeRef } from "@rowan-agent/models";
import type { AgentId, ConfigToken, ContextConfiguration, JsonObject, JsonValue, Message, MessageId, RunId, UserContent } from "../runtime-events";
import { createId, deferred, type Deferred } from "../utils";
import { preparePhasePayload } from "../harness/phases/input";
import { RunInteractionCancelledError, type RunInteractionRequest } from "../harness/phases/interactions";
import { InMemoryExtensionHost } from "../extensions/host";
import type { ExtensionAgentsRuntimeDelegate } from "../extensions/api";
import type { ExtensionHost } from "../extensions/types";
import { ConfigCommandService } from "./config-commands";
import type {
  AgentDeletionRequest,
  AgentRecord,
  AgentRun,
  AgentRuntime as AgentRuntimeContract,
  AgentRuntimeOptions,
  AgentSummary,
  ConfigProvider,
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
  RunBoundary,
  RunEvent,
  RunRecord,
  RunSnapshot,
  RunState,
  RunSummary,
  UserInput,
  WorkingSetAnchor,
} from "./contracts";
import { assertMetadata, assertStartOptions, validateAgentConfiguration } from "./contracts";
import { InMemoryConfigProvider } from "./config-provider";
import {
  configurationSnapshotDigest,
  portableAgentConfiguration,
  resolveConfigurationSnapshot,
  sha256Hex,
  type AgentConfiguration,
  type ConfigurationSnapshot,
} from "./configuration-snapshot";
import { canonicalJson } from "./json";
import { DelegationCoordinator } from "./delegation";
import { DurableToolExecutor } from "./durable-tool-executor";
import { isControlMetadata, isControlRun } from "./durable-store";
import { RuntimeError } from "./errors";
import { assembleRegisteredExtensions } from "./extensions";
import { RuntimeBootstrapRegistry, RuntimeExtensionLifetime } from "./extension-lifetime";
import { LiveInteractions } from "./live-interactions";
import { pageAgents, pageRuns } from "./read-models";
import type { LoadResult, ResourceLoadInput, ResourceUnloadInput } from "./resource-registry";
import {
  abortError,
  computeRunUsage,
  controlRunPhase,
  executeDurableRun,
  isCompactControlRun,
  isYieldingControlPhaseRun,
  normalizePhaseRegistry,
  resolveContextWindowForConfig,
  startEphemeralRun,
  type ActiveExecution,
  type DurableRunExecutorHost,
  type EphemeralRunHost,
} from "./run-executor";
import { startSessionFilesConsumer } from "./session-files";
import { TransientRunEventHub } from "./transient-run-events";
import {
  configurationView,
  decideContextConfiguration,
  type ConfigurationView,
} from "./turn-configuration";

const DEFAULT_CONCURRENCY = 10;
const DEFAULT_POLL_MS = 25;
const MAX_CONSUMER_IDLE_POLL_MS = 250;
const RUN_STATE_CHECK_INTERVAL_MS = 1_000;
const OWNER_LEASE_MS = 30_000;
const OWNER_RENEWAL_MS = 10_000;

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
  }): Promise<void>;
  cancel(runId: RunId, reason?: string): Promise<RunBoundary>;
}>;

export class AgentRuntime implements AgentRuntimeContract {
  private readonly concurrency: number;
  private readonly owned: OwnedStore;
  private readonly commands: ConfigCommandService;
  private readonly storeIncarnation: string;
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
    options: AgentRuntimeOptions & { configs: ConfigProvider; host: ExtensionHost; storeOwnsConfigRepository: boolean },
    owned: OwnedStore,
    resources: RuntimeBootstrapRegistry,
  ) {
    this.host = options.host;
    this.owned = owned;
    this.commands = new ConfigCommandService(
      owned,
      options.configs,
      String(owned.lease.token).split(":")[0]!,
      options.storeOwnsConfigRepository,
    );
    this.storeIncarnation = String(owned.lease.token).split(":")[0]!;
    this.concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
    this.resources = resources;
    this.retryDelayMs = options.retryDelayMs;
    this.liveInteractions = new LiveInteractions({
      owned,
      activeExecutionId: (runId) => this.executions.get(runId)?.executionId,
    });
    this.delegation = new DelegationCoordinator({
      owned,
      commands: this.commands,
      assertOpen: () => this.assertOpen(),
      requireAgent: (agentId) => this.requireAgent(agentId),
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
      ...(options.resolveModelStream === undefined ? {} : { resolveModelStream: options.resolveModelStream }),
      assertOpen: () => this.assertOpen(),
      isClosed: () => this.closed,
      registerController: (controller) => {
        this.ephemeralControllers.add(controller);
        return () => {
          this.ephemeralControllers.delete(controller);
        };
      },
      registerTask: (task) => {
        this.ephemeralTasks.add(task);
        return () => {
          this.ephemeralTasks.delete(task);
        };
      },
    };
    this.durableExecutorHost = {
      owned,
      resources: this.resources,
      commands: this.commands,
      executions: this.executions,
      cancellationRequested: this.cancellationRequested,
      cancellationReasons: this.cancellationReasons,
      startedRuns: this.startedRuns,
      transientEvents: this.transientEvents,
      autoCompactionRuns: this.autoCompactionRuns,
      ...(this.retryDelayMs === undefined ? {} : { retryDelayMs: this.retryDelayMs }),
      isClosed: () => this.closed,
      requireAgent: (agentId) => this.requireAgent(agentId),
      resolveConfig: (config) => this.resolveConfiguration(config),
      ...(options.resolveModelStream === undefined ? {} : { resolveModelStream: options.resolveModelStream }),
      registerPreparationController: (runId, controller) => {
        this.preparationControllers.set(runId, controller);
        return () => {
          if (this.preparationControllers.get(runId) === controller) {
            this.preparationControllers.delete(runId);
          }
        };
      },
      configurationAssemblyFor: (agent, token, scope) => this.configurationAssemblyFor(agent, token, scope),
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
    const defaultConfigs = options.store.defaultConfigProvider?.();
    const configs = options.configs ?? defaultConfigs ?? new InMemoryConfigProvider();
    const storeOwnsConfigRepository = options.configs === undefined && defaultConfigs !== undefined;
    const host = options.host ?? new InMemoryExtensionHost();
    const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
    if (!Number.isInteger(concurrency) || concurrency <= 0) throw new TypeError("concurrency must be a positive integer");
    const owned = await options.store.openOwner({ ownerId: createId("owner"), leaseMs: OWNER_LEASE_MS });
    const extensions = new RuntimeExtensionLifetime({ host });
    const runtime = new AgentRuntime(
      { ...options, configs, concurrency, host, storeOwnsConfigRepository },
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
      // Children created before a restart still report to their parents.
      if ((await owned.listAgents()).some((agent) => agent.parentAgentId !== undefined)) runtime.delegation.reportChildRuns();
      return runtime;
    } catch (error) {
      await runtime.resources.closeExtensions().catch(() => undefined);
      await owned.sealAndReleaseOwner().catch(() => undefined);
      throw error;
    }
  }

  private cancelLiveInteractions(runId: RunId, reason: string): void {
    this.liveInteractions.cancel(runId, reason);
  }

  private async handleRunEnd(runId: RunId, agentId: AgentId, outcome: unknown): Promise<void> {
    this.cancelLiveInteractions(runId, "Run ended.");
    if (this.startedRuns.has(runId)) {
      this.startedRuns.delete(runId);
      await this.resources.extensionRunner.emitRunEnd({
        runId,
        agentId,
        outcome,
      });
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

  async createAgent(config: AgentConfiguration | ConfigurationSnapshot, options: { idempotencyKey?: string; metadata?: JsonObject; historySeed?: HistorySeed } = {}): Promise<AgentId> {
    this.assertOpen();
    return this.commands.createAgent({
      config,
      ...(options.metadata === undefined ? {} : { metadata: options.metadata }),
      ...(options.historySeed === undefined ? {} : { historySeed: options.historySeed }),
      idempotencyKey: options.idempotencyKey ?? crypto.randomUUID(),
    });
  }

  async updateAgentConfig(agentId: AgentId, config: AgentConfiguration | ConfigurationSnapshot, options: { idempotencyKey: string }): Promise<void> {
    this.assertOpen();
    await this.commands.updateAgentConfig({ agentId, config, idempotencyKey: options.idempotencyKey });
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
    await this.commands.deleteAgentConfig({ agentId: input.agentId });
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
    if (!agent.currentConfigToken) {
      throw new RuntimeError("configuration_unavailable", { agentId, retryable: false, reason: "Agent has no active configuration token." });
    }
    const resolution = await this.commands.resolve({ agent, token: agent.currentConfigToken });
    if (resolution.kind !== "available") {
      throw new RuntimeError("configuration_unavailable", {
        agentId,
        retryable: resolution.kind === "deferred",
        reason: resolution.kind === "unavailable" ? resolution.reason : "Configuration resolution deferred.",
      });
    }
    const configuration = portableAgentConfiguration(resolution.config);
    const configDigest = configurationSnapshotDigest(configuration);
    const window = this.owned.activeMessagesAfterCompaction
      ? await this.owned.activeMessagesAfterCompaction(agentId)
      : {
          compaction: await this.owned.getContextCompaction?.(agentId),
          messages: await this.owned.history(agentId),
        };
    const compaction = window.compaction;
    const activeMessages = window.messages;
    const anchor = options.anchor;
    const workingSetDigest = computeWorkingSetDigest({
      version: 1,
      agentId,
      configDigest,
      configuration,
      ...(compaction === undefined ? {} : { compaction }),
      activeMessages,
      ...(anchor === undefined ? {} : { anchor }),
    });
    return {
      version: 1,
      agentId,
      configDigest,
      configuration,
      ...(compaction === undefined ? {} : { compaction }),
      activeMessages,
      ...(anchor === undefined ? {} : { anchor }),
      workingSetDigest,
      exportedAt: new Date().toISOString(),
    };
  }

  async hydrateWorkingSet(
    workingSet: PortableWorkingSet,
    options: {
      idempotencyKey?: string;
      metadata?: JsonObject;
      cwd?: string;
      expectedAnchor?: WorkingSetAnchor;
      expectedConfigDigest?: string;
    } = {},
  ): Promise<AgentId> {
    this.assertOpen();
    if (!workingSet || workingSet.version !== 1) {
      throw new RuntimeError("invalid_argument", { argument: "workingSet.version", reason: "Unsupported working set version; expected 1." });
    }
    if ("stream" in workingSet.configuration && workingSet.configuration.stream !== undefined) {
      throw new RuntimeError("invalid_argument", { argument: "workingSet.configuration.stream", reason: "Portable working set configuration must not contain a stream callback." });
    }
    if ("cwd" in workingSet.configuration && workingSet.configuration.cwd !== undefined) {
      throw new RuntimeError("invalid_argument", { argument: "workingSet.configuration.cwd", reason: "Portable working set configuration must not contain a machine-local cwd." });
    }
    const validatedConfig = validateAgentConfiguration(workingSet.configuration);
    const computedConfigDigest = configurationSnapshotDigest(validatedConfig);
    if (computedConfigDigest !== workingSet.configDigest) {
      throw new RuntimeError("invalid_argument", {
        argument: "workingSet.configDigest",
        reason: `Config digest mismatch: expected ${workingSet.configDigest}, got ${computedConfigDigest}.`,
      });
    }
    const computedWorkingSetDigest = computeWorkingSetDigest({
      version: workingSet.version,
      agentId: workingSet.agentId,
      configDigest: workingSet.configDigest,
      configuration: workingSet.configuration,
      ...(workingSet.compaction === undefined ? {} : { compaction: workingSet.compaction }),
      activeMessages: workingSet.activeMessages,
      ...(workingSet.anchor === undefined ? {} : { anchor: workingSet.anchor }),
    });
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
    const runtimeConfig: AgentConfiguration = options.cwd === undefined
      ? workingSet.configuration
      : { ...workingSet.configuration, cwd: options.cwd };
    const hydratedCompaction = workingSet.compaction === undefined
      ? undefined
      : (() => {
          const { coveredThrough: _omitCoveredThrough, ...rest } = workingSet.compaction;
          return rest;
        })();
    return this.commands.createAgent({
      config: runtimeConfig,
      ...(options.metadata === undefined ? {} : { metadata: options.metadata }),
      ...(workingSet.activeMessages.length === 0 ? {} : { historySeed: workingSet.activeMessages }),
      ...(hydratedCompaction === undefined ? {} : { compaction: hydratedCompaction }),
      idempotencyKey: options.idempotencyKey ?? crypto.randomUUID(),
    });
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
    if (!agent.activatedAt || !agent.currentConfigToken) throw new RuntimeError("agent_not_found", { agentId });
    const active = (await this.owned.listRuns({ agentId }))
      .filter((run) => ["queued", "running", "input_required"].includes(run.state));
    const existing = active.find((run) => controlRunPhase(run) === options.phase);
    // Reuse preserves the original Run's metadata; a later request does not
    // rewrite the identity or host correlation data of the active Control Run.
    if (existing) return this.createRunHandle(existing.id);
    // A suspended input-required Run does not occupy the execution slot. A
    // held input-required Run still does, because its execution is alive.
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
      // An empty input is a system-triggered Control Run. A non-empty input
      // represents a user invocation and is committed by the Durable Store.
      input: options.input ?? "",
      metadata,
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
    const agent = await this.requireAgent(agentId);
    if (!agent.activatedAt || !agent.currentConfigToken) throw new RuntimeError("agent_not_found", { agentId });

    if (!isControlMetadata(options.metadata)) {
      const activeRuns = (await this.owned.listRuns({ agentId }))
        .filter((r) => !["completed", "failed", "cancelled"].includes(r.state));
      for (const run of activeRuns) {
        if (isYieldingControlPhaseRun(run)) {
          await this.cancel(run.id, "Yielded to input.");
        }
      }
    }

    let phasePayload: JsonValue | undefined;
    let pinnedConfigToken = agent.currentConfigToken;
    let latestSnapshot: ConfigurationSnapshot | undefined;
    let configuration: ContextConfiguration | undefined;
    if (options.phasePayload !== undefined) {
      const resolution = await this.commands.resolve({ agent, token: agent.currentConfigToken });
      if (resolution.kind !== "available") {
        throw new RuntimeError("configuration_unavailable", {
          agentId,
          retryable: resolution.kind === "deferred",
          reason: resolution.kind === "deferred" ? "Configuration is deferred." : resolution.reason,
        });
      }
      const config = this.resolveConfiguration(resolution.config);
      latestSnapshot = config;
      const assembly = assembleRegisteredExtensions(config, this.resources.extensionRunner, {
        toolArchiveDir: this.archiveDirFor(agentId),
        scope: options.scope,
      });
      const entryPhaseId = normalizePhaseRegistry(assembly.context.phases).entryPhaseId;
      const phase = entryPhaseId ? assembly.context.phases?.phases.get(entryPhaseId) : undefined;
      phasePayload = preparePhasePayload(phase?.input, options.phasePayload);
      pinnedConfigToken = await this.commands.ensureSnapshotForDigest({
        agent,
        config,
        operationId: `start-run-snapshot:${agentId}:${options.idempotencyKey}`,
      });
    }
    if (!isControlMetadata(options.metadata)) {
      const boundaryRun = (await this.owned.listRuns({ agentId })).find((candidate) =>
        candidate.state === "input_required"
        && candidate.execution === undefined
        && (candidate.openInteractions ?? []).some((interaction) =>
          interaction.kind === "user_input" && interaction.turnBoundary === true));
      if (boundaryRun) {
        if (latestSnapshot === undefined) {
          try {
            const resolution = await this.commands.resolve({ agent, token: agent.currentConfigToken });
            if (resolution.kind === "available") latestSnapshot = this.resolveConfiguration(resolution.config);
          } catch {
            latestSnapshot = undefined;
          }
        }
        if (latestSnapshot !== undefined) {
          pinnedConfigToken = await this.commands.ensureSnapshotForDigest({
            agent,
            config: latestSnapshot,
            operationId: `start-run-snapshot:${agentId}:${options.idempotencyKey}`,
          });
          const assembly = assembleRegisteredExtensions(latestSnapshot, this.resources.extensionRunner, {
            toolArchiveDir: this.archiveDirFor(agentId),
            scope: options.scope,
          });
          configuration = await decideContextConfiguration({
            messages: await this.owned.contextMessages(agentId),
            token: pinnedConfigToken,
            view: configurationView(assembly.context),
            resolveView: async (configToken) =>
              (await this.configurationAssemblyFor(agent, configToken, options.scope))?.view,
          });
        }
      }
    }
    const run = await this.owned.createRun({
      agentId,
      input,
      ...(options.metadata === undefined ? {} : { metadata: options.metadata }),
      ...(options.scope === undefined ? {} : { scope: options.scope }),
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(phasePayload === undefined ? {} : { phasePayload }),
      ...(options.entryPhases === undefined ? {} : { entryPhases: options.entryPhases }),
      ...(pinnedConfigToken === agent.currentConfigToken ? {} : { pinnedConfigToken }),
      ...(configuration === undefined ? {} : { configuration }),
      idempotencyKey: options.idempotencyKey,
    });
    this.executions.get(run.id)?.onRevision(run.revision);
    this.liveInteractions.resolveReplied(run);
    void this.pump();
    return this.createRunHandle(run.id);
  }

  run(agentId: AgentId, input: UserInput, options: DurableRunOptions): Promise<AgentRun>;
  run(agentId: AgentId, options: ControlPhaseRunOptions): Promise<AgentRun>;
  run(config: AgentConfiguration | ConfigurationSnapshot, input: UserInput, options?: EphemeralRunOptions): Promise<AgentRun>;
  run(
    first: AgentId | AgentConfiguration | ConfigurationSnapshot,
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

  private async respondInteraction(runId: RunId, input: { interactionId: string; input?: JsonValue; cancel?: boolean; metadata?: JsonObject }): Promise<void> {
    this.assertOpen();
    if (input.metadata !== undefined) assertMetadata(input.metadata, "input.metadata");
    const live = this.liveInteractions.get(runId, input.interactionId);
    if (live) await live.ready;
    if (!input.cancel && input.input === undefined) {
      const error = new TypeError("respondInteraction requires input or cancel: true");
      live?.reject(error);
      throw error;
    }
    const snapshot = await this.owned.snapshotRun(runId);
    if (snapshot.state !== "input_required" || !snapshot.interactions.some((interaction) => interaction.id === input.interactionId)) {
      throw new RuntimeError("input_request_conflict", { runId, interactionId: input.interactionId, reason: "not_found" });
    }
    const target = snapshot.interactions.find((interaction) => interaction.id === input.interactionId);
    let pinnedConfigToken: ConfigToken | undefined;
    let configuration: ContextConfiguration | undefined;
    if (!input.cancel && target?.kind === "user_input" && target.turnBoundary === true) {
      const run = (await this.owned.listRuns({ agentId: snapshot.agentId })).find(({ id }) => id === runId);
      if (run !== undefined && run.execution === undefined) {
        const agent = await this.requireAgent(snapshot.agentId);
        if (agent.currentConfigToken) {
          try {
            const resolution = await this.commands.resolve({ agent, token: agent.currentConfigToken });
            if (resolution.kind === "available") {
              const latest = this.resolveConfiguration(resolution.config);
              pinnedConfigToken = await this.commands.ensureSnapshotForDigest({
                agent,
                config: latest,
                operationId: `interaction-snapshot:${runId}:${input.interactionId}`,
              });
              const assembly = assembleRegisteredExtensions(latest, this.resources.extensionRunner, {
                toolArchiveDir: this.archiveDirFor(snapshot.agentId),
                scope: run.scope,
              });
              configuration = await decideContextConfiguration({
                messages: await this.owned.contextMessages(snapshot.agentId),
                token: pinnedConfigToken,
                view: configurationView(assembly.context),
                resolveView: async (configToken) =>
                  (await this.configurationAssemblyFor(agent, configToken, run.scope))?.view,
              });
            }
          } catch {
            pinnedConfigToken = undefined;
            configuration = undefined;
          }
        }
      }
    }
    const answered = await this.owned.answerInteraction({
      runId,
      interactionId: input.interactionId,
      expectedRevision: snapshot.revision,
      input: input.input,
      cancel: input.cancel,
      metadata: input.metadata,
      ...(pinnedConfigToken === undefined ? {} : { pinnedConfigToken }),
      ...(configuration === undefined ? {} : { configuration }),
    });
    this.executions.get(runId)?.onRevision(answered.revision);
    if (live) {
      if (input.cancel) live.reject(new RunInteractionCancelledError("Run interaction cancelled."));
      else live.resolve(input.input!);
    }
    if (answered.state === "queued") void this.pump();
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
        // A live delta is already in memory: publish it before reading the
        // durable log, so a streaming Run neither waits on a store read to
        // reach the observer nor costs one read per chunk.
        const published = subscription.shift();
        if (published) {
          yield published;
          continue;
        }
        const observationVersion = subscription.checkpoint();
        const aborted = options.signal?.aborted === true;
        // A Run snapshot is the expensive read of this loop and it only covers
        // a terminal state whose durable event was missed, while the durable
        // event log below is read every turn. A streaming Run therefore costs
        // one snapshot per interval instead of one per delta and poll turn.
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
            // Phase.Status and other live progress facts are transient, so
            // they are not present in the durable event list above. Drain
            // the queue before closing on the terminal durable event; this
            // preserves a final status published immediately before Run
            // completion for observers and host status bars.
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

  /** Resolve one stored configuration to the snapshot this execution uses. A
   * stored snapshot is already source-qualified and is used as it stands. */
  resolveConfiguration(config: AgentConfiguration | ConfigurationSnapshot): ConfigurationSnapshot {
    return resolveConfigurationSnapshot(this.resources, config);
  }

  private async resolveContextWindow(agent: AgentRecord): Promise<number> {
    if (!agent.currentConfigToken) return 128_000;
    const resolution = await this.commands.resolve({ agent, token: agent.currentConfigToken });
    if (resolution.kind !== "available") return 128_000;
    return resolveContextWindowForConfig(this.resolveConfiguration(resolution.config));
  }

  private async requireAgent(agentId: AgentId): Promise<AgentRecord> {
    const agent = (await this.owned.listAgents()).find((candidate) => candidate.id === agentId);
    if (!agent) throw new RuntimeError("agent_not_found", { agentId });
    return agent;
  }

  private archiveDirFor(agentId: AgentId): string | undefined {
    const store = this.owned as unknown as { contextArchiveDir?: (id: AgentId) => string };
    const archiveDir = store.contextArchiveDir?.(agentId);
    return archiveDir === undefined ? undefined : archiveDir;
  }

  private async failQueued(run: RunRecord, message: string): Promise<void> {
    await this.owned.failQueuedRun({ runId: run.id, expectedRevision: run.revision, failure: { code: "configuration_unavailable", message } }).catch((error) => {
      if (!(error instanceof RuntimeError) || !["run_state_conflict", "runtime_ownership_lost", "run_not_found"].includes(error.code)) throw error;
    });
  }

  private async configurationAssemblyFor(
    agent: AgentRecord,
    token: ConfigToken,
    scope: ScopeRef | undefined,
  ): Promise<Readonly<{
    assembly: ReturnType<typeof assembleRegisteredExtensions>;
    view: ConfigurationView;
  }> | undefined> {
    try {
      const resolution = await this.commands.resolve({ agent, token });
      if (resolution.kind !== "available") return undefined;
      const snapshot = this.resolveConfiguration(resolution.config);
      const assembly = assembleRegisteredExtensions(snapshot, this.resources.extensionRunner, {
        toolArchiveDir: this.archiveDirFor(agent.id),
        ...(scope === undefined ? {} : { scope }),
      });
      return { assembly, view: configurationView(assembly.context) };
    } catch {
      return undefined;
    }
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
  respondInteraction(input: { interactionId: string; input?: JsonValue; cancel?: boolean; metadata?: JsonObject }): Promise<void> { return this.runtime.respondInteraction(this.id, input); }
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

function computeWorkingSetDigest(payload: {
  version: 1;
  agentId: AgentId;
  configDigest: string;
  configuration: AgentConfiguration;
  compaction?: import("./contracts").ContextCompactionRecord;
  activeMessages: readonly Message[];
  anchor?: WorkingSetAnchor;
}): string {
  return sha256Hex(canonicalJson(payload as never));
}
