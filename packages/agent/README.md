# @mori-ai/rowan-agent

Durable Agent Runtime. The public interface consists of `AgentRuntime`, Durable
Stores, Config Providers, Run handles, and Run Events. An Agent is a persistent
identity, not a process-local Session object.

## Quick start

```ts
import {
  AgentRuntime,
  InMemoryStore,
  loadPhases,
  loadSkills,
} from "@mori-ai/rowan-agent/runtime";

const skills = await loadSkills("./.rowan/skills");
const phases = await loadPhases("./.rowan/phases");
const runtime = await AgentRuntime.init({
  store: new InMemoryStore(),
});

await runtime.load({
  kind: "agent",
  sourceId: "workspace",
  values: [{
    name: "workspace-assistant",
    description: "Assist with the current workspace.",
    prompt: "You are helpful.",
    contexts: ["workspace"],
  }],
});
await runtime.load({ kind: "skill", sourceId: "workspace", values: skills });
await runtime.load({
  kind: "phase",
  sourceId: "workspace",
  values: [...phases.phases.values()],
});

const agentId = await runtime.createAgent({
  identity: "example:v1", // Stable config snapshot identity, not the Agent ID
  model: {
    provider: "openai",
    id: "gpt-4o",
    protocol: "openai-responses",
    baseUrl: "https://api.openai.com/v1",
    apiKey: process.env.OPENAI_API_KEY!,
  },
  definition: { name: "workspace-assistant" },
  resourceView: {
    agents: ["workspace"],
    tools: [],
    skills: ["workspace"],
    phases: ["workspace"],
  },
  contexts: [{
    name: "workspace",
    value: { root: process.cwd() },
  }],
});

const run = await runtime.run(agentId, "Summarize the workspace.", {
  idempotencyKey: "run-example", // One Agent can have multiple independent Runs
});
const observing = (async () => {
  for await (const event of run.observe()) {
    if (event.kind === "message_delta") process.stdout.write(event.text);
  }
})();
const boundary = await run.wait();
await observing;
await runtime.close();
```

## Public lifecycle

1. `AgentRuntime.init({ store, resolveModelStream? })` opens a Runtime Owner with the store's default Config Provider (in-memory for `InMemoryStore`, SQLite-backed for `SqliteStore`). Pass `configs` when configuration must live in an external service; implement optional `configs.delete({ agentId, signal })` to reclaim stored configs on `deleteAgent()`. Pass `resolveModelStream` to resolve model credentials and stream functions per Run without embedding secrets in stored config snapshots.
2. `createAgent()` creates a persistent Agent identity and binds a configuration snapshot atomically. `AgentConfiguration` is flat: inline agents pass `prompt` (with optional `name`, `description`, `tools`, `skills`, `bundledSkills`, `phases`) directly on the config object; registered agents pass `definition: string | { name, layer? }`. `identity` and `resourceView` are optional (omitted `identity` derives a deterministic `auto:<sha256>` hash; omitted `resourceView` defaults to empty source lists). Call `runtime.resolveConfiguration(config)` to preview the resolved `ConfigurationSnapshot`.
3. `runtime.run(...)` is the unified execution entry point:
   - `runtime.run(agentId, input, durableOptions)` starts a durable Run;
   - `runtime.run(agentId, controlOptions)` runs a Control Phase Run;
   - `runtime.run(config, input, ephemeralOptions?)` executes an ephemeral Run without writing to the Durable Store.
4. `getRun(runId)` returns a stateless Run handle for an existing Run.
5. `observe()` follows display-oriented `RunEvent` values; `wait()` waits for an authoritative boundary.
6. `respondInteraction()` continues an `input_required` Run; `cancel()` terminates an unfinished Run.
7. `close()` seals the Owner, aborts in-flight durable and ephemeral runs, and releases the Store.

`AgentRuntime` does not expose process-local Agents, Sessions, Bindings,
Mailboxes, or compatibility factories. The Durable Store is the source of truth;
Run handles do not hold business state.

Programmatic Phases may use the execution-scoped
[`RunInteractionDriver`](./docs/phase-interactions.md) for durable typed
Interactions, suspension checkpoints, and cancellation.
This is a generic Rowan boundary; transport and Provider semantics remain in
the embedding host.

## Stores

- `InMemoryStore`: tests and single-process embedding.
- `SqliteStore`: local persistence; the database is initialized on the first `openOwner()`.
- `InMemoryConfigProvider`: tests and embeddings without an external config service.

The Runtime generates an idempotency key for ordinary Agent creation. Callers
that need to retry the same creation after an unknown result pass a stable
`idempotencyKey` explicitly. Other write commands retain their documented
idempotency identities. The Store provides atomicity for Runs, events, Tool
lifecycles, and Owner fencing.

## Tool lifecycle

Tools are registered under a source, selected by the Definition, and persist
through:

`pending → running → completed | failed | indeterminate`

When an external side effect cannot be confirmed, the Tool must become
`indeterminate`; the Run then fails and is never automatically retried.

While running, a Tool may call `context.reportProgress(progress: ToolProgress)` using
the standard MCP progress shape (`{ progress: number; total?: number; message?: string; _meta?: JsonObject }`).
Shape is validated with finite numbers; invalid reports are dropped with a warning.
Tool-private progress data goes under `_meta` keys, and continuous output should be reported
cumulatively (e.g. a tail) because transient updates coalesce per `toolCallId`.
Progress reports trigger the tool's presentation function and emit transient `tool_state_changed`
updates. Progress is live-only and may be dropped; the final completed or failed tool call state
is durably persisted.

