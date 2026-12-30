import type {
  LlmModelUsage,
  LlmRequest,
  LlmTokenUsage,
  Model,
  ModelCost,
  ModelGenerationOptions,
  ThinkingLevel,
} from "../protocol";
import { pickGenerationOptions } from "../protocol";
import type { AuthMode, OAuthFlow } from "../auth";
import { parseAuthMode } from "../auth";

// ---------------------------------------------------------------------------
// Error
// ---------------------------------------------------------------------------

export class ProviderError extends Error {
  readonly code: string;
  readonly status?: number;
  readonly retryable: boolean;
  readonly details?: Record<string, unknown>;

  constructor(input: {
    code: string;
    message: string;
    status?: number;
    retryable?: boolean;
    details?: Record<string, unknown>;
  }) {
    super(input.message);
    this.name = "ProviderError";
    this.code = input.code;
    this.status = input.status;
    this.retryable = input.retryable ?? false;
    this.details = input.details;
  }
}

export class OAuthSignInRequiredError extends ProviderError {
  constructor(providerId: string, flow?: OAuthFlow) {
    super({
      code: "sign_in_required",
      message: flow
        ? `Sign in is required for provider "${providerId}" (${flow}).`
        : `Sign in is required for provider "${providerId}".`,
      details: { providerId, ...(flow ? { flow } : {}) },
    });
    this.name = "OAuthSignInRequiredError";
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export function defaultEnv(): Record<string, string | undefined> {
  return process.env as Record<string, string | undefined>;
}

export function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "");
}

export function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

