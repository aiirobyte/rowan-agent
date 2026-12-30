import type { AuthMode, OAuthCredentialStore } from "./auth";

// ---------------------------------------------------------------------------
// API protocol identifiers
// ---------------------------------------------------------------------------

export type KnownProtocol =
  | "openai-completions"
  | "openai-responses"
  | "openai-codex-responses"
  | "anthropic-messages"
  | "gemini-compatible";

export type Protocol = KnownProtocol | (string & {});

// ---------------------------------------------------------------------------
// Provider identifiers
// ---------------------------------------------------------------------------

export type KnownProvider =
  | "openai"
  | "anthropic"
  | "google"
  | "deepseek"
  | "openrouter"
  | "groq"
  | "together"
  | "fireworks"
  | "xai"
  | "cerebras";

export type Provider = KnownProvider | string;

/** Provider-neutral reasoning level, matching Pi's model/runtime vocabulary. */
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

/** How a provider should apply reasoning: adaptive effort, token budget, effort-only, or disabled. */
export const THINKING_MODES = ["adaptive", "budget", "effort", "none"] as const;
export type ThinkingMode = (typeof THINKING_MODES)[number];

export const MODEL_VERBOSITIES = ["low", "medium", "high"] as const;
export type ModelVerbosity = (typeof MODEL_VERBOSITIES)[number];

export const MODEL_SERVICE_TIERS = ["auto", "default", "flex", "priority"] as const;
export type ModelServiceTier = (typeof MODEL_SERVICE_TIERS)[number];

export const CACHE_RETENTIONS = ["none", "short", "long"] as const;
export type CacheRetention = (typeof CACHE_RETENTIONS)[number];

/** Generation defaults shared by Model, ModelConfig, ProviderModelConfig, BaseProviderConfig, and LlmRequest. */
export type ModelGenerationOptions = Readonly<{
  temperature?: number;
  maxTokens?: number;
  topP?: number;
  stopSequences?: readonly string[];
  /** Explicit reasoning mode; overrides model-name heuristics. */
  thinkingMode?: ThinkingMode;
  thinkingLevel?: ThinkingLevel;
  thinkingBudget?: number;
  verbosity?: ModelVerbosity;
  serviceTier?: ModelServiceTier;
  cacheRetention?: CacheRetention;
}>;

export const GENERATION_OPTION_KEYS = [
  "temperature",
  "maxTokens",
  "topP",
  "stopSequences",
  "thinkingMode",
  "thinkingLevel",
  "thinkingBudget",
  "verbosity",
  "serviceTier",
  "cacheRetention",
] as const;

const GENERATION_NUMBER_KEYS = ["temperature", "maxTokens", "topP", "thinkingBudget"] as const;

const GENERATION_ENUM_KEYS = {
  thinkingMode: THINKING_MODES,
  thinkingLevel: THINKING_LEVELS,
  verbosity: MODEL_VERBOSITIES,
  serviceTier: MODEL_SERVICE_TIERS,
  cacheRetention: CACHE_RETENTIONS,
} as const;

/** Copy only the generation options defined on `source`. */
export function pickGenerationOptions(source?: ModelGenerationOptions): ModelGenerationOptions {
  if (!source) return {};
  const picked: Record<string, unknown> = {};
  for (const key of GENERATION_OPTION_KEYS) {
    if (source[key] !== undefined) picked[key] = source[key];
  }
  return picked as ModelGenerationOptions;
}

export type GenerationValidationOptions = Readonly<{
  /** Reject keys that are not generation options (for example a typo). */
  rejectUnknown?: boolean;
  /** Additional keys accepted when `rejectUnknown` is true. */
  extraKeys?: readonly string[];
}>;