## Events

`run.observe()` delivers `RunEvent` values for live presentation:

- transient `message_delta` and `tool_state_changed` (progress) events are live-only and
  best-effort;
- durable `message_committed`, `run_state_changed`, and `tool_state_changed`
  events are replayable;
- a durable `message_committed` event is the authoritative full content if a
  transient delta was coalesced or dropped.

`runtime.consume()` delivers only `DurableRunEvent` values:

- `message_committed`
- `run_state_changed`
- `tool_state_changed`

Durable events and their corresponding Run aggregate changes commit in one
Store transaction. Reliable consumers persist progress through cursors and
checkpoints; transient events never enter the Durable Store.

## Resources

`AgentRuntime` owns a Resource Registry. Register Agent Definitions, Tools,
Skills, and Phases under stable `sourceId` values, then select the sources for
an Agent through `resourceView`:

```ts
const runtime = await AgentRuntime.init({
  store: new InMemoryStore(),
  bootstrap: async (registry) => {
    await registry.loadExtensions({
      sourceId: "workspace.extensions",
      directory: "./extensions",
    });
  },
});

await runtime.load({
  kind: "agent",
  sourceId: "workspace",
  values: [{
    name: "workspace-assistant",
    description: "Assist with the current workspace.",
    prompt: "You are helpful.",
  }],
});

const agentId = await runtime.createAgent({
  identity: "workspace:v1",
  definition: { name: "workspace-assistant" },
  resourceView: {
    agents: ["workspace"],
    tools: [],
    skills: [],
    phases: [],
  },
  model: {
    provider: "openai",
    id: "gpt-4o",
    protocol: "openai-responses",
    baseUrl: "https://api.openai.com/v1",
    apiKey: process.env.OPENAI_API_KEY!,
  },
});
```

Each `load({ kind, sourceId, ... })` call replaces one source atomically; use `unload({ kind, sourceId })` to remove it, and pass `directory` or inline `values`. `resourceView` controls visibility, so same-name resources can live
in isolated sources but collide when selected together. The Runtime supplies the
core `read`/`bash`/`edit`/`write` Tools and built-in `default`/`stop`/`compact` Phases.
Host-defined resources (including Tools and Phases registered by Extensions) replace
built-ins by name, retaining the built-in status (replaced Core Tools and Phases are
selected by default and can be removed by an explicit `-name`; a replacement never
falls back to the built-in value). Reserved control names (`route` for Tools,
`continue` and `previous` for Phases) cannot be claimed by host sources.

Extensions are Runtime-global. Load them only during `AgentRuntime.init()` via
`bootstrap`; after initialization they are frozen until the Runtime closes.
Extensions can manage run-scoped in-memory state (`api.state.run(runId)`), agent-scoped
durable state (`api.state.agent(agentId)`), and extension-scoped durable state
(`api.state.global()`) via the configured `ExtensionHost`.
Definition name lists narrow the selected Tools, Skills, and Phases: omission
inherits all candidates, `[]` selects Core values and no non-Core values, a
positive name selects that non-Core value while retaining Core values, and
`-name` explicitly removes a value. Missing names are skipped. The same rule
applies to `definition.contexts`, Definition Layers, and Phase Tool filters.

Markdown Agent Definitions and `PHASE.md` files share one metadata rule:
Rowan-known keys stay fields, while every other JSON-safe key becomes flat
`metadata`. An explicit `metadata:` mapping is flattened too. The authoring
entry exports `normalizeDefinitionMetadata(kind, frontmatter)` for hosts that
parse the same frontmatter in a browser-safe context. See
[PHASE.md Format](./docs/phases.md#frontmatter) for the Phase field set and
metadata errors.

### Registration, Definition, and View

Registration, selection, and visibility have different jobs:

- A **source** supplies resources. Tools carry their executable `execute()`,
  Skills and Phases carry their loaded content, and a Definition carries its
  prompt. Register them with `runtime.load({ kind: "agent" | "skill" | "phase" | "tool", sourceId, ... })` and remove them with `runtime.unload({ kind, sourceId })`.
- The **Definition** declares what one Agent uses. `tools`, `skills`,
  `contexts`, and `phases` are name-based selectors; they cannot create a
  resource that no selected source holds.
- The **Resource View** decides which sources the Agent can see at all, by
  stable source ID.

Contexts are the exception: `contexts` and `additionalContexts` ship with the
configuration request, because they carry host values rather than registered
resources. Use selectors when several Agents share a candidate pool:

```ts
definition: {
  name: "read-only-assistant",
  description: "Inspect the workspace without changing it.",
  prompt: "You are helpful.",
  tools: ["read"],
  contexts: ["workspace"],
  phases: { entryPhaseId: "review", phaseIds: ["review"] },
}
```

Each Turn resolves its view once into an immutable Configuration Snapshot and
stays pinned to it. Replacing a source mid-Turn cannot change the rest of that
Turn; the next user Turn takes a new snapshot and announces what changed.
Replying to a turn boundary or answering its interaction starts a new Turn and
re-pins the waiting Run. A permission or other interaction inside the Turn keeps
its snapshot, and a restarted Runtime re-resolves the same source IDs.
