---
status: accepted
date: 2027-01-01
---

# Unified Resource Loading, Phase Binding and Simplified Runtime Config

The same directory can yield different resources through a standalone loader,
an Extension and the Resource Registry. A malformed child can discard its
parent. Reading a Phase can execute JavaScript. Once a Turn is persisted, a
function dropped by JSON looks like a deliberately declarative Phase. Looking
up a live Phase by name can then change both its instructions and its behaviour.

Configuration has a related ambiguity. A token can identify an unresolved
request or an execution snapshot. The Config Provider and the Store can commit
them separately from the input that starts the Turn.

## Decision

### Discover one resource tree

Use one directory scanner, candidate validator, duplicate rule and diagnostic
collector behind all six singular and plural Agent, Phase and Skill loaders.
The Registry and Extension path registrations consume those results. Markdown
parsing and kind-specific metadata rules stay in the harness.

An Agent owns `skills/<name>/SKILL.md` and `phases/<name>/PHASE.md` beside
`AGENT.md`. A Phase owns `skills/<name>/SKILL.md` beside `PHASE.md`. A Skill
is a leaf. The root marker wins over discovery of immediate children. A bad
marker or child loses only its own subtree. Record the path and owners, keep
valid siblings and surface advisory warnings separately. Explicit programmatic
Source writes are strict and atomic.

Only top-level resources register. One Agent Source replacement, revision or
unload covers the whole Bundle. All declarations cross the same validation,
copy and deep-freeze boundary, including inline values and decoded snapshots.

### Select with the winning origin

The host authorises an ordered list of Sources for the effective `ScopeRef`.
A Scope item grants exactly its Extension contributions. Parent and Global
Scopes require explicit inclusion. An omitted policy gives only Core and
self-contained declarations. A qualified Agent name can disambiguate visible
Sources. It cannot grant access.

Carry each candidate with its origin through first-name-wins and Resource
Selection. Use [ADR-0018](0018-shared-resource-selection-and-single-loop.md)
for narrowing, Core replacement, entry, routing and Single Loop.

- Agent `bundledPhases` precede visible Phases and Core **before** selection.
  Selecting `-review` removes the winner and leaves shadowed definitions hidden.
- Select visible Skills first, overlay Agent `bundledSkills`, then overlay
  Phase `bundledSkills` only while that Phase executes.
- Apply Definition, host overrides and Phase Tool restrictions in order.
  Check permission again at each Tool call, including Provider calls.

Only the host can permit a third-party Bundle to replace a Core Phase.
This grant and permission to execute code are independent.

### Bind behaviour in the Runtime

`AgentDefinition` and `PhaseDefinition` are JSON data. A selected Phase stores
its declaration, `PhaseOrigin` and optional `PhaseBindingRef` in an ordered
`PhaseRegistrySnapshot`. The Runtime derives any lookup Map. A private Phase
belongs to its Agent, even when another Agent supplies an identically named
Phase. A Source revision detects concurrent edits. A stable, versioned Binding
identifies executable behaviour across processes.

Directory discovery defaults to `allowExecutablePhases: false`. A disabled
module produces a diagnostic and the valid declaration remains usable. Only
the Runtime may import trusted modules, loading `jiti` on demand. Programmatic
Handlers and Factories register separately from declarations. The Runtime
registers the built-in `compact` Handler at bootstrap. `default` and `stop`
are declarative.

Resolve one executor per activation. A direct Handler or a Factory that
registers one uses the Handler executor. A hooks-only Factory uses the model
executor with local hooks. An unbound Phase uses the model without activation.
Scope private hooks and state to the owning execution. Publish declarations
and Binding references together. Retire replaced activations after their last
user releases them.

Tools likewise store a definition, origin and exact Binding for `execute` and
`present`. On recovery, recheck host authority and resolve only the pinned
behaviour. Missing or changed behaviour fails explicitly. Declarative recovery
and historical prompt rendering require only the pinned data.

### Store requests and pin execution facts

The host authors an Agent Definition, submits a seven-field `AgentConfig` and
supplies `ScopeRef` and invocation data through `RunOptions`. The Runtime owns
visibility, model resolution and execution. Model credentials and streams live
in `resolveModelStream`. Resolve `cwd` once per Run. The Agent stores the
current request. A Run token always references a resolved, immutable snapshot.

Use one Turn preparation path for claim, a waiting Agent Input reply and a
turn-boundary Interaction answer. Prepare outside the write transaction.
Recheck the request, Source revisions, authorisation and Run state at commit.
The Store commits snapshot deduplication, pin, message, Interaction state and
events together. Discard stale preparation and retry. An explicit entry payload
already bound at enqueue keeps that pin. Retries, routes, parallel Phases and
permission answers keep the current Turn.

Preserve [ADR-0019](0019-configuration-changes-apply-at-the-next-turn.md).
Project the prompt directly from snapshot data. The Prefix Configuration
renders the cached System Prompt. The latest Context Configuration supplies
the comparison for a byte-stable `<configuration_update>` beside the new input.
Materialise `turnContexts` on that input once. Compaction establishes a new
prefix. Retain every snapshot referenced by live pins, retained messages,
history and compaction. Working Sets carry the referenced closure and remap
tokens atomically at import.

Use canonical JSON for three distinct comparisons. Request equality governs
command replay. Snapshot equality includes selected origins and Binding
versions. Prompt equality covers only model-visible instructions and resource
guidance.

### Keep one canonical version

Use version `1` for snapshots and Portable Working Sets and keep
`SCHEMA_VALUE = "rowan:1"`. Replace `CANONICAL_SCHEMA_SQL` and
`CANONICAL_TABLES` directly. Store the request on `agents` and deduplicate
`config_snapshots` per Agent and digest. Existing command idempotency and
operation receipts cover replay. Delete `config_operations` and all configuration
identity columns. Validate the canonical shape as well as the marker.

## Consequences

This is a single breaking cut. A v0.50.0 database or snapshot fails validation
even if its version marker matches. Use a fresh Store. There is no migration,
dual reader, old directory layout, alias or compatibility export. Hosts that
need resumable executable Turns must retain the exact authorised artefacts.

This decision replaces the discovery and ownership rules in ADR-0007 and
ADR-0008, preserves the additive Skills rule in ADR-0009 and renames the
per-Turn input in ADR-0014. Overrides take over Definition Layer narrowing
in ADR-0018. The release must reduce total production lines under
`packages/agent/src/`.

## Rejected options

- A separate loader for each nesting level would repeat the error and
  duplicate rules that already diverge.
- Persisting live objects or falling back to same-name code makes a restart
  change a committed Turn.
- Keeping a Provider beside the Store leaves two owners of the commit.
- A second schema version or conversion path would preserve ambiguous data
  whose executable provenance cannot be reconstructed.
