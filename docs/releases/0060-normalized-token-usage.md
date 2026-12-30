# Rowan Agent 0.46.0 - Normalized token usage accounting

`@rowan-agent/models` normalizes token usage consistently across OpenAI,
Anthropic, and Gemini providers and exports canonical helpers for downstream
hosts.

- **Proxy-safe OpenAI normalization**: `normalizeUsage` reconciles
  `input_tokens`/`prompt_tokens`, cache read/write aliases
  (`cache_read_input_tokens`, `cache_creation_input_tokens`), and disjoint or
  nested `reasoning_tokens` against `total_tokens`, rejecting negative or
  fractional token counts.
- **Anthropic empty-stream & 1h cache handling**: streams that emit no usage
  events omit `usage` instead of fabricating zero totals, and 1h ephemeral cache
  writes are clamped/lifted cleanly against `cacheWriteTokens`.
- **Gemini tool prompt accounting**: `toolUsePromptTokenCount` is included in
  normalized input tokens.
- **Canonical usage helpers**: `@rowan-agent/models` exports `totalTokenCount`
  and `addTokenUsage` (with unknown-cost propagation so mixing priced and
  unpriced contributions never presents a partial sum as a total).

## Packages

- `@rowan-agent/agent` 0.46.0
- `@rowan-agent/models` 0.17.0
