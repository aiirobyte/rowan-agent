# PRD: Unified Resource Loading, Phase Binding and Simplified Runtime Config

Status: ready-for-agent

## Problem Statement

A host importing one Agent has to coordinate multiple resource trees, decide
which loader failure to catch and risk running a Phase module during preview.
A private Phase called `review` can collide with another Agent's Handler.
A restart can replace a pinned declaration with today's same-name resource.

The host also has to understand configuration identities, Providers, Source
ordering, snapshots and streams to start a Run. This makes it possible to
persist credentials, resolve a different Scope on recovery or commit an input
without its intended configuration.

## Solution

Load an Agent as one Bundle. Report every rejected child at its own path.
Keep declarations portable and resolve approved behaviour only for execution.
Give hosts one request shape and retain control over Scope, resource visibility,
model access and Tool permission. Let the Store own the request, the Turn
snapshot and the atomic transition between them.

[ADR-0020](../adr/0020-unified-resource-loading-phase-binding-and-simplified-runtime-config.md)
records the decision. [Issue 0015](../issues/0015-unified-resource-loading-phase-binding-and-simplified-runtime-config-slices.md)
defines the contracts and four implementation slices.

## User Stories

1. As an author, I can preview one directory or a collection without running JavaScript.
2. As a host, I can show a broken Skill's path and still offer its valid Agent, Phase and siblings.
3. As an author, I can ship private Skills and Phases with one Agent and control its entry and routes.
4. As a host, I can allow declarative imports, Core replacements and executable modules independently.
5. As a user, I can run two Agents with different private `review` behaviour concurrently.
6. As an Extension author, I can register a Handler, a Factory or a declarative Phase through one registration API.
7. As a host, I can use the same config for a prompt, a named Agent or an authorised Source-qualified Agent.
8. As a host, I can grant Project and Global resources independently and revoke execution access after a restart.
9. As a user, I can change model or Tools while a Turn runs and see the change at the next input.
10. As a host, I can attach fresh information to one message without invalidating the cached prefix.
11. As an operator, I can retry a command, reopen a Store or transfer a Working Set without changing committed instructions or replaying side effects.
12. As a maintainer, I can verify the public API, storage shape and production line reduction independently.

## Implementation Decisions

### Discovery and diagnostics

All six loaders return ordered `values`, `skipped` and `warnings`. Singular
loaders yield zero or one. Plural loaders accept a marker, a marked root or
one level of candidate directories. A marked root is one Bundle even when
invalid. Missing optional containers are normal. Ignore unrelated host trees.

```text
writer/
  AGENT.md
  skills/tone/SKILL.md
  phases/review/
    PHASE.md
    index.ts
    skills/accuracy/SKILL.md
```

A broken `accuracy` leaves `review` available. A broken `review` drops its
whole subtree and leaves `writer` and `tone` available. Flat Phase Skills,
wrong markers and deeper nesting yield diagnostics. Only `writer` appears in
the Agent Source's registration result. Discovery keeps the first valid
same-name sibling in stable path order. Invalid explicit values or conflicts
reject the entire Source write. A missing requested directory replaces its
Source with an empty one and reports the missing path.

### Composition and execution

Use the existing Resource Selection rule for omission, empty lists, Core,
inclusion, exclusion, missing names and parent narrowing. Resolve duplicate
names before narrowing. With private and Project versions of `review`,
`-review` removes both opportunities to run it. A removed Tool stays removed
through Provider assembly, Phase execution and retry.

A private Phase competes for selection and entry. A private Skill overlays
selected Skills. Agent Skills span the Agent and Phase Skills span that Phase.
Carry the winning origin through both operations. Preserve the Single Loop,
Phase-less entry, route threshold, reserved controls, payload checks and
Control Phase Runs.

Untrusted imports skip executable files with `executable_disabled`. Only the
host can opt a Source into execution. A separate Core override policy protects
control flow even for Markdown-only Bundles. Direct Handlers, Factories with a
Handler, hooks-only Factories, ordinary model Phases and built-in `compact`
share one dispatch path. Failed activation rolls back local contributions.
Source replacement cannot disrupt a running attempt.

A restart uses the exact pinned instructions, schema, model and private
resources. Reauthorise behaviour by origin and version. Missing code fails
explicitly. A declarative Phase remains usable after its directory disappears.
Historical prompt projection never imports code.

### Host configuration and Scope