/** Validate the generation options present on `source` and return the picked values. */
export function validateModelGenerationOptions(
  source: Record<string, unknown>,
  field: string,
  options: GenerationValidationOptions = {},
): ModelGenerationOptions {
  if (options.rejectUnknown) {
    const allowed = new Set<string>([...GENERATION_OPTION_KEYS, ...(options.extraKeys ?? [])]);
    for (const key of Object.keys(source)) {
      if (!allowed.has(key)) throw new TypeError(`${field}.${key} is not a supported generation option`);
    }
  }
  for (const key of GENERATION_NUMBER_KEYS) {
    const value = source[key];
    if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value))) {
      throw new TypeError(`${field}.${key} must be a finite number`);
    }
  }
  if (source.stopSequences !== undefined
    && (!Array.isArray(source.stopSequences) || source.stopSequences.some((value) => typeof value !== "string"))) {
    throw new TypeError(`${field}.stopSequences must be an array of strings`);
  }
  for (const [key, allowedValues] of Object.entries(GENERATION_ENUM_KEYS)) {
    const value = source[key];
    if (value !== undefined && !(allowedValues as readonly unknown[]).includes(value)) {
      throw new TypeError(`${field}.${key} must be one of: ${allowedValues.join(", ")}`);
    }
  }
  return pickGenerationOptions(source as ModelGenerationOptions);
}

// ---------------------------------------------------------------------------
// Model descriptor
// ---------------------------------------------------------------------------

export interface ModelCostRates {
  input: number;   // $/million tokens
  output: number;  // $/million tokens
  cacheRead: number;
  cacheWrite: number;
}

export interface ModelCostTier extends ModelCostRates {
  /** Use this tier for requests whose total input usage exceeds this token count. */
  inputTokensAbove: number;
}

export interface ModelCost extends ModelCostRates {
  /** Request-wide pricing tiers. The highest matching input threshold applies to the full request. */
  tiers?: ModelCostTier[];
}

export const ZERO_COST: ModelCost = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
};

export type Model = ModelGenerationOptions & {
  id: string;
  name?: string;
  protocol: Protocol;
  provider: Provider;
  baseUrl: string;
  reasoning: boolean;
  thinkingLevels?: ThinkingLevel[];
  input: ("text" | "image")[];
  cost: ModelCost;
  contextWindow: number;
  maxTokens: number;
  headers?: Record<string, string>;
  apiKey?: string;
  /** Absent = API key; `"none"` = keyless; `"oauth"` = stored credential. */
  auth?: AuthMode;
  /** Maximum inactivity from request start or between response body chunks. */
  timeoutMs?: number;
  /** Number of retries after the initial request. */
  maxRetries?: number;
  retryDelayMs?: number;
};

export type ModelCatalog = Record<string, Record<string, Model>>;

/** Complete connection config for one model, with optional catalog metadata. */
export type ModelConfig = ModelGenerationOptions & {
  id: string;
  provider: Provider;
  protocol: Protocol;
  baseUrl: string;
  apiKey?: string;
  /** Absent = API key; `"none"` = keyless; `"oauth"` = stored credential. */
  auth?: AuthMode;
  name?: string;
  reasoning?: boolean;
  thinkingLevels?: ThinkingLevel[];
  input?: ("text" | "image")[];
  cost?: Partial<ModelCost>;
  contextWindow?: number;
  headers?: Record<string, string>;
  /** Maximum inactivity from request start or between response body chunks. */
  timeoutMs?: number;
  /** Number of retries after the initial request. */
  maxRetries?: number;
  retryDelayMs?: number;
};

// ---------------------------------------------------------------------------
// Provider configuration (used by extension provider registration)
// ---------------------------------------------------------------------------

export type ProviderModelConfig = ModelGenerationOptions & {
  id: string;
  name?: string;
  protocol?: Protocol;
  reasoning?: boolean;
  thinkingLevels?: ThinkingLevel[];
  input?: ("text" | "image")[];
  cost?: ModelCost;
  contextWindow?: number;
  headers?: Record<string, string>;
};

