import type {
  LlmContentBlock,
  LlmMessage,
  LlmRequest,
  LlmStopReason,
  LlmStreamEvent,
  LlmTokenUsage,
  LlmToolChoice,
  LlmToolDefinition,
  ProviderCallContext,
  ProviderStreamFn,
  StreamFn,
  AssistantMessagePartial,
  ThinkingLevel,
  Model,
  ModelServiceTier,
} from "../protocol";
import { createProviderCallContext, ZERO_COST } from "../protocol";
import { calculateCost, totalTokenCount } from "../models";
import { ContentBlockAccumulator, contentBlocksResponse } from "../content-blocks";
import { streamProviderRequest } from "./http";
import { anthropicRequestAuth } from "./request-auth";
import type { OAuthRequestAuth } from "../oauth/credential";
import {
  type BaseProviderConfig,
  asNonNegativeInt,
  normalizeBaseUrl,
  payloadError,
  providerConfigFromModel,
  resolveBaseProviderConfig,
} from "./shared";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export type AnthropicConfig = BaseProviderConfig & {
  thinking?: { budgetTokens: number };
};

export type ResolveAnthropicConfigInput = Partial<AnthropicConfig>;

const DEFAULT_MAX_TOKENS = 8192;
const DEFAULT_THINKING_BUDGETS: Record<Exclude<ThinkingLevel, "off">, number> = {
  minimal: 1024,
  low: 2048,
  medium: 8192,
  high: 16384,
  xhigh: 16384,
  max: 16384,
};
const EFFORTS: Record<Exclude<ThinkingLevel, "off">, "low" | "medium" | "high" | "xhigh" | "max"> = {
  minimal: "low",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
};

/** Redacted thinking travels in the portable signature slot with this prefix. */
const REDACTED_PREFIX = "anthropic-redacted:";

/**
 * Claude 4.6 and later default to adaptive thinking plus `output_config.effort`;
 * `budget_tokens` is rejected from 4.7 on. Explicit `thinkingMode: "budget"` is
 * a host-requested override that keeps the budget form, which
 * Anthropic-compatible gateways also accept.
 */
function usesAdaptiveThinking(model: string): boolean {
  return /claude-(?:opus|sonnet)-4-(?:[6-9]|\d{2})|claude-(?:opus|sonnet|fable|mythos)-[5-9]/.test(model);
}

function clampThinkingBudget(budget: number, maxTokens: number): number | undefined {
  if (budget < 1024) return undefined;
  const available = Math.max(0, maxTokens - 1024);
  if (available < 1024) return undefined;
  return Math.min(Math.floor(budget), available);
}

function thinkingBudgetForLevel(level: ThinkingLevel, maxTokens: number): number | undefined {
  if (level === "off") return undefined;
  return clampThinkingBudget(DEFAULT_THINKING_BUDGETS[level], maxTokens);
}

function anthropicServiceTier(serviceTier: ModelServiceTier | undefined): "auto" | "standard_only" | undefined {
  switch (serviceTier) {
    case "auto":
    case "priority":
      return "auto";
    case "default":
      return "standard_only";
    case "flex":
      return undefined;
  }
}

type ThinkingRequest =
  | { type: "adaptive"; effort: "low" | "medium" | "high" | "xhigh" | "max" }
  | { type: "enabled"; budgetTokens: number };

function resolveThinking(config: AnthropicConfig, request: LlmRequest, maxTokens: number): ThinkingRequest | undefined {
  const mode = request.thinkingMode ?? config.thinkingMode;
  const level = request.thinkingLevel ?? (config.thinking ? undefined : config.thinkingLevel);
  if (mode === "none" || level === "off") return undefined;

  const explicitBudget = request.thinkingBudget ?? config.thinkingBudget;
  const adaptive = mode === "adaptive"
    || mode === "effort"
    || (mode === undefined && usesAdaptiveThinking(config.model));

  if (mode === "budget" || (mode === undefined && !adaptive && (level !== undefined || explicitBudget !== undefined))) {
    const budgetTokens = explicitBudget !== undefined
      ? clampThinkingBudget(explicitBudget, maxTokens)
      : level !== undefined
        ? thinkingBudgetForLevel(level, maxTokens)
        : config.thinking
          ? clampThinkingBudget(config.thinking.budgetTokens, maxTokens)
          : undefined;
    return budgetTokens === undefined ? undefined : { type: "enabled", budgetTokens };
  }

  if (adaptive) {
    return { type: "adaptive", effort: level !== undefined ? EFFORTS[level] : "high" };
  }

  if (!config.thinking) return undefined;
  const budgetTokens = clampThinkingBudget(config.thinking.budgetTokens, maxTokens);
  return budgetTokens === undefined ? undefined : { type: "enabled", budgetTokens };
}

