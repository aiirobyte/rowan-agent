import type { AgentId, JsonObject, RunId } from "../runtime-events";
import type { AgentConfig, AgentRun, AgentRecord, DurableConsumer, DurableRunEvent, OwnedStore, UserInput } from "./contracts";
import type { DelegateOptions, DelegateResult } from "../loop/execution";
import type { RunInteraction } from "../harness/phases/interactions";
import { CHILD_REPORTS_CONSUMER_ID, childInteractionInput, childOutcomeInput, isSettledChildRun, toolCallOf } from "./child-reports";
import { isControlMetadata } from "./durable-store";
import { RuntimeError } from "./errors";

export type DelegationHost = Readonly<{
  owned: OwnedStore;
  assertOpen(): void;
  requireAgent(agentId: AgentId): Promise<AgentRecord>;
  createAgent(config: AgentConfig, options: {
    idempotencyKey: string;
    metadata?: JsonObject;
    parentAgentId?: AgentId;
  }): Promise<AgentId>;
  start(
    agentId: AgentId,
    input: UserInput,
    options: { idempotencyKey: string; metadata?: JsonObject },
  ): Promise<AgentRun>;
  hasConsumer(consumerId: string): boolean;
  consume(input: {
    consumerId: string;
    signal: AbortSignal;
    onEvent(event: DurableRunEvent, context: Readonly<{ signal: AbortSignal }>): void | Promise<void>;
  }): Promise<DurableConsumer>;
}>;

export class DelegationCoordinator {
  constructor(private readonly host: DelegationHost) {}

  async delegate(
    parentAgentId: AgentId,
    options: DelegateOptions & { idempotencyKey: string },
  ): Promise<DelegateResult> {
    const metadata = options.metadata === undefined ? {} : { metadata: options.metadata };
    const start = (agentId: AgentId) =>
      this.host.start(agentId, options.input, { idempotencyKey: `delegate:${options.idempotencyKey}`, ...metadata });
    if (options.agentId !== undefined) {
      const child = await this.host.requireAgent(options.agentId);
      if (child.parentAgentId !== parentAgentId) {
        throw new RuntimeError("not_child_agent", { agentId: child.id, parentAgentId });
      }
      return { agentId: child.id, runId: (await start(child.id)).id, created: false };
    }
    this.host.assertOpen();
    const agentId = await this.host.createAgent(await options.create(), {
      ...metadata,
      parentAgentId,
      idempotencyKey: `delegate:${parentAgentId}:${options.idempotencyKey}`,
    });
    this.reportChildRuns();
    return { agentId, runId: (await start(agentId)).id, created: true };
  }

  /** Starts the durable consumer that tells a parent what its children's Runs did. */
  reportChildRuns(): void {
    if (this.host.hasConsumer(CHILD_REPORTS_CONSUMER_ID)) return;
    void this.host.consume({
      consumerId: CHILD_REPORTS_CONSUMER_ID,
      signal: new AbortController().signal,
      onEvent: (event) => this.reportChildEvent(event),
    }).then((consumer) => consumer.caughtUp.catch(() => undefined), () => undefined);
  }

  /**
   * Each report is a Run on the parent, keyed by the event (or the Interaction)
   * it reports, so a redelivered event finds the Run it already started.
   */
  private async reportChildEvent(event: DurableRunEvent): Promise<void> {
    if (event.kind !== "run_state_changed" || isControlMetadata(event.metadata)) return;
    if (!isSettledChildRun(event) && event.to !== "input_required") return;
    const parentAgentId = (await this.host.owned.listAgents()).find(({ id }) => id === event.agentId)?.parentAgentId;
    if (parentAgentId === undefined) return;
    try {
      if (isSettledChildRun(event)) {
        await this.host.start(parentAgentId, childOutcomeInput(event), { idempotencyKey: `child-outcome:${event.id}` });
        return;
      }
      await this.reportChildInteractions(parentAgentId, event, event.interactions);
    } catch (error) {
      // A deleted parent has nobody left to tell.
      if (!(error instanceof RuntimeError && error.code === "agent_not_found")) throw error;
    }
  }

  /** One Run on the parent per pending Interaction; the key makes a repeated report find the Run it already started. */
  private async reportChildInteractions(
    parentAgentId: AgentId,
    child: Readonly<{ agentId: AgentId; runId: RunId }>,
    interactions: readonly RunInteraction[],
  ): Promise<void> {
    const pending = interactions.filter(({ status }) => status === "pending");
    const history = pending.some(({ toolCallId }) => toolCallId !== undefined) ? await this.host.owned.history(child.agentId) : [];
    for (const interaction of pending) {
      await this.host.start(parentAgentId, childInteractionInput(child, interaction, toolCallOf(history, interaction)), {
        idempotencyKey: `child-interaction:${child.runId}:${interaction.id}`,
      });
    }
  }
}
