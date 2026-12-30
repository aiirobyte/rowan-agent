# Rowan Agent 0.47.0 - Lightweight Runtime, Modern Models & Normalized Agent Configuration

This release splits the static model catalog out of the core `@rowan-agent/models`
entry, refreshes model coverage and generation options across all built-in
providers, simplifies `AgentConfiguration`, and introduces `AgentRuntime.runOnce`
alongside a decomposed runtime core.

## Highlights

- **Optional static catalog (`@rowan-agent/models/catalog`)**: `MODELS`,
  `findCatalogModel`, and `resolveCatalogCost` moved to `@rowan-agent/models/catalog`.
  The core `@rowan-agent/models` entry and `@rowan-agent/agent/runtime` no longer
  eagerly load the 1,400+ model table (core bundle shrinks by ~76%; the runtime
  lazy-loads the catalog only on the fallback non-custom-stream path).
- **Updated catalog & modern generation options**: refreshed the static catalog
  to `@earendil-works/pi-ai@1.12.0` (37 providers, 1,422 models, including 25
  Google/Gemini models mapped to `gemini-compatible`), updated `CODEX_CLI_VERSION`
  to `0.180.0`, and unified `ModelGenerationOptions` (`temperature`, `maxTokens`,
  `topP`, `stopSequences`, `thinkingLevel`, `thinkingMode`, `thinkingBudget`,
  `verbosity`, `serviceTier`, `cacheRetention`) across Anthropic, OpenAI
  Responses / Codex, OpenAI Completions, and Gemini.
- **Simplified `AgentConfiguration` & `ConfigProvider.delete`**:
  - First-class `generation?: AgentGenerationOptions` flows end-to-end into
    `LlmRequest` with per-turn `UserInput` overrides.
  - `definition` accepts `{ inline: InlineAgentDefinition }` without requiring
    `loadAgents()`.
  - `resourceView` and `identity` are optional (`auto:<sha256>` derived from
    normalized config).
  - Optional `ConfigProvider.delete({ agentId, signal })` cleans up stored
    configurations automatically during `deleteAgent()`.
- **Lightweight `AgentRuntime.runOnce` & modular runtime**:
  - `runtime.runOnce(config, input, options?)` runs an ephemeral single-turn
    execution on the shared `AgentRuntime` (sharing extensions, registered model
    providers, hooks, and tools) with zero Durable Store writes, bounded
    `timeoutMs`/`signal`, optional caller `agentId`, and aggregated `usage`.
  - Decomposed `durable-runtime.ts` (3,166 → 987 lines) into focused internal
    modules (`run-executor.ts`, `durable-tool-executor.ts`, `live-interactions.ts`,
    `delegation.ts`, `model-stream.ts`).

## Packages

- `@rowan-agent/agent` 0.47.0
- `@rowan-agent/models` 0.18.0