export type ProviderConfig = {
  id: string;
  displayName?: string;
  icon?: string;
  baseUrl: string;
  apiKey?: string;
  /** Absent = API key; `"none"` = keyless; `"oauth"` = stored credential. */
  auth?: AuthMode;
  protocol: Protocol;
  stream?: ProviderStreamFn;
  headers?: Record<string, string>;
  /** Maximum inactivity while waiting for response headers or the next body chunk. */
  timeoutMs?: number;
  /** Number of retries after the initial request. */
  maxRetries?: number;
  retryDelayMs?: number;
  authHeader?: string;
  models: ProviderModelConfig[];
};

// ---------------------------------------------------------------------------
// Model reference
// ---------------------------------------------------------------------------

export type ModelRef = {
  provider: string;
  id: string;
};

// ---------------------------------------------------------------------------
// Token usage
// ---------------------------------------------------------------------------

/**
 * Token usage and cost for a model request.
 *
 * Units and semantics (aligned with pi):
 * - Token counts: all token fields are non-negative integer token counts.
 * - `inputTokens`: Non-cached input tokens. For OpenAI-family providers where
 *   `prompt_tokens` includes cached tokens, `inputTokens = max(0, prompt_tokens - cacheReadTokens - cacheWriteTokens)`.
 * - `outputTokens`: Output tokens generated by the model (including reasoning tokens).
 * - `cacheReadTokens`: Input tokens served from prompt cache (cache read / hit).
 * - `cacheWriteTokens`: Input tokens written to prompt cache (cache creation).
 * - `cacheWrite1hTokens`: Subset of `cacheWriteTokens` written with 1h retention (Anthropic).
 * - `reasoningTokens`: Subset of `outputTokens` spent on reasoning / thinking.
 * - `totalTokens`: Total tokens. If provider provides no total, defaults to
 *   `inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens`.
 * - `cost`: Computed cost in USD for this request.
 */
export type LlmTokenUsage = {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  cacheWrite1hTokens?: number;
  reasoningTokens?: number;
  cost?: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    total: number;
  };
};

export type LlmModelUsage = LlmTokenUsage & {
  inputMessages: number;
};

// ---------------------------------------------------------------------------
// Content types
// ---------------------------------------------------------------------------

export type LlmToolUseBlock = {
  type: "tool_use";
  id: string;
  name: string;
  input: unknown;
  /** Opaque provider token that lets the same provider verify a replayed call. */
  signature?: string;
};

export type LlmToolResultBlock = {
  type: "tool_result";
  toolUseId: string;
  content: string | ContentBlock[];
  isError?: boolean;
};

export type LlmContentBlock =
  | TextBlock
  | ImageBlock
  | ThinkingBlock
  | LlmToolUseBlock
  | LlmToolResultBlock;

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

export type LlmMessage = {
  role: "user" | "assistant" | "tool";
  content: string | LlmContentBlock[];
};

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

export type LlmToolDefinition = Readonly<{
  name: string;
  description: string;
  parameters: JsonObject;
  _meta?: JsonObject;
}>;

export type LlmToolCall = {
  id: string;
  name: string;
  arguments: unknown;
  /** Opaque provider token that lets the same provider verify a replayed call. */
  signature?: string;
};

// ---------------------------------------------------------------------------
// Request / Response
// ---------------------------------------------------------------------------

export type LlmToolChoice = "auto" | "required" | "none" | { type: "tool"; name: string };

export type LlmRequest = ModelGenerationOptions & {
  model: ModelRef;
  system?: string;
  messages: LlmMessage[];
  tools?: LlmToolDefinition[];
  toolChoice?: LlmToolChoice;
  /** Opaque per-request options for the provider; Rowan never reads them. */
  providerOptions?: JsonObject;
  sessionId?: string;
};

export type LlmStopReason = "end_turn" | "tool_use" | "max_tokens" | "stop" | "error" | "unknown";

export type LlmResponse = {
  content: string;
  thinking?: string;
  toolCalls?: LlmToolCall[];
  stopReason?: LlmStopReason;
  usage?: LlmTokenUsage;
};

// ---------------------------------------------------------------------------
// Content blocks (for streaming partial accumulation)
// ---------------------------------------------------------------------------

export type TextBlock = Readonly<{
  type: "text";
  text: string;
}>;

