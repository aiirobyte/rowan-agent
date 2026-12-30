# Rowan Agent 0.48.1 - Rehydrate Snapshot Functions After Restart

This patch fixes a cold-restart regression where JSON-deserialized
`ConfigurationSnapshot` objects loaded from `SqliteStore` lost non-serializable
`tool.execute` and `phase.run` functions.

## Fix

- Rehydrate missing `tool.execute` and `phase.run` functions from
  `registry.resolveView(snapshot.resourceView)` in
  `resolveConfigurationSnapshot`, preferring the pinned `sourceId` in
  `snapshot.resources.refs` while preserving tool/phase order, `core` flags, and
  all snapshot metadata.
- Return live snapshots (and snapshots without missing functions) unchanged by
  reference (`===`).
- Route ephemeral runs in `startEphemeralRun` through
  `resolveConfigurationSnapshot` so deserialized snapshots are rehydrated there
  as well.

## Packages

- `@rowan-agent/agent` 0.48.1
- `@rowan-agent/models` 0.18.0 (unchanged since v0.47.0)
