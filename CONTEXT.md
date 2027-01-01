## Current release baseline

**v0.13.0**

The Run Interaction API replaces Phase/Tool Call interaction names and legacy
Input Requests. Resolved interactions create records, Tools can suspend during
`execute`, and each Phase entry is durable. See
[PRD-0010](docs/prd/0010-run-interaction-and-durable-phase-entry.md) and
[release notes](docs/releases/0012-run-interaction-and-durable-phase-entry.md) for the implementation
contract and breaking-change summary.

Rowan Agent Runtime hosts durable, independently scheduled Agents inside one application process. It owns execution continuity and reliable observation without learning host Project, Task, Workflow, hierarchy, or routing models.

## Identity and configuration

**Agent**:
A durable runtime identity with ordered Agent Runs, canonical conversation history, immutable metadata, and one current Agent Configuration. An Agent is not a process-local object.
_Avoid_: Worker, Bot, Agent process, Agent Binding

**Agent ID**:
The opaque identity Rowan assigns to an Agent for input, scheduling, configuration lookup, and observation.
_Avoid_: Session ID, Project Agent ID, business identity

**Agent Metadata**:
Opaque immutable host data stored with an Agent and made available to configuration adapters and read models. Rowan transports it without interpreting its schema.
_Avoid_: Agent Configuration, business state

**Agent Configuration**:
A host request (`AgentConfig`, 7 fields: `definition`, `model`, `generation`,
`contexts`, `turnContexts`, `maxAttempts`, `overrides`) describing what one
Agent should run. It contains no concrete executable resource, identity field,
Resource View, or host business Scope. Hosts update it through the Runtime
(`updateAgentConfig` with a fresh idempotency key per intended update); Rowan
resolves it into an immutable Configuration Snapshot for each new Turn.
_Avoid_: Agent Options, Agent Binding, serialized Agent, config identity

**Agent Definition**:
A reusable declarative description containing an Agent's name, description,
authored prompt, optional model, and named Tool, Skill, Phase, and Context
Candidate selections. `description` defaults to `name` when omitted (an explicit
empty `description` is still invalid). `phases` accepts a Resource Selection list
(such as `["review", "-default"]`) or `{ entry, select }`; the normalized
Definition holds `{ entry?, select? }`. Agent Definitions live in their own
directory (`<id>/AGENT.md`); direct child `skills/<name>/SKILL.md` values load
into `bundledSkills` and direct child `phases/<name>/PHASE.md` values load into
`bundledPhases` as private, parent-wide resources. A host may also attach
concrete `bundledSkills` or `bundledPhases` directly. It contains no host
business scope, lifecycle operation, or executable resource closure.
_Avoid_: Agent Context, Capability Allowlist, Agent Configuration, flat layout

**Definition Metadata**:
Flat, JSON-safe host values from unrecognized Agent Definition or Phase
frontmatter keys. An explicit `metadata:` mapping is flattened into the same
mapping; Rowan-known fields remain separate. Metadata cannot repeat a
top-level key or name a Rowan-known field, and the `metadata` container never
appears in the result.
_Avoid_: Frontmatter Bag, unknown fields, Agent Configuration

**Resource Source**:
One host-registered, atomically replaceable set of same-kind Agent Definitions,
Tools, Skills, or Phases identified by an opaque Source ID. Registration happens
during Runtime bootstrap (`RuntimeBootstrapRegistry.load`) and does not make the
source visible to an Agent until granted by `options.resources`.
_Avoid_: Catalog, Project Source, Resource Scope

**Resource View**:
Internal resolved ordering derived from the host's `options.resources` grant
list (ordered Source IDs, Scopes, or `{ sourceId, kinds }` entries). When two
Sources contribute the same name, the first Source wins (duplicates within one
Source fail with `resource_collision`), and `rowan.core` resolves last.
_Avoid_: Host Scope, Candidate Bag, Global Catalog, public ResourceView

