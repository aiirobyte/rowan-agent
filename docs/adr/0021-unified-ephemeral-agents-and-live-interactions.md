# ADR-0021: Unified Ephemeral Agents, Live `interact` ↔ `respond`, and Destructive Cleanup

## Status

Accepted

## Context

Previously, `rowan-agent` maintained three separate, diverging abstractions for agent execution and interaction:

1. **Duplicate ephemeral engine**: `startEphemeralRun` hand-wrote a ~400-line parallel loop in `run-executor.ts` that could not suspend for `input_required`, could not continue across turns, and duplicated event emission, cancellation, and cleanup logic.
2. **Implicit `child-reports` consumer**: `DelegationCoordinator` silently spawned a durable `rowan:child-reports` consumer that started unsolicited Runs on parent Agents whenever child Runs changed state, complicating recovery, ownership, and direct parent-to-child orchestration.
3. **Asymmetric interaction surface**: `AgentRun.respondInteraction` was verbose and could not pair cleanly with direct live `interact()` calls inside Tools and Phases. Two minor parity gaps also existed: inline `AgentDefinition.contexts` was ignored during snapshot resolution, and `RunBoundary.usage` was omitted on `failed` and `cancelled` boundaries.

## Decision

1. **Delete `child-reports`**: Remove `packages/agent/src/runtime/child-reports.ts` and all implicit background reporting from `DelegationCoordinator` and `AgentRuntime`. Keep `AgentRecord.parentAgentId` for ownership and `delegate({ agentId })` authorization.
2. **Rename `AgentRun.respondInteraction` → `AgentRun.respond`**: No alias shim is retained. `run.respond(...)` and `runtime.getRun(runId).respond(...)` resolve interactions directly without parent-child ownership restrictions.
3. **Unified live `ask` ↔ `respond`**: Expose optional `ask?(request: RunInteractionRequest): Promise<JsonValue>` on both `ToolInvocationContext` and `PhaseExecution`, backed by `LiveInteractions` routed to the run's store (durable or ephemeral). Calling `await context.ask(request)` or `await execution.ask(request)` suspends in memory without tearing down the Tool or Phase and resolves on `run.respond(...)`.
4. **Unified mid-run steering & seamless continuation (`AgentRun.steer`)**:
   - When a Run is active (`queued`, `running`, or `input_required`), `run.steer(input)` queues the normalized `UserInput` on a per-run steering queue, drains it at loop step boundaries (before the next LLM call and before exiting on a non-tool final response), persists it as a `role: "user"` message emitting `message_committed`, appends it to the model context, and returns the same `AgentRun` handle.
   - When a Run has already settled (`completed`, `failed`, or `cancelled`), `run.steer(input)` does not throw; it automatically starts and returns a new continuation `AgentRun` carrying the prior conversation history (reusing the durable or retained ephemeral agent, or seeding a fresh one-shot ephemeral run from the frozen prior history).
4. **Single execution engine over lazy internal `InMemoryStore`**:
   - `AgentRuntime` owns a lazy internal `InMemoryStore` (`ephemeralOwned`) for all ephemeral agents and runs, sealed and cleared on `runtime.close()`. External stores receive zero writes for ephemeral activity, and `listAgents()`, `listRuns()`, and `consume()` remain scoped to the durable store.
   - Delete `startEphemeralRun` and parameterize `executeRun` with target store, `ephemeral`, `timeoutMs`, and cancellation callbacks. Ephemeral cleanup (`run_end` hook, assembly disposal, archive directory removal) runs strictly before committing the terminal state event.
   - Ephemeral runs execute immediately without acquiring durable `pump()` concurrency slots, serialized per ephemeral `agentId`, preventing deadlocks even under `concurrency: 1`.
   - Support multi-turn ephemeral agents via `createAgent(config, { ephemeral: true })` and `run(config, input, { keepAgent: true })`. One-shot runs (`keepAgent !== true`) freeze their final snapshot/messages/events/boundary on the returned handle and delete the temporary agent/run from `ephemeralOwned` on settlement.
   - Extend `DelegateOptions` with `ephemeral`, `cwd`, `scope`, `timeoutMs`, and `signal`; `delegate({ agentId })` seamlessly resolves both durable and ephemeral children.
5. **Precision alignments**:
   - Apply `base.contexts` selection for inline `AgentDefinition` identically to disk-loaded definitions.
   - Include optional `usage?: LlmTokenUsage` on `failed` and `cancelled` variants of `RunBoundary`.
6. **Keep flat SQLite schema `rowan:1`** with no migration bloat.

## Consequences

- One execution engine handles both durable and ephemeral Runs, including `input_required`, checkpoint resume, live `ask` ↔ `respond`, `steer` (mid-run and post-settle continuation), and multi-turn continuation.
- Callers explicitly orchestrate parent-child flows (including escalating child interactions upward via `context.ask` / `execution.ask` and replying downward via `childRun.respond`).
- External stores stay completely clean during ephemeral runs.
