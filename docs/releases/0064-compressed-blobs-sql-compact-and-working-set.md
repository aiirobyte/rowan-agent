# Rowan Agent 0.49.0 - Compressed Blobs, SQL-Native Compact & Working-Set Handoff

This release shrinks persistent storage and memory usage across SQLite-backed
runtimes while adding a portable working-set export/hydrate protocol for
multi-device and stateless cloud handoff.

## Highlights

- **Content-addressed compressed blobs (`blobs` / `blob_refs`)**: Payloads over
  2 KiB are deduplicated and stored compressed (zstd/gzip/identity adapter with
  explicit per-row `codec`).
- **Reference-based `run_events` & compact `config_snapshots`**: Event rows
  reference stored messages instead of duplicating full message payloads,
  `session.jsonl` archiving defaults to off (with bounded tail retention when
  enabled), and `liveSnapshots` is bounded to non-serializable `stream`
  callbacks.
- **SQL-native batched `compact()`**: Deletes `listAllMessages()` and
  `listAllToolCalls()` heap scans from `StoreRepository`; prunes eligible events,
  invalidated runs, orphan `operation_receipts`, orphan `config_snapshots`, and
  unreferenced `blobs` in 1,000-row transactions with `PRAGMA auto_vacuum = INCREMENTAL`
  enabled at database creation and `incremental_vacuum` + `wal_checkpoint(PASSIVE)`
  after compaction. Supports `pruneConsumedEvents` and `pruneOrphanSnapshots`.
- **SQL-native keyset pagination & bounded reads**: Pushes `listAgents`,
  `listRuns`, and `listEvents` limits/cursors into SQL, adds
  `returnsFreshObjects` to skip redundant `structuredClone()` on SQLite reads,
  and bounds post-compaction reads via `listMessagesForAgentAfterCompaction`
  (covering both `messages` and `history_seeds`).
- **Portable working-set handoff**: Adds `AgentRuntime.exportWorkingSet()` and
  `AgentRuntime.hydrateWorkingSet()` with `WorkingSetAnchor`,
  `PortableWorkingSet`, strict `configDigest` / `workingSetDigest` / anchor
  validation, stripped `cwd` / `stream`, and atomic compaction restoration
  (omitting dangling source `coveredThrough` references).

## Packages

- `@rowan-agent/agent` 0.49.0
- `@rowan-agent/models` 0.18.0 (unchanged since v0.47.0)