**Resource Candidate**:
A Tool, Skill, or Phase resolved from authorised Resource Sources before
declarative Definition and `overrides` narrowing. Candidates are never supplied
as concrete values in an Agent Configuration.
_Avoid_: Allowed Resource, Resource Reference, Registered Capability

**Resource Selection**:
The shared list rule for every selectable Resource kind. Omission selects every
candidate, an empty list selects Core values only, positive names select
non-Core values while retaining Core values, and `-name` explicitly removes a
value. `overrides` and Phase narrowing use the surviving parent set, so a later
selector can only remove or narrow, never restore.
_Avoid_: Per-kind allowlist, separate denylist, frontmatter filter

**Core Resource**:
A Resource whose registrant sets `core: true`, or a Rowan built-in Core
Resource. It is selected by default but may be removed by an explicit `-name`
in a Definition, `overrides`, or Phase selection. No assembly or runtime step
adds it back; frontmatter cannot set `core`.
_Avoid_: Frontmatter Core, Core Selection

**Phase Bundle**:
One file Phase (`<id>/PHASE.md`) plus its direct child `skills/<name>/SKILL.md`
values and optional executable entry (`index.ts` or `index.js`), loaded and
snapshotted as a single Phase contribution. Executable Phase modules require an
explicit `allowExecutablePhases: true` host grant and are bound by content hash
in the Runtime's in-memory Phase Binding Registry. Nested Skills have no
independent Rowan Source ID or revision; entering the Phase merges them after
the active Agent Context Skills and replaces same-name values.
A Phase may declare `prompt-guidelines` in frontmatter; while the Phase is in
the current auto route catalog, its guidelines join the System Prompt
Guidelines de-duplicated with Tool prompt guidelines.
Unrecognized Phase frontmatter follows Definition Metadata: values such as
`phases` and `contexts` remain host metadata because they are not Phase fields.
_Avoid_: Nested Resource Registry, Workflow Bundle, Phase Dependency Graph

**Phase Binding**:
The in-memory mapping from a three-field binding reference (`{ kind: "module" | "extension" | "builtin", id, version }`)
and origin to a live executable `run` Handler, Extension Factory, or builtin
implementation. Bindings are never persisted in the Durable Store; hosts own
re-registering executable history on Runtime restart.
_Avoid_: Serialized callback, persisted Handler, closure snapshot

**Scope**:
An ordered tuple of strings (`ScopeRef`) identifying an Extension visibility
boundary. Extension contributions registered under a Scope are committed to a
per-Scope Source and become visible only when explicitly authorised by the
host's `options.resources` callback.
_Avoid_: Agent Extension, implicit global Extension

**Working Set**:
The portable conversation slice (`PortableWorkingSet`) captured from durable
history and compaction anchors, independent of live executable bindings.
_Avoid_: Session clone, in-memory transcript

**Context Candidate**:
One named JSON-safe value supplied by a host in an Agent Configuration. An
Agent Definition may select it for structured System Prompt formatting without
Rowan interpreting its business schema.
_Avoid_: Agent Context, Prompt String, Memory Store

**Configuration Snapshot**:
Internal immutable, restart-resolvable result of resolving one `AgentConfig`
into declarations, Context values, Tool declarations, Skills, and Phase
bindings (`{ kind, id, version }`). It is persisted inside the Durable Store
and is never part of the public API. A Run stays attached to the snapshot of
its current Turn; a reply or answer that opens a new Turn re-pins it.
_Avoid_: Caller revision, ConfigRef, mutable current config, public snapshot

**Extension**:
A Runtime-global executable module activated during bootstrap before the
Scheduler becomes ready via `api.tools.register`, `api.phases.register`, and
`api.hooks.on`. Its registrations are stored in per-Scope sources and resolved
explicitly through `options.resources`. Only `rowan.core` remains implicit.
_Avoid_: Resource Candidate, Agent Extension, Scoped Extension