export function requireValue(name: string, value: string | undefined, hint: string): string {
  const normalized = nonEmpty(value);
  if (!normalized) {
    throw new ProviderError({
      code: "missing_config",
      message: `Missing ${name}: ${hint}.`,
    });
  }
  return normalized;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The failure a provider or gateway reports inside a 200 response body or
 * stream: `{ error }` (OpenAI-compatible gateways, Anthropic `error` events,
 * Responses `error` events) or a Responses `response.failed` event.
 */
export function payloadError(payload: unknown): ProviderError | undefined {
  if (!isRecord(payload)) return undefined;
  const failed = payload.type === "response.failed" && isRecord(payload.response)
    ? payload.response.error ?? { message: "The response failed." }
    : undefined;
  const error = failed ?? payload.error ?? (payload.type === "error" ? payload : undefined);
  if (error === undefined || error === null) return undefined;
  const message = typeof error === "string"
    ? error
    : isRecord(error) && typeof error.message === "string" && error.message
      ? error.message
      : "Provider reported an error.";
  return new ProviderError({
    code: "stream_error",
    message,
    ...(isRecord(error) ? { details: { code: error.code, type: error.type } } : {}),
  });
}

export function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function asNonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

export function asTrimmedString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

export function truncateString(value: string, maxLength = 4_000): string {
  return value.length > maxLength ? `${value.slice(0, maxLength)}...` : value;
}

// ---------------------------------------------------------------------------
// Usage normalization
// ---------------------------------------------------------------------------

export type RawUsage = {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  input_tokens?: number;
  output_tokens?: number;
  cached_tokens?: number;
  prompt_cache_hit_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  reasoning_tokens?: number;
  prompt_tokens_details?: {
    cached_tokens?: number;
    cache_write_tokens?: number;
  } | null;
  input_tokens_details?: {
    cached_tokens?: number;
    cache_write_tokens?: number;
  } | null;
  completion_tokens_details?: {
    reasoning_tokens?: number;
  } | null;
  output_tokens_details?: {
    reasoning_tokens?: number;
  } | null;
};

export function normalizeUsage(usage: RawUsage | undefined): LlmTokenUsage | undefined {
  if (!usage) return undefined;

  const rawInput = asNonNegativeInt(usage.prompt_tokens) ?? asNonNegativeInt(usage.input_tokens);
  const rawOutput = asNonNegativeInt(usage.completion_tokens) ?? asNonNegativeInt(usage.output_tokens);

  const cacheReadTokens = asNonNegativeInt(
    usage.prompt_tokens_details?.cached_tokens
      ?? usage.input_tokens_details?.cached_tokens
      ?? usage.prompt_cache_hit_tokens
      ?? usage.cache_read_input_tokens
      ?? usage.cached_tokens,
  ) ?? 0;

  const cacheWriteTokens = asNonNegativeInt(
    usage.prompt_tokens_details?.cache_write_tokens
      ?? usage.input_tokens_details?.cache_write_tokens
      ?? usage.cache_creation_input_tokens,
  ) ?? 0;

  const reasoningTokens = asNonNegativeInt(
    usage.completion_tokens_details?.reasoning_tokens
      ?? usage.output_tokens_details?.reasoning_tokens
      ?? usage.reasoning_tokens,
  );

  const reportedTotal = asNonNegativeInt(usage.total_tokens);
  const cachedTotal = cacheReadTokens + cacheWriteTokens;

  let inputTokens = rawInput !== undefined
    ? Math.max(0, rawInput - cachedTotal)
    : undefined;
  let outputTokens = rawOutput !== undefined
    ? (reasoningTokens !== undefined && reasoningTokens > rawOutput ? rawOutput + reasoningTokens : rawOutput)
    : reasoningTokens;

  // When total_tokens is provided, reconcile whether rawInput already excluded
  // cache tokens (some proxies) and whether reasoning_tokens was disjoint from
  // completion_tokens/output_tokens.
  if (reportedTotal !== undefined && rawInput !== undefined) {
    const out = rawOutput ?? 0;
    const reason = reasoningTokens ?? 0;
    const candidates: Array<{ input: number; output: number; ok: boolean }> = [
      // OpenAI native: prompt_tokens includes cache, completion_tokens includes reasoning.
      { input: rawInput - cachedTotal, output: out, ok: rawInput >= cachedTotal && reason <= out },
      // Fresh input (proxy already subtracted cache), output includes reasoning.
      { input: rawInput, output: out, ok: cachedTotal > 0 && reason <= out },
      // Prompt includes cache, reasoning is disjoint from output.
      { input: rawInput - cachedTotal, output: out + reason, ok: rawInput >= cachedTotal && reason > 0 },
      // Fresh input, reasoning is disjoint from output.
      { input: rawInput, output: out + reason, ok: cachedTotal > 0 && reason > 0 },
    ];
    const matched = candidates.find(
      (candidate) => candidate.ok && candidate.input + cachedTotal + candidate.output === reportedTotal,
    );
    if (matched) {
      inputTokens = matched.input;
      outputTokens = rawOutput !== undefined || reason > 0 ? matched.output : undefined;
    }
  }

  const totalTokens = reportedTotal
    ?? (inputTokens !== undefined || outputTokens !== undefined || cacheReadTokens > 0 || cacheWriteTokens > 0
      ? (inputTokens ?? 0) + (outputTokens ?? 0) + cacheReadTokens + cacheWriteTokens
      : undefined);

  if (
    inputTokens === undefined
    && outputTokens === undefined
    && totalTokens === undefined
    && cacheReadTokens === 0
    && cacheWriteTokens === 0
    && reasoningTokens === undefined
  ) {
    return undefined;
  }

  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(cacheReadTokens ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens ? { cacheWriteTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
  };
}

export function summarizeRequestUsage(request: LlmRequest): Pick<LlmModelUsage, "inputMessages"> {
  return { inputMessages: request.messages.length + (request.system ? 1 : 0) };
}

// ---------------------------------------------------------------------------
// Config types
// ---------------------------------------------------------------------------

/** Recover valid JSON from possibly-malformed model tool output. */
export function sanitizeToolInput(input: unknown): unknown {
  if (typeof input !== "string") return input;
  try { return JSON.parse(input); } catch { return input; }
}

export type ProviderFetch = (
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
) => ReturnType<typeof fetch>;

export type BaseProviderConfig = ModelGenerationOptions & {
  baseUrl: string;
  apiKey?: string;
  auth?: AuthMode;
  providerId?: string;
  model: string;
  cost?: ModelCost;
  headers?: Record<string, string>;
  /** Maximum idle gap while waiting for response headers or body bytes. */
  timeoutMs?: number;
  /** Number of retry attempts after the initial request. */
  maxRetries?: number;
  retryDelayMs?: number;
  fetch?: ProviderFetch;
};

export type BaseProviderConfigInput = Partial<BaseProviderConfig>;

export function resolveBaseProviderConfig(
  input: BaseProviderConfigInput,
  defaultBaseUrl: string,
): BaseProviderConfig {
  let auth: AuthMode | undefined;
  try {
    auth = parseAuthMode(input.auth);
  } catch (error) {
    throw new ProviderError({
      code: "invalid_config",
      message: error instanceof Error ? error.message : "Invalid auth mode.",
      details: { field: "auth" },
    });
  }
  const apiKey = auth === undefined
    ? requireValue(
        "API key",
        input.apiKey,
        "model.apiKey is required (set apiKey in config.yaml or pass --api-key)",
      )
    : nonEmpty(input.apiKey);
  return {
    baseUrl: normalizeBaseUrl(nonEmpty(input.baseUrl) ?? defaultBaseUrl),
    ...(apiKey ? { apiKey } : {}),
    ...(auth ? { auth } : {}),
    ...(nonEmpty(input.providerId) ? { providerId: nonEmpty(input.providerId) } : {}),
    model: requireValue("model", input.model, "model.id is required"),
    ...(input.cost !== undefined ? { cost: input.cost } : {}),
    ...pickGenerationOptions(input),
    ...(input.stopSequences !== undefined ? { stopSequences: [...input.stopSequences] } : {}),
    ...(input.headers ? { headers: { ...input.headers } } : {}),
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    ...(input.maxRetries !== undefined ? { maxRetries: input.maxRetries } : {}),
    ...(input.retryDelayMs !== undefined ? { retryDelayMs: input.retryDelayMs } : {}),
    ...(input.fetch ? { fetch: input.fetch } : {}),
  };
}

/** Build provider config from a Model descriptor, including generation defaults. */
export function providerConfigFromModel(model: Model): BaseProviderConfigInput {
  return {
    baseUrl: model.baseUrl,
    model: model.id,
    ...(model.apiKey !== undefined ? { apiKey: model.apiKey } : {}),
    ...(model.auth !== undefined ? { auth: model.auth } : {}),
    providerId: model.provider,
    cost: model.cost,
    ...pickGenerationOptions(model),
    ...(model.headers !== undefined ? { headers: model.headers } : {}),
    ...(model.timeoutMs !== undefined ? { timeoutMs: model.timeoutMs } : {}),
    ...(model.maxRetries !== undefined ? { maxRetries: model.maxRetries } : {}),
    ...(model.retryDelayMs !== undefined ? { retryDelayMs: model.retryDelayMs } : {}),
  };
}

/** OpenAI reasoning effort: `none`, `minimal`, `low`, `medium`, `high`, `xhigh`. */
export function openAIReasoningEffort(level: Exclude<ThinkingLevel, "off">): string {
  return level === "max" ? "xhigh" : level;
}