export function resolveAnthropicConfig(input: ResolveAnthropicConfigInput = {}): AnthropicConfig {
  return {
    ...resolveBaseProviderConfig(input, "https://api.anthropic.com"),
    ...(input.thinking ? { thinking: input.thinking } : {}),
  };
}

// ---------------------------------------------------------------------------
// Message conversion
// ---------------------------------------------------------------------------

type AnthropicToolResultContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; source: { type: "base64"; media_type: string; data: string } };

type AnthropicCacheControl = { type: "ephemeral"; ttl?: "1h" };

type AnthropicContentBlock = (
  | { type: "text"; text: string }
  | { type: "image"; source: { type: "base64"; media_type: string; data: string } }
  | { type: "thinking"; thinking: string; signature: string }
  | { type: "redacted_thinking"; data: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | { type: "tool_result"; tool_use_id: string; content: string | AnthropicToolResultContentBlock[]; is_error?: boolean }
) & { cache_control?: AnthropicCacheControl };

type AnthropicMessage =
  | { role: "user"; content: string | AnthropicContentBlock[] }
  | { role: "assistant"; content: string | AnthropicContentBlock[] };

function convertContentPart(part: LlmContentBlock): AnthropicContentBlock | undefined {
  switch (part.type) {
    case "text":
      return { type: "text", text: part.text };
    case "image":
      return { type: "image", source: { type: "base64", media_type: part.mimeType, data: part.data } };
    case "thinking":
      // Only a block Anthropic signed can be replayed; any other is dropped.
      if (!part.signature || part.signature.includes(":") && !part.signature.startsWith(REDACTED_PREFIX)) return undefined;
      return part.signature.startsWith(REDACTED_PREFIX)
        ? { type: "redacted_thinking", data: part.signature.slice(REDACTED_PREFIX.length) }
        : { type: "thinking", thinking: part.thinking, signature: part.signature };
    case "tool_use":
      return { type: "tool_use", id: part.id, name: part.name, input: part.input };
    case "tool_result": {
      let content: string | AnthropicToolResultContentBlock[];
      if (typeof part.content === "string") {
        content = part.content;
      } else {
        content = part.content.map((block) => {
          if (block.type === "image") {
            return { type: "image", source: { type: "base64", media_type: block.mimeType, data: block.data } };
          }
          if (block.type === "text") {
            return { type: "text", text: block.text };
          }
          return { type: "text", text: JSON.stringify(block) };
        });
      }
      return { type: "tool_result", tool_use_id: part.toolUseId, content, ...(part.isError ? { is_error: true } : {}) };
    }
  }
}

function convertContent(content: string | LlmContentBlock[]): string | AnthropicContentBlock[] {
  if (typeof content === "string") return content;
  const blocks = content.flatMap((part) => convertContentPart(part) ?? []);
  return blocks.every((block) => block.type === "text")
    ? blocks.map((block) => (block as { text: string }).text).join("\n")
    : blocks;
}

function convertMessages(messages: LlmMessage[]): AnthropicMessage[] {
  // Anthropic carries tool results inside a user message.
  return messages.map((msg) => ({
    role: msg.role === "assistant" ? "assistant" : "user",
    content: convertContent(msg.content),
  }));
}

function convertTools(tools: LlmToolDefinition[]): Array<{
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  cache_control?: AnthropicCacheControl;
}> {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    input_schema: {
      type: "object",
      properties: {},
      ...((tool.parameters ?? {}) as Record<string, unknown>),
    },
  }));
}

