# Rowan Agent 0.48.0 - Direct SQLite Store, Flat Configuration & Unified `runtime.run()`

This release simplifies the durable runtime storage architecture and public API
by unifying store transition logic, storing SQLite state directly on canonical
`rowan:1` tables, flattening `AgentConfiguration`, and converging execution on
`runtime.run()`.

## Highlights

- **Shared `StoreKernel` & direct SQLite `rowan:1` backend**: extracted pure
  transition logic into a shared `StoreKernel` used by both `InMemoryStore` and
  `SqliteStore`. Removed the legacy `runtime_state` JSON blob mirror and
  in-memory cache from `SqliteStore` so reads and writes hit canonical `rowan:1`
  tables directly.
- **Atomic `createAgentWithConfiguration` & `resolveModelStream`**: agent
  creation and configuration snapshot storage commit atomically with digest-based
  deduplication in both `InMemoryConfigRepository` and `SqliteConfigRepository`.
  Added `resolveModelStream` on `AgentRuntimeOptions` so hosts can inject
  credentials and stream implementations per Run without embedding secrets in
  stored snapshots.
- **Flat `AgentConfiguration` & unified `load()` / `unload()`**: inline agents
  now declare `prompt`, `name`, `description`, `tools`, `skills`,
  `bundledSkills`, and `phases` directly at the top level of
  `AgentConfiguration`, while registered agents pass `definition`. Resource
  registration uses `runtime.load({ kind, sourceId, ... })` and
  `runtime.unload({ kind, sourceId })`.
- **Unified `runtime.run()` & `getRun()`**: durable Runs, Control Phase Runs,
  and ephemeral Runs all enter through `runtime.run(...)` and return an
  `AgentRun` handle. Look up existing Run handles with `runtime.getRun(runId)`
  and preview resolved configs with `runtime.resolveConfiguration(config)`.
- **Single canonical `Message` & flattened `ExecutionCheckpoint`**: removed
  duplicate `AgentMessage` shapes, flattened `ExecutionCheckpoint` (`version: 1`),
  and unified turn resolution into `ResolvedTurnPlan`.

## Packages

- `@rowan-agent/agent` 0.48.0
- `@rowan-agent/models` 0.18.0 (unchanged since v0.47.0)