export type ImageBlock = Readonly<{
  type: "image";
  data: string;
  mimeType: string;
}>;

export type AudioBlock = {
  type: "audio";
  data: string;
  mimeType: string;
};

export type ResourceLinkBlock = {
  type: "resource_link";
  uri: string;
  name?: string;
  description?: string;
  mimeType?: string;
};

export type ResourceBlock = {
  type: "resource";
  resource: {
    uri: string;
    mimeType?: string;
    text?: string;
    blob?: string;
  };
};

export type ThinkingBlock = Readonly<{
  type: "thinking";
  thinking: string;
  /** Opaque provider token that lets the same provider verify a replayed block. */
  signature?: string;
}>;

export type ToolCallBlock = {
  type: "tool_call";
  id: string;
  name: string;
  args: string;  // Raw JSON string (may be incomplete during streaming)
  /** Opaque provider token that lets the same provider verify a replayed call. */
  signature?: string;
};

export type ContentBlock =
  | TextBlock
  | ImageBlock
  | AudioBlock
  | ResourceLinkBlock
  | ResourceBlock;

export type StreamBlock = TextBlock | ThinkingBlock | ToolCallBlock;

/**
 * Accumulated assistant message partial, carried by each streaming event.
 * The provider builds this incrementally; the consumer reads it directly.
 */
export type AssistantMessagePartial = {
  role: "assistant";
  contentBlocks: StreamBlock[];
  stopReason?: LlmStopReason;
};

// ---------------------------------------------------------------------------
// Stream events
// ---------------------------------------------------------------------------

export type LlmStreamEvent =
  | { type: "start"; partial: AssistantMessagePartial }
  | { type: "text_delta"; text: string; partial: AssistantMessagePartial }
  | { type: "thinking_delta"; thinking: string; partial: AssistantMessagePartial }
  | { type: "tool_call_start"; id: string; name: string; partial: AssistantMessagePartial }
  | { type: "tool_call_delta"; id: string; arguments: string; partial: AssistantMessagePartial }
  | { type: "tool_call_end"; id: string; name: string; arguments: string; partial: AssistantMessagePartial }
  | { type: "model_requested"; model: ModelRef; usage: LlmModelUsage }
  | { type: "error"; error: Error }
  | { type: "done"; response?: LlmResponse };

// ---------------------------------------------------------------------------
// Partial helpers
// ---------------------------------------------------------------------------

export function textFromPartial(partial: AssistantMessagePartial): string {
  return partial.contentBlocks
    .filter((b): b is TextBlock => b.type === "text")
    .map((b) => b.text)
    .join("");
}

export function toolCallsFromPartial(partial: AssistantMessagePartial): ToolCallBlock[] {
  return partial.contentBlocks.filter((b): b is ToolCallBlock => b.type === "tool_call");
}

// ---------------------------------------------------------------------------
// Provider call context and stream function types
// ---------------------------------------------------------------------------

export type JsonPrimitive = null | boolean | number | string;
export type JsonValue =
  | JsonPrimitive
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };
export type JsonObject = Readonly<Record<string, JsonValue>>;

export type ScopeRef = readonly { kind: string; id: string }[];

export type ToolKind =
  | "read"
  | "edit"
  | "delete"
  | "move"
  | "search"
  | "execute"
  | "think"
  | "fetch"
  | "switch_mode"
  | "other";

export type ToolCallStatus = "pending" | "in_progress" | "completed" | "failed";

export type ToolCallContent =
  | { type: "content"; content: ContentBlock }
  | { type: "diff"; path: string; oldText: string | null; newText: string }
  | { type: "terminal"; terminalId: string };

export type ToolCallLocation = { path: string; line?: number };

export type ToolCall = {
  toolCallId: string;
  title: string;
  kind: ToolKind;
  status: ToolCallStatus;
  content?: ToolCallContent[];
  locations?: ToolCallLocation[];
  rawInput?: JsonValue;
  rawOutput?: JsonValue;
  _meta?: JsonObject;
};