function convertToolChoice(choice: LlmToolChoice): Record<string, unknown> {
  if (choice === "auto") return { type: "auto" };
  if (choice === "required") return { type: "any" };
  if (choice === "none") return { type: "none" };
  return { type: "tool", name: choice.name };
}

function resolveCacheControl(config: AnthropicConfig, request: LlmRequest): AnthropicCacheControl | undefined {
  const retention = request.cacheRetention ?? config.cacheRetention ?? "short";
  if (retention === "none") return undefined;
  return retention === "long" ? { type: "ephemeral", ttl: "1h" } : { type: "ephemeral" };
}

function applyMessageCacheControl(
  messages: AnthropicMessage[],
  cacheControl: AnthropicCacheControl | undefined,
): void {
  if (!cacheControl || messages.length === 0) return;
  const last = messages[messages.length - 1]!;
  if (last.role !== "user") return;
  if (typeof last.content === "string") {
    last.content = [{ type: "text", text: last.content, cache_control: cacheControl }];
    return;
  }
  const block = last.content[last.content.length - 1];
  if (block) block.cache_control = cacheControl;
}

// ---------------------------------------------------------------------------
// Body construction
// ---------------------------------------------------------------------------

function buildRequestBody(config: AnthropicConfig, request: LlmRequest): Record<string, unknown> {
  const maxTokens = request.maxTokens ?? config.maxTokens ?? DEFAULT_MAX_TOKENS;
  const cacheControl = resolveCacheControl(config, request);
  const messages = convertMessages(request.messages);
  applyMessageCacheControl(messages, cacheControl);
  const body: Record<string, unknown> = {
    model: config.model,
    messages,
    max_tokens: maxTokens,
    stream: true,
  };

  if (request.system) {
    body.system = cacheControl
      ? [{ type: "text", text: request.system, cache_control: cacheControl }]
      : request.system;
  }
  if (request.tools && request.tools.length > 0) {
    const tools = convertTools(request.tools);
    if (cacheControl) tools[tools.length - 1]!.cache_control = cacheControl;
    body.tools = tools;
    if (request.toolChoice) body.tool_choice = convertToolChoice(request.toolChoice);
  }
  const thinking = resolveThinking(config, request, maxTokens);
  if (thinking?.type === "adaptive") {
    body.thinking = { type: "adaptive", display: "summarized" };
    body.output_config = { effort: thinking.effort };
  } else if (thinking) {
    body.thinking = { type: "enabled", budget_tokens: thinking.budgetTokens };
  }
  const topP = request.topP ?? config.topP;
  if (topP !== undefined && !thinking) body.top_p = topP;
  const stopSequences = request.stopSequences ?? config.stopSequences;
  if (stopSequences && stopSequences.length > 0) body.stop_sequences = [...stopSequences];
  const serviceTier = anthropicServiceTier(request.serviceTier ?? config.serviceTier);
  if (serviceTier !== undefined) body.service_tier = serviceTier;
  const temperature = request.temperature ?? config.temperature;
  // Sampling parameters are incompatible with thinking and removed on 4.7+.
  if (temperature !== undefined && !thinking && !usesAdaptiveThinking(config.model)) {
    body.temperature = temperature;
  }

  return body;
}

// ---------------------------------------------------------------------------
// Stop reason mapping
// ---------------------------------------------------------------------------

function mapStopReason(reason: string): LlmStopReason {
  switch (reason) {
    case "end_turn": return "end_turn";
    case "max_tokens":
    case "model_context_window_exceeded": return "max_tokens";
    case "tool_use": return "tool_use";
    case "stop_sequence": return "stop";
    case "refusal": return "error";
    default: return "unknown";
  }
}

// ---------------------------------------------------------------------------
// SSE event types
// ---------------------------------------------------------------------------

type AnthropicUsage = {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  cache_creation?: { ephemeral_1h_input_tokens?: number | null } | null;
};

type AnthropicStreamEvent =
  | { type: "message_start"; message: { id: string; usage: AnthropicUsage } }
  | { type: "content_block_start"; index: number; content_block: { type: string; id?: string; name?: string; data?: string } }
  | { type: "content_block_delta"; index: number; delta:
      | { type: "text_delta"; text: string }
      | { type: "thinking_delta"; thinking: string }
      | { type: "signature_delta"; signature: string }
      | { type: "input_json_delta"; partial_json: string } }
  | { type: "content_block_stop"; index: number }
  | { type: "message_delta"; delta: { stop_reason: string | null }; usage: AnthropicUsage }
  | { type: "message_stop" };