**Extension State**:
State storage exposed to an Extension through `api.state`: run-scoped in-memory state (`run(runId)`), agent-scoped durable state (`agent(agentId)`), and extension-scoped durable state (`global()`) that survives process restarts and is isolated per Extension ID.
_Avoid_: Static module state, global process variables, Agent Configuration mutation

**Provider Auth Mode**:
The serializable `auth` value on a model or provider connection. Its absence
selects a static API key and preserves that key's required-field error;
`"none"` sends no provider credential for a keyless local server; `"oauth"`
loads the subscription credential stored under the provider id. The
credential's own flow decides headers, base URL, refresh, and protocol
validation. It never contains tokens, secrets, flow names, or executable
callbacks.
_Avoid_: OAuth Config, Token Config, Provider Credential

**OAuth Flow**:
A named subscription login and refresh procedure owned by the models package,
recorded on each Subscription Credential. Login calls `startOAuthLogin(flow)`
by name, but request and listing behavior comes from the credential's flow.
Browser flows expose an authorization URL; device flows expose a user code and
verification URL.
_Avoid_: Auth Provider, Login Method, credential implementation

**Subscription Credential**:
A refreshable set of access and refresh tokens, expiry, flow identity, and
flow-specific metadata persisted by the host. It is separate from Provider
configuration and keyed by provider id; a rotated credential is saved before
use.
_Avoid_: API Key, OAuth Config, Session

**Credential Store**:
The host-supplied `OAuthCredentialStore` seam that loads and saves Subscription
Credentials by provider id. It is passed to a model stream at execution time
and is never serialized into model or provider configuration.
_Avoid_: Secret Store, Token Config, Credential Cache

**Sign-in Required**:
A typed provider failure (`OAuthSignInRequiredError`, code
`sign_in_required`) raised when an OAuth Provider Auth Mode has no credential
or cannot refresh it. The error names the flow when it is known. The host
responds by starting that flow; Rowan does not retry with a stale credential.
_Avoid_: Unauthorized, Auth Error, 401

**OAuth Model Listing**:
The `listOAuthModels(providerId, store, options?)` result describing the models
the signed-in account can use. The credential's flow selects the endpoint,
headers, refresh path, and picker visibility rule; the returned entries contain
only `id`, optional `name`, and optional `contextWindow`.
_Avoid_: Static Catalog, Provider Model Registry, Token Inspection

## Conversation

**Agent Input**:
JSON-safe user content accepted to create an Agent Run or answer an open Run Interaction. Queued input is durable but is not a Canonical Message until its Run first begins execution.
_Avoid_: Command, Runtime Message, arbitrary Agent Message

**Canonical Message**:
An active Rowan-generated Message in an Agent's durable conversation history.
Its identity and ordering are Runtime-owned; its active content may advance
through Message Revisions while each revision fact remains immutable.
_Avoid_: Pending input, Stream Event, mutable transcript entry

**Message Revision**:
The monotonic version of one stable Canonical Message identity. The active
history exposes the latest revision and the Durable Run Event log retains the
revision fact until retention cleanup.
_Avoid_: New Message, Branch Message, mutable Event

**History Seed**:
A validated active Model Context copied by value when creating a new Agent.
Rowan allocates new Message identities and stores no source Agent or execution
relation; a seed never creates a Run.
_Avoid_: Agent Fork Link, Run Clone, Checkpoint Import

**Model Context**:
The execution-local projection built from Canonical Messages and the Run's Configuration Snapshot. Compaction and Phase-local prompts may change this projection without rewriting canonical history.
_Avoid_: Runtime State, Session, canonical transcript

**Turn**:
One user turn. It begins when its user input is committed by a new Run's claim,
by an Agent Input reply at a turn boundary, or by answering that boundary's
Interaction. Model rounds, retries, Tool calls, permission Interactions, routes,
and parallel Phases inside it all use the Turn's Configuration Snapshot.
_Avoid_: Round, Model call, Run

