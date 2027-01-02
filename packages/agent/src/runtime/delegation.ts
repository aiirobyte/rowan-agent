import type { ScopeRef } from "@mori-ai/models";
import type { AgentId, JsonObject } from "../runtime-events";
import type { AgentConfig, AgentRecord, AgentRun, UserInput } from "./contracts";
import type { DelegateOptions, DelegateResult } from "../loop/execution";
import { RuntimeError } from "./errors";

export type DelegationHost = Readonly<{
  assertOpen(): void;
  requireAgent(agentId: AgentId): Promise<AgentRecord>;
  createAgent(config: AgentConfig, options: {
    idempotencyKey: string;
    metadata?: JsonObject;
    parentAgentId?: AgentId;
    ephemeral?: boolean;
  }): Promise<AgentId>;
  start(
    agentId: AgentId,
    input: UserInput,
    options: {
      idempotencyKey: string;
      metadata?: JsonObject;
      cwd?: string;
      scope?: ScopeRef;
      timeoutMs?: number;
      signal?: AbortSignal;
    },
  ): Promise<AgentRun>;
}>;

export class DelegationCoordinator {
  constructor(private readonly host: DelegationHost) {}

  async delegate(
    parentAgentId: AgentId,
    options: DelegateOptions & { idempotencyKey: string },
  ): Promise<DelegateResult> {
    const startOptions = {
      idempotencyKey: `delegate:${options.idempotencyKey}`,
      ...(options.metadata === undefined ? {} : { metadata: options.metadata }),
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(options.scope === undefined ? {} : { scope: options.scope }),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    };
    if (options.agentId !== undefined) {
      const child = await this.host.requireAgent(options.agentId);
      if (child.parentAgentId !== parentAgentId) {
        throw new RuntimeError("not_child_agent", { agentId: child.id, parentAgentId });
      }
      return { agentId: child.id, runId: (await this.host.start(child.id, options.input, startOptions)).id, created: false };
    }
    this.host.assertOpen();
    const agentId = await this.host.createAgent(await options.create(), {
      ...(options.metadata === undefined ? {} : { metadata: options.metadata }),
      ...(options.ephemeral ? { ephemeral: true } : {}),
      parentAgentId,
      idempotencyKey: `delegate:${parentAgentId}:${options.idempotencyKey}`,
    });
    return { agentId, runId: (await this.host.start(agentId, options.input, startOptions)).id, created: true };
  }
}