const MESSAGE_EVENTS = new Set([
  "message_start", "message_delta", "message_stop",
  "content_block_start", "content_block_delta", "content_block_stop",
]);

// ---------------------------------------------------------------------------
// Streaming
// ---------------------------------------------------------------------------

async function* streamAnthropicMessages(
  config: AnthropicConfig,
  request: LlmRequest,
  ctx?: ProviderCallContext,
  model?: Model,
): AsyncGenerator<LlmStreamEvent> {
  const body = buildRequestBody(config, request);
  let baseUrl = config.baseUrl;
  const endpoint = () => `${normalizeBaseUrl(baseUrl)}/v1/messages`;
  const providerId = config.providerId ?? model?.provider ?? "unknown";
  let requestAuth: OAuthRequestAuth | undefined;
  const concreteModel: Model = model ?? {
    id: config.model,
    provider: "anthropic",
    protocol: "anthropic-messages",
    baseUrl: config.baseUrl,
    reasoning: false,
    input: ["text", "image"],
    cost: (config as any).cost ?? ZERO_COST,
    contextWindow: 200_000,
    maxTokens: 4096,
  };

  yield* streamProviderRequest({
    config,
    endpoint,
    llmRequest: request,
    requestName: "Anthropic request",
    signal: ctx?.signal,
    prepare: async () => {
      requestAuth = await anthropicRequestAuth(
        config,
        providerId,
        config.model,
        ctx?.oauthCredentialStore,
        ctx?.signal,
      );
      baseUrl = requestAuth.baseUrl ?? config.baseUrl;
    },
    request: () => ({
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(requestAuth?.headers ?? {}),
      },
      body: JSON.stringify(body),
    }),
  }, async function* (response) {
      let stopReason: string | null = null;
      const usage: LlmTokenUsage = {};
      let hasUsage = false;
      // Provider block indices map onto accumulator keys, so interleaved
      // thinking keeps its place in one ordered assembly.
      const accumulator = new ContentBlockAccumulator();
      const blockKey = (index: number): string => `anthropic:${index}`;

      const partial: AssistantMessagePartial = {
        role: "assistant",
        contentBlocks: [],
      };
      const snapshot = (): AssistantMessagePartial => {
        partial.contentBlocks = accumulator.snapshot();
        return { ...partial, contentBlocks: [...partial.contentBlocks] };
      };
      const addUsage = (next: AnthropicUsage | undefined): void => {
        if (!next) return;
        const input = asNonNegativeInt(next.input_tokens);
        const output = asNonNegativeInt(next.output_tokens);
        const cacheRead = asNonNegativeInt(next.cache_read_input_tokens);
        const cacheWrite = asNonNegativeInt(next.cache_creation_input_tokens);
        const cacheWrite1h = asNonNegativeInt(next.cache_creation?.ephemeral_1h_input_tokens);
        if (input !== undefined) { usage.inputTokens = input; hasUsage = true; }
        if (output !== undefined) { usage.outputTokens = output; hasUsage = true; }
        if (cacheRead !== undefined) { usage.cacheReadTokens = cacheRead; hasUsage = true; }
        if (cacheWrite !== undefined) { usage.cacheWriteTokens = cacheWrite; hasUsage = true; }
        if (cacheWrite1h !== undefined) {
          usage.cacheWrite1hTokens = cacheWrite1h;
          if ((usage.cacheWriteTokens ?? 0) < cacheWrite1h) {
            usage.cacheWriteTokens = cacheWrite1h;
          }
          hasUsage = true;
        }
      };

      // Anthropic emits thinking before any text/tool block. Start the
      // assistant message before consuming content so a thinking-only or
      // interrupted response can still be persisted by the loop collector.
      yield { type: "start", partial: snapshot() };

      for await (const sse of response.sse()) {
        if (sse.event === "error") {
          let payload: unknown;
          try { payload = JSON.parse(sse.data); } catch { payload = { error: sse.data }; }
          throw payloadError(payload) ?? payloadError({ error: sse.data })!;
        }
        if (!sse.event || !MESSAGE_EVENTS.has(sse.event)) continue;

        let event: AnthropicStreamEvent;
        try { event = JSON.parse(sse.data) as AnthropicStreamEvent; } catch { continue; }

        switch (event.type) {
          case "message_start":
            addUsage(event.message.usage);
            break;

          case "content_block_start": {
            const start = event.content_block;
            const key = blockKey(event.index);
            if (start.type === "text") {
              accumulator.startText(key);
            } else if (start.type === "thinking") {
              accumulator.startThinking(key);
            } else if (start.type === "redacted_thinking") {
              accumulator.startThinking(key, `${REDACTED_PREFIX}${start.data ?? ""}`);
            } else if (start.type === "tool_use") {
              const block = { type: "tool_call" as const, id: start.id ?? "", name: start.name ?? "", args: "" };
              accumulator.startToolCall(key, block);
              yield { type: "tool_call_start", id: block.id, name: block.name, partial: snapshot() };
            }
            break;
          }

          case "content_block_delta": {
            const delta = event.delta;
            const block = accumulator.block(blockKey(event.index));
            if (delta.type === "text_delta" && block?.type === "text") {
              accumulator.appendTextTo(blockKey(event.index), delta.text);
              yield { type: "text_delta", text: delta.text, partial: snapshot() };
            } else if (delta.type === "thinking_delta" && block?.type === "thinking") {
              accumulator.appendThinkingTo(blockKey(event.index), delta.thinking);
              yield { type: "thinking_delta", thinking: delta.thinking, partial: snapshot() };
            } else if (delta.type === "signature_delta" && block?.type === "thinking") {
              accumulator.setThinkingSignatureFor(blockKey(event.index), (block.signature ?? "") + delta.signature);
            } else if (delta.type === "input_json_delta" && block?.type === "tool_call") {
              accumulator.setToolCallArguments(blockKey(event.index), block.args + delta.partial_json);
              yield { type: "tool_call_delta", id: block.id, arguments: delta.partial_json, partial: snapshot() };
            }
            break;
          }

          case "content_block_stop": {
            const block = accumulator.block(blockKey(event.index));
            if (block?.type === "tool_call") {
              yield { type: "tool_call_end", id: block.id, name: block.name, arguments: block.args, partial: snapshot() };
            }
            break;
          }

          case "message_delta":
            if (event.delta.stop_reason) stopReason = event.delta.stop_reason;
            addUsage(event.usage);
            break;

          case "message_stop":
            break;
        }
      }

      let finalUsage: LlmTokenUsage | undefined;
      if (hasUsage) {
        if (usage.cacheWrite1hTokens !== undefined && usage.cacheWriteTokens !== undefined) {
          usage.cacheWrite1hTokens = Math.min(usage.cacheWriteTokens, usage.cacheWrite1hTokens);
        }
        usage.totalTokens = totalTokenCount(usage);
        usage.cost = calculateCost(concreteModel, usage);
        finalUsage = usage;
      }

      yield {
        type: "done",
        response: {
          ...contentBlocksResponse(accumulator.snapshot()),
          stopReason: mapStopReason(stopReason ?? "end_turn"),
          ...(finalUsage ? { usage: finalUsage } : {}),
        },
      };
  });
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export function createAnthropicStream(config: AnthropicConfig): StreamFn {
  const normalizedConfig = { ...config, baseUrl: normalizeBaseUrl(config.baseUrl) };
  return async function* anthropicStream(request, ctx) {
    const fullCtx: ProviderCallContext = ctx && "signal" in ctx && "run" in ctx && "interact" in ctx && "tools" in ctx
      ? ctx as ProviderCallContext
      : createProviderCallContext(ctx);
    yield* streamAnthropicMessages(normalizedConfig, request, fullCtx);
  };
}

/**
 * ProviderStreamFn-compatible stream function for Anthropic Messages API.
 * Resolves config from the Model descriptor and environment.
 */
export const streamAnthropic: ProviderStreamFn = (model, request, ctx) => {
  const config = resolveAnthropicConfig(providerConfigFromModel(model));
  return streamAnthropicMessages(config, request, ctx, model);
};