```ts
const runtime = await AgentRuntime.init({
  store,
  bootstrap,
  resources: ({ scope, agentMetadata }) => {
    authorize(scope, agentMetadata);
    return [{ sourceId: "gallery", kinds: ["agent"] }, scope];
  },
  resolveModelStream,
});

const agentId = await runtime.createAgent({
  definition: { sourceId: "gallery", name: "writer" },
  model: "openai/gpt-4o",
  overrides: { tools: ["-bash"], phases: { entry: "review" } },
});

await runtime.run(agentId, "Review the draft.", {
  idempotencyKey: "draft-17",
  scope: [{ kind: "project", id: "book" }],
  cwd: projectRoot,
  turnContexts: [{ name: "draft", value: 17 }],
});
```

The seven request fields are `definition`, `model`, `generation`, `contexts`,
`turnContexts`, `maxAttempts` and `overrides`. The host supplies the resource
policy at Runtime initialisation. A Definition cannot add Sources. The policy
sees the Agent, metadata and effective Scope. Scope keys preserve segment
order and delimiters. Global and ancestor Extension Sources require explicit
grants. The active conversation keeps one authorised Scope. A different Scope
requires an isolated Model Context.

Choose the first available model declaration in Phase, request, Definition,
Runtime-default order. Missing or denied models fail preparation. Resolve the
actual stream for each effective model. Persist only the authorised ModelRef
and safe generation data. User input overrides generation defaults for that
Turn. Every execution surface sees the same authorised Run directory.

### Turn and cache semantics

| Operation | Required outcome |
| --- | --- |
| First ordinary claim | Use the latest request and visible resources. Commit one message and pin together. |
| Explicit payload validated before queueing | Preserve its selected entry, defaults and pin through claim. |
| Waiting Agent Input or boundary answer | Prepare from the current request. Failure leaves the input open and the previous pin intact. |
| Model retry, Tool permission, route, parallel Phase or resume | Reuse the pin. Recheck live authority before executing. |
| Control Run without input | Pin execution without adding a Turn message or notice. |
| Ephemeral Run | Apply the same preparation and execution rules without durable writes. |

`contexts` supply selectable stable instructions. `turnContexts` supply
message-local data. An invocation list replaces the configured list for that
input, including an explicit empty list. A later input uses fresh defaults.
Preserve the committed bytes on replay.

With prefix A followed by configurations B and C, the System Prompt still
uses A and the third Turn announces B to C. A model, generation, Binding-only
or Turn Context change produces no notice. Keep removed Tool definitions in
prefix order until compaction and reject their calls. Route from the current
selection. If the waiting Phase disappears, discard its continuation and
resolve entry again.

### Durability and release

One Store transaction owns each configuration update or Turn commit.
Equivalent snapshots deduplicate per Agent. Concurrent changes invalidate
stale preparation. Garbage collection follows every retained configuration
reference. Working Set export includes the snapshots needed by retained
history. Import validates and remaps them before publishing the Agent.

Keep the canonical SQLite marker `rowan:1` and snapshot and Working Set
version `1`. Store the current request directly on the Agent. Remove
configuration identity, Provider adapters and the separate configuration
operation table. Reject legacy schema and payload shapes. Ship a single
breaking surface with browser-safe authoring, disjoint Runtime exports, an
updated CLI and examples, and fewer production lines under `packages/agent/src/`.

## Testing Decisions

- Exercise the six loaders and Registry with the same temporary trees. Assert ordered values, full diagnostic provenance and zero module side effects.
- Run scripted model and Handler scenarios through the public Runtime. Assert Tool visibility, private hook isolation, cancellation, disposal and recovery by exact Binding.
- Run the same command, concurrency, failure-injection, retention and import cases against both Stores. Reopen SQLite in a fresh Runtime with changed Sources.
- Compare actual Provider requests, canonical records and notice bytes across all Turn boundaries and compaction. Include a stream resolver that remaps a Phase model.
- Verify the CLI through its normal entry, the package declarations and browser bundle, the full suite, production line delta and independent entropy audit.

## Out of Scope

Host-specific Project hierarchies, credential storage, arbitrary nested
resources, a plugin framework, old API aliases, legacy Store readers and
schema or snapshot upgrade tooling.

## Further Notes

Follow [ADR-0018](../adr/0018-shared-resource-selection-and-single-loop.md)
and [ADR-0019](../adr/0019-configuration-changes-apply-at-the-next-turn.md)
for selection and prompt-cache behaviour. The four slices form one release.
