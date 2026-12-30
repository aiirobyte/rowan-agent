import type { Model, Provider, LlmTokenUsage, ModelCostRates } from "./protocol";

// ---------------------------------------------------------------------------
// Model registry
// ---------------------------------------------------------------------------

const modelRegistry = new Map<string, Map<string, Model>>();

/**
 * Register a model in the registry. Models are keyed by (provider, id).
 */
export function registerModel(model: Model): void {
  let providerModels = modelRegistry.get(model.provider);
  if (!providerModels) {
    providerModels = new Map();
    modelRegistry.set(model.provider, providerModels);
  }
  providerModels.set(model.id, model);
}

/**
 * Look up a model by provider and model id.
 */
export function getModel(provider: string, modelId: string): Model | undefined {
  return modelRegistry.get(provider)?.get(modelId);
}

/**
 * Look up a model by a combined "provider/model" string (e.g. "anthropic/claude-sonnet-4-20250514").
 */
export function resolveModel(ref: string): Model | undefined {
  const slashIndex = ref.indexOf("/");
  if (slashIndex === -1) {
    // Try all providers
    for (const models of modelRegistry.values()) {
      const found = models.get(ref);
      if (found) return found;
    }
    return undefined;
  }
  const provider = ref.slice(0, slashIndex);
  const modelId = ref.slice(slashIndex + 1);
  return getModel(provider, modelId);
}

/**
 * Get all registered provider names.
 */
export function getProviders(): Provider[] {
  return [...modelRegistry.keys()];
}

/**
 * Get all models for a given provider.
 */
export function getModels(provider: string): Model[] {
  const models = modelRegistry.get(provider);
  return models ? [...models.values()] : [];
}

/**
 * Get all registered models across all providers.
 */
export function getAllModels(): Model[] {
  const result: Model[] = [];
  for (const models of modelRegistry.values()) {
    result.push(...models.values());
  }
  return result;
}

/**
 * Clear all registered models. Useful for testing.
 */
export function clearModels(): void {
  modelRegistry.clear();
}

/**
 * Unregister all models for a given provider. Returns the number of models removed.
 */
export function unregisterProviderModels(provider: string): number {
  const models = modelRegistry.get(provider);
  if (!models) return 0;
  const count = models.size;
  modelRegistry.delete(provider);
  return count;
}

// ---------------------------------------------------------------------------
// Token accounting & cost calculation
// ---------------------------------------------------------------------------

function safeNonNegativeTokens(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : 0;
}

/**
 * Returns the canonical total token count for an `LlmTokenUsage` record.
 * `outputTokens` already includes `reasoningTokens`, so reasoning is not
 * double-counted into the total.
 */
export function totalTokenCount(usage: LlmTokenUsage | undefined): number {
  if (!usage) return 0;
  return safeNonNegativeTokens(usage.inputTokens)
    + safeNonNegativeTokens(usage.outputTokens)
    + safeNonNegativeTokens(usage.cacheReadTokens)
    + safeNonNegativeTokens(usage.cacheWriteTokens);
}

/**
 * Sums two `LlmTokenUsage` records. Propagates unknown cost: if either
 * non-empty operand lacks `cost`, the combined `cost` stays `undefined`
 * instead of presenting a partial sum as the total.
 */
export function addTokenUsage(
  left: LlmTokenUsage | undefined,
  right: LlmTokenUsage | undefined,
): LlmTokenUsage {
  const inputTokens = safeNonNegativeTokens(left?.inputTokens) + safeNonNegativeTokens(right?.inputTokens);
  const outputTokens = safeNonNegativeTokens(left?.outputTokens) + safeNonNegativeTokens(right?.outputTokens);
  const cacheReadTokens = safeNonNegativeTokens(left?.cacheReadTokens) + safeNonNegativeTokens(right?.cacheReadTokens);
  const cacheWriteTokens = safeNonNegativeTokens(left?.cacheWriteTokens) + safeNonNegativeTokens(right?.cacheWriteTokens);
  const cacheWrite1hTokens = safeNonNegativeTokens(left?.cacheWrite1hTokens) + safeNonNegativeTokens(right?.cacheWrite1hTokens);
  const reasoningTokens = safeNonNegativeTokens(left?.reasoningTokens) + safeNonNegativeTokens(right?.reasoningTokens);

  const leftEmpty = !left || (totalTokenCount(left) === 0 && !left.cost);
  const rightEmpty = !right || (totalTokenCount(right) === 0 && !right.cost);
  let cost: LlmTokenUsage["cost"];
  if (left?.cost && right?.cost) {
    cost = {
      input: left.cost.input + right.cost.input,
      output: left.cost.output + right.cost.output,
      cacheRead: left.cost.cacheRead + right.cost.cacheRead,
      cacheWrite: left.cost.cacheWrite + right.cost.cacheWrite,
      total: left.cost.total + right.cost.total,
    };
  } else if (left?.cost && rightEmpty) {
    cost = { ...left.cost };
  } else if (right?.cost && leftEmpty) {
    cost = { ...right.cost };
  }

  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens,
    ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
    ...(cacheWrite1hTokens > 0 ? { cacheWrite1hTokens: Math.min(cacheWriteTokens, cacheWrite1hTokens) } : {}),
    ...(reasoningTokens > 0 ? { reasoningTokens: Math.min(outputTokens, reasoningTokens) } : {}),
    ...(cost ? { cost } : {}),
  };
}

export function calculateCost(model: Model, usage: LlmTokenUsage): NonNullable<LlmTokenUsage["cost"]> {
  const input = safeNonNegativeTokens(usage.inputTokens);
  const output = safeNonNegativeTokens(usage.outputTokens);
  const cacheRead = safeNonNegativeTokens(usage.cacheReadTokens);
  const cacheWrite = safeNonNegativeTokens(usage.cacheWriteTokens);
  const longWrite = Math.min(cacheWrite, safeNonNegativeTokens(usage.cacheWrite1hTokens));

  // The highest tier whose threshold the whole input exceeds prices the request.
  const totalInputTokens = input + cacheRead + cacheWrite;
  let rates: ModelCostRates = model.cost;
  let matchedThreshold = -1;
  for (const tier of model.cost.tiers ?? []) {
    if (totalInputTokens > tier.inputTokensAbove && tier.inputTokensAbove > matchedThreshold) {
      rates = tier;
      matchedThreshold = tier.inputTokensAbove;
    }
  }

  // Anthropic charges 2x base input for 1h cache writes.
  const shortWrite = Math.max(0, cacheWrite - longWrite);
  const costInput = (rates.input / 1_000_000) * input;
  const costOutput = (rates.output / 1_000_000) * output;
  const costCacheRead = (rates.cacheRead / 1_000_000) * cacheRead;
  const costCacheWrite = (rates.cacheWrite * shortWrite + rates.input * 2 * longWrite) / 1_000_000;
  return {
    input: costInput,
    output: costOutput,
    cacheRead: costCacheRead,
    cacheWrite: costCacheWrite,
    total: costInput + costOutput + costCacheRead + costCacheWrite,
  };
}