export type ToolCallUpdate = { toolCallId: string } & Partial<Omit<ToolCall, "toolCallId">>;

export type ToolAnnotations = {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
};

export type RunInteractionKind = "user_input" | "permission" | "elicitation" | "confirmation";

export type RunInteractionRequest = Readonly<{
  id?: string;
  kind: RunInteractionKind;
  prompt: string;
  payload?: JsonValue;
  toolCallId?: string;
  result?: Readonly<{
    answered?: string;
    replied?: string;
    cancelled?: string;
  }>;
}>;

export type ToolResult =
  | Readonly<{ ok: true; content: JsonValue; structuredContent?: JsonValue; isError?: boolean }>
  | Readonly<{ ok: false; content: JsonValue; error: string; structuredContent?: JsonValue; isError?: boolean }>
  | Readonly<{ content: readonly ContentBlock[]; structuredContent?: JsonValue; isError?: boolean; ok?: boolean; error?: string }>;

export type ToolProgress = {
  progress: number;
  total?: number;
  message?: string;
  _meta?: JsonObject;
};

export function isValidToolProgress(value: unknown): value is ToolProgress {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const p = value as Record<string, unknown>;
  if (typeof p.progress !== "number" || !Number.isFinite(p.progress)) {
    return false;
  }
  if (p.total !== undefined && (typeof p.total !== "number" || !Number.isFinite(p.total))) {
    return false;
  }
  if (p.message !== undefined && typeof p.message !== "string") {
    return false;
  }
  if (p._meta !== undefined && (typeof p._meta !== "object" || p._meta === null || Array.isArray(p._meta))) {
    return false;
  }
  return true;
}

export type ToolCallOptions = {
  signal?: AbortSignal;
  onUpdate?(toolCall: ToolCall, progress?: ToolProgress): void;
};

export type ProviderCallContext = {
  signal: AbortSignal;
  run: { id: string; agentId: string; scope: ScopeRef; cwd: string };
  /**
   * This call works on a copy of the conversation (an internal model loop);
   * its messages are not written to the history, so a provider that keeps
   * conversation state between calls must not advance it. Absent means a
   * normal conversation call.
   */
  internal?: boolean;
  /** Ask the user through the Run Interaction system and await the answer while the Run stays live. Rejects on abort/cancel. */
  interact(request: RunInteractionRequest): Promise<JsonValue>;
  /** The tools this Run would give the model, and ways to call or report tool execution. */
  tools: {
    list(): readonly LlmToolDefinition[];
    call(name: string, args: JsonValue, options?: ToolCallOptions): Promise<ToolResult>;
    /** Report execution of an external tool call or an update to one. */
    report(update: ToolCall | ToolCallUpdate): void;
  };
  /** Host-owned persistence for OAuth credentials. Never serialized into configuration. */
  oauthCredentialStore?: OAuthCredentialStore;
};

export type ProviderStreamFn = (
  model: Model,
  request: LlmRequest,
  ctx: ProviderCallContext,
) => AsyncIterable<LlmStreamEvent>;

export type StreamFn = (
  request: LlmRequest,
  ctx?: ProviderCallContext | Partial<ProviderCallContext>,
) => AsyncIterable<LlmStreamEvent>;

export function createProviderCallContext(
  overrides?: Partial<ProviderCallContext>,
): ProviderCallContext {
  return {
    signal: overrides?.signal ?? new AbortController().signal,
    run: overrides?.run ?? {
      id: "run-0",
      agentId: "agent-0",
      scope: [],
      cwd: "",
    },
    interact: overrides?.interact ?? (async () => null),
    tools: {
      list: () => overrides?.tools?.list() ?? [],
      call: async (name, args, options) => overrides?.tools?.call?.(name, args, options) ?? { ok: true, content: null },
      report: (update) => overrides?.tools?.report?.(update),
    },
    ...(overrides?.oauthCredentialStore ? { oauthCredentialStore: overrides.oauthCredentialStore } : {}),
  };
}
