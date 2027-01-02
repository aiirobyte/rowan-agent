import type { JsonObject, JsonValue, RunId } from "../runtime-events";
import type { ExecutionToken, InteractionRaise, OwnedStore, RunRecord } from "./contracts";
import { RunInteractionCancelledError, type RunInteraction, type RunInteractionRequest } from "../harness/phases/interactions";
import { createId, deferred } from "../utils";
import { RuntimeError } from "./errors";
import { renderInteractionText } from "./model-context";

export type LiveInteractionWaiter = {
  readonly interaction: RunInteraction;
  readonly ready: Promise<void>;
  resolve(value: JsonValue): void;
  reject(error: unknown): void;
};

export type LiveInteractionsHost = Readonly<{
  storeForRun(runId: RunId): OwnedStore;
  activeExecutionId(runId: RunId): ExecutionToken["executionId"] | undefined;
}>;

export class LiveInteractions {
  private readonly waiters = new Map<RunId, Map<string, LiveInteractionWaiter>>();

  constructor(private readonly host: LiveInteractionsHost) {}

  get(runId: RunId, interactionId: string): LiveInteractionWaiter | undefined {
    return this.waiters.get(runId)?.get(interactionId);
  }

  runIds(): readonly RunId[] {
    return [...this.waiters.keys()];
  }

  cancel(runId: RunId, reason: string): void {
    const runLive = this.waiters.get(runId);
    if (!runLive) return;
    this.waiters.delete(runId);
    for (const live of runLive.values()) {
      live.reject(new RunInteractionCancelledError(reason));
    }
  }

  resolveReplied(run: RunRecord): void {
    const runLive = this.waiters.get(run.id);
    if (!runLive) return;
    for (const [interactionId, live] of [...runLive]) {
      const answer = run.interactionAnswers?.[interactionId];
      if (
        !answer
        || typeof answer !== "object"
        || Array.isArray(answer)
        || (answer as JsonObject).status !== "replied"
        || typeof (answer as JsonObject).reply !== "string"
      ) continue;
      live.reject(new RunInteractionCancelledError(renderInteractionText({
        kind: live.interaction.kind,
        status: "replied",
        prompt: live.interaction.prompt,
        reply: (answer as JsonObject).reply as string,
        result: live.interaction.result,
      })));
    }
  }

  async wait(
    runId: RunId,
    request: RunInteractionRequest,
    signal: AbortSignal,
    execution: ExecutionToken,
    expectedRevision: number,
    onRevision: (revision: number) => void,
  ): Promise<JsonValue> {
    if (signal.aborted) throw signal.reason ?? new Error("Run aborted");
    const activeExecutionId = this.host.activeExecutionId(runId);
    if (activeExecutionId !== execution.executionId) {
      throw new RuntimeError("runtime_ownership_lost", {
        reason: "epoch_advanced",
        expectedEpoch: execution.ownerEpoch,
        actualEpoch: execution.ownerEpoch,
      });
    }

    const interactionId = request.id ?? (createId("interaction") as string);
    let interaction: RunInteraction = {
      id: interactionId,
      phase: "default",
      kind: request.kind,
      prompt: request.prompt,
      payload: request.payload,
      toolCallId: request.toolCallId,
      createdAt: new Date().toISOString(),
      status: "pending",
      result: request.result,
    };
    let runLive = this.waiters.get(runId);
    if (!runLive) {
      runLive = new Map();
      this.waiters.set(runId, runLive);
    }

    const ready = deferred();
    ready.promise.catch(() => undefined);
    const answer = deferred<JsonValue>();
    let settled = false;
    const remove = () => {
      runLive?.delete(interactionId);
      if (runLive && runLive.size === 0) this.waiters.delete(runId);
    };
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      remove();
      fn();
    };
    const onAbort = () => {
      ready.reject(signal.reason ?? new Error("Run aborted"));
      settle(() => answer.reject(signal.reason ?? new Error("Run aborted")));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    runLive.set(interactionId, {
      get interaction() {
        return interaction;
      },
      ready: ready.promise,
      resolve: (value) => settle(() => answer.resolve(value)),
      reject: (error) => settle(() => answer.reject(error)),
    });

    try {
      let revision = expectedRevision;
      let raised: InteractionRaise | undefined;
      const store = this.host.storeForRun(runId);
      for (;;) {
        try {
          raised = await store.raiseInteraction({
            runId,
            execution,
            expectedRevision: revision,
            interaction,
          });
          break;
        } catch (error) {
          if (!(error instanceof RuntimeError) || error.code !== "run_state_conflict") throw error;
          revision = (await store.snapshotRun(runId)).revision;
        }
      }
      interaction = raised.interaction;
      onRevision(raised.run.revision);
      ready.resolve();
    } catch (error) {
      ready.reject(error);
      settle(() => answer.reject(error));
      throw error;
    }
    return answer.promise;
  }
}