**Context Configuration**:
The structured value carried by the Canonical Message that opens a Turn. It
names the Configuration Snapshot Token and a digest of what the System Prompt
and notice describe; the model never sees either.
_Avoid_: Model Context, Prefix Configuration, Agent Configuration

**Prefix Configuration**:
The Configuration Snapshot named by the last message whose Context
Configuration sets `prefix: true`, including a compaction summary. It supplies
the System Prompt, Tool metadata, Skills, and Phase guidance until compaction.
_Avoid_: Current Configuration, Run Configuration, Turn Configuration

**Configuration Notice**:
The rendered `<configuration_update>` text stored on the message that opens a
Turn beside an older Prefix Configuration. Its bytes never change, so earlier
messages and the cached prefix stay stable.
_Avoid_: System Prompt update, diff message, host notification

## Execution

**Agent Run**:
A durable FIFO processing request created from Agent Input. It may be queued, running, waiting for input, or terminal, and it can have multiple Execution Attempts separated by Run Interactions.
_Avoid_: Job, Workflow Run, Turn Promise

**Control Phase Run**:
A Run the host starts directly into one Phase with `runPhase`. Its outcome is hidden (`display: false`); an empty input adds no user message; and `yieldToInput` cancels it when an ordinary Run is created for the same Agent. Compaction is one.
The host may merge JSON-safe metadata beside Rowan's reserved `rowan` key.
Reusing an already-active Control Phase Run for the same Phase returns that Run
without changing its metadata.
_Avoid_: Control Run, System Run, Background Job

**Execution Attempt**:
One fenced period in which the Scheduler claims an Agent Run and executes it until an input or terminal boundary.
_Avoid_: Worker, Lease, Agent process

**Phase Execution**:
One invocation of a selected Phase inside an Execution Attempt, governed by the Run's Phase state, routing, Execution Checkpoint, and Run Interaction Driver. Routing recognizes reserved control targets: `continue` re-executes the current phase, `stop` completes the task (entering the selected Stop Phase when the reply has no final text), and `previous` returns to the Phase that routed into the current one (falling back to `stop` when none exists). A Phase may also declare `target: previous`. It is not an independent durable Tool Call and has no Tool-style automatic retry contract.
_Avoid_: Tool Call, Phase Job, Generic Invocation

**Route Tool**:
The reserved model-facing Tool that switches among selected auto-invocable Phases. It is synthesized exactly when at least two selected Phases have `disableAutoInvocation !== true`; its catalog is that set, with `stop` remaining a terminal control. It is never selected or removed by a Resource Selection list, and its catalog schema is unchanged.
_Avoid_: Phase selector, capability grant, public Tool

**Single Loop**:
A Run execution mode without a `route` Tool. When an entry Phase is available,
it uses that Phase's prompt, Tools, and Skills. When no entry resolves, it is a
Phase-less entry Loop over the Agent's conversation, System Prompt, and selected
Resources, with no Phase prompt or Phase filtering. A Phase-less entry Loop can
carry `route` when at least two auto-invocable Phases remain; that routed form
is not a Single Loop, while the form without `route` is. Both forms use the
existing internal model-to-Tool loop and Phase execution state, perform no
implicit Phase transition, and end the Single Loop when a response has no
ordinary Tool calls. Compaction follows `compact` selection, not the Loop shape.
Tool hooks, Run Interactions, suspension, cancellation, Execution Checkpoints,
restart recovery, and the normal loop limit still apply.
_Avoid_: Default Phase fallback, implicit Phase, route-only loop, no-compaction loop

**Phase Status**:
A transient consumer-facing update emitted by a Phase without entering the
Conversation transcript. Its arbitrary `kind` identifies the business status;
its lifecycle `state` is explicitly `running` for in-progress work or
`completed` for the final update. Every status update must provide its state.
_Avoid_: Conversation Message, Run State, Tool Progress

**Run Interaction**:
A durable interaction boundary belonging to a Run. A Phase, Tool hook, or Tool execution may request it; its opaque JSON answer resolves it, Agent Input can reply to all open interactions, and cancellation closes it. A resolved interaction creates an Interaction Record.
_Avoid_: Phase Interaction, Tool Call Interaction, Input Request, ACP Message, Prompt String

**Run Interaction Driver**:
The execution-scoped Rowan capability through which a Phase or Tool requests interactions, reads resolved answers, checkpoints continuation state, suspends, and observes cancellation. It is protocol-neutral and does not know Providers, processes, or host business domains.
_Avoid_: Phase Interaction Driver, ACP Client, Provider Adapter, Tool Registry

**Host API Extension Hook**:
A mechanism (`ExtensionHost.extendApi`) through which the host merges its own API namespaces into an extension's `api` object during load. Rowan also supplies the code's source path: the loaded Extension's path, a file Phase's `PHASE.md` path, or the registering Extension's path for a programmatically registered Phase without one. Rowan merges the namespaces without inspecting their contents and invokes `dispose()` on unload, reload, or activation failure.
_Avoid_: Host Contribution, api.host, host UI interpretation in Rowan

**Interaction Record**:
A structured Canonical Message that records a resolved Run Interaction. The Model Context renders its declared result template or Rowan's default; records raised by a Tool Call are folded into that Tool result.
_Avoid_: Phase Interaction answer message, user answer message

**Phase Suspension**:
A durable execution boundary produced by a Phase or Tool when it cannot continue until one or more Run Interactions are resolved. It stores JSON-safe continuation data and resumes through a new Execution Attempt; it never serializes a JavaScript closure. Suspended Tools re-execute with answers and checkpoint data; cancellation prevents their execution.
_Avoid_: Suspended Promise, Callback Handle, Automatic Retry

**Execution Checkpoint**:
Opaque durable state produced by the execution loop at an input boundary and
consumed by a later Execution Attempt under the Turn's Configuration Snapshot.
_Avoid_: Session State, continuation object, Consumer Checkpoint

**Run Boundary**:
The stable observable result of reaching either an input-required Run Interaction state or a terminal Run state.
_Avoid_: Stream Event, Promise rejection

**Outcome**:
The successful terminal result of a completed Agent Run.
_Avoid_: Run Failure, Runtime Error, Event

**Run Failure**:
A durable machine-readable explanation for a failed Agent Run.
_Avoid_: Runtime Error, thrown command error, Outcome

**Run Cancellation**:
A terminal decision that prevents further execution of one Agent Run. Cancelling input that has never begun execution does not add it to canonical conversation history.
_Avoid_: Agent pause, business cancellation

## Runtime coordination

**Scheduler**:
The Runtime policy that selects durable, ready Agent Runs while preserving per-Agent FIFO and configured concurrency. It never chooses business work or communication targets.
_Avoid_: Workflow orchestrator, Router, in-memory queue

**Runtime Readiness**:
The boundary reached after startup Resource Sources and executable handlers are
registered, global Extensions are activated and frozen, and recovery bindings
are available. The Scheduler cannot claim a Run before this boundary.
_Avoid_: Runtime Ownership, Extension Loaded Event, Host Reconciliation

**Runtime Owner**:
The single live Runtime permitted to mutate one Durable Store. Ownership is time-bounded so an expired owner can be fenced and replaced after process loss.
_Avoid_: Run worker, Agent Binding, permanent lock

**Recovery**:
Re-establishing Runtime ownership, sealing abandoned Execution Attempts, and continuing queued or input-waiting Runs from Durable Store state.
_Avoid_: Agent Reconstruction, Session resume, continuation revival

## State and events

**Runtime State**:
The authoritative durable state for Agent identity, Run scheduling, canonical history, execution checkpoints, Tool Calls, ownership, idempotency, and reliable event delivery.
_Avoid_: Model Context, Session, Memory

**Durable Run Event**:
An immutable replayable fact committed atomically with the Run aggregate change it describes. `phase_entered` records each Phase visit; `RunSnapshot.currentPhaseId` exposes the last entered Phase.
_Avoid_: Agent Input, Transient Run Event, command

**Transient Run Event**:
A lossy live observation such as a Message delta or transient Tool state update (e.g. progress). It is never authoritative for control flow or recovery.
_Avoid_: Durable Run Event, Canonical Message

**Run Metadata**:
Opaque immutable host correlation data stored with one Agent Run and echoed on its Durable Run Events and Tool Call contexts. Only host-started Control Phase Runs accept additional top-level metadata; their reserved `rowan` key records Rowan control state. Extensions cannot set Run metadata.
_Avoid_: Agent Metadata, business state, Outcome payload

**Event Consumer**:
A stable delivery identity that receives Durable Run Events serially within one
active delivery loop and owns an independent Consumer Checkpoint. Delivery is
at-least-once; an uncooperative callback may overlap a new owner after
takeover, so side effects use Event ID idempotency.
_Avoid_: Stream subscriber, Extension listener

**Consumer Checkpoint**:
The last contiguous Durable Run Event cursor successfully processed by one Event Consumer.
_Avoid_: Execution Checkpoint, global acknowledgement

**Event Cursor**:
An opaque Durable Store position used for snapshot-to-observation handoff and replay.
_Avoid_: Array index, timestamp, caller-computed sequence

## Tools

**Tool Capability**:
A Tool available in an Agent's Configuration Snapshot and current Model Context. Phase and Runtime policy may narrow it but cannot invent it.
_Avoid_: Prompt permission, Tool request

**Tool Call**:
A durable Runtime-controlled attempt to invoke one Tool Capability for one
Execution Attempt. Its Rowan ID is canonical and fences persistence and
external idempotency; a stored provider correlation maps both Tool-use and
Tool-result blocks only at the Model Context boundary.
_Avoid_: Shell command, Tool Event

**Tool Presentation**:
A pure description function executed across tool call states (`pending`, `in_progress`, progress reports via `reportProgress`, and `completed` / `failed`). Updates are merged via `mergeToolCall` (replacing specified fields, merging `_meta` per top-level key). Tool definition `_meta` is preserved untouched for hosts. Presentation failures fall back to default presentation without failing the tool call.
_Avoid_: Provider Activity, Tool Formatting Adapter, Imperative Presentation Hook

**Tool Progress**:
A structured progress report emitted by a running Tool via `context.reportProgress(progress: ToolProgress)`. It follows the standard MCP `notifications/progress` shape (`progress: number`, optional `total`, `message`, and `_meta`). Numbers must be finite; invalid shapes are dropped with a warning without failing the tool. Tool-private progress data lives under `_meta` keys, and continuous output must be reported cumulatively (e.g. a tail) because transient updates coalesce per `toolCallId`.
_Avoid_: Free-form progress JSON, uncoalesced stream deltas

**Tool Invocation Options**:
Per-call options (`ToolCallOptions`) provided when calling `ProviderCallContext.tools.call(name, args, options?)`. Rowan supports per-call cancellation via `signal` (settling only that tool call as failed without aborting the Run) and continuous execution observation via `onUpdate` (receiving the merged `ToolCall` on every state change: start, progress-driven `present` updates, and completion/failure; the raw `ToolProgress` is passed when triggered by a progress report).
_Avoid_: Run-level abort for single tool failure, polling tool state

**Indeterminate Tool Call**:
A Tool Call whose external effect may have happened but whose determinate result was not durably committed. It terminates the Run and is never retried automatically.
_Avoid_: Failed Tool Call, retryable error

**ADR-0020 Breaking Release Note**:
Unified resource loading, Phase binding, and the simplified 7-field `AgentConfig`
ship as a single breaking release. Existing Durable Stores are not migrated
in-place — open a fresh Store for this schema. Hosts own re-registering any
executable Tools, Phases, and Extensions on process restart.
