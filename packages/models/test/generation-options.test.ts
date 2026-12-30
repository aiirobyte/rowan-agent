import { expect, test } from "bun:test";
import type { OAuthCredential, OAuthCredentialStore } from "../src/auth";
import {
  createAnthropicStream,
  type AnthropicConfig,
} from "../src/providers/anthropic";
import {
  createGeminiCompatibleStream,
  type GeminiCompatibleConfig,
} from "../src/providers/gemini-compatible";
import {
  createOpenAICompletionsStream,
  type OpenAICompletionsConfig,
} from "../src/providers/openai-completions";
import {
  createOpenAICodexResponsesStream,
  createOpenAIResponsesStream,
  type OpenAIResponsesConfig,
} from "../src/providers/openai-responses";
import { providerConfigFromModel } from "../src/providers/shared";
import { ZERO_COST } from "../src/protocol";
import type { LlmRequest, LlmStreamEvent, Model } from "../src/protocol";

async function collect(events: AsyncIterable<LlmStreamEvent>): Promise<LlmStreamEvent[]> {
  const collected: LlmStreamEvent[] = [];
  for await (const event of events) collected.push(event);
  return collected;
}

function anthropicSseResponse(): Response {
  const events = [
    {
      event: "message_start",
      data: { type: "message_start", message: { id: "msg_1", usage: { input_tokens: 1, output_tokens: 0 } } },
    },
    {
      event: "content_block_start",
      data: { type: "content_block_start", index: 0, content_block: { type: "text" } },
    },
    {
      event: "content_block_delta",
      data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
    },
    { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
    {
      event: "message_delta",
      data: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
    },
    { event: "message_stop", data: { type: "message_stop" } },
  ];
  return new Response(
    events.map(({ event, data }) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(""),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

function responsesSseResponse(doneType: "response.completed" | "response.done" = "response.completed"): Response {
  return new Response(
    `data: ${JSON.stringify({
      type: doneType,
      response: { usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } },
    })}\n\ndata: [DONE]\n\n`,
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

function completionsSseResponse(): Response {
  return new Response(
    `data: ${JSON.stringify({
      choices: [{ delta: { content: "ok" }, finish_reason: "stop" }],
    })}\n\ndata: [DONE]\n\n`,
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

function geminiSseResponse(): Response {
  return new Response(
    `data: ${JSON.stringify({ candidates: [{ finishReason: "STOP" }] })}\n\n`,
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

async function anthropicBody(
  config: Partial<AnthropicConfig>,
  request: Partial<LlmRequest> = {},
): Promise<Record<string, any>> {
  let body: Record<string, any> | undefined;
  const model = config.model ?? "claude-test";
  const stream = createAnthropicStream({
    baseUrl: "https://api.example",
    apiKey: "test-key",
    maxRetries: 0,
    ...config,
    model,
    fetch: async (_url, init) => {
      body = JSON.parse(String(init?.body)) as Record<string, any>;
      return anthropicSseResponse();
    },
  });
  await collect(stream({
    model: { provider: "anthropic", id: model },
    messages: [{ role: "user", content: "hello" }],
    ...request,
  }, {}));
  return body!;
}

async function responsesBody(
  config: Partial<OpenAIResponsesConfig>,
  request: Partial<LlmRequest> = {},
): Promise<Record<string, any>> {
  let body: Record<string, any> | undefined;
  const model = config.model ?? "test-model";
  const stream = createOpenAIResponsesStream({
    baseUrl: "https://api.example/v1",
    apiKey: "test-key",
    maxRetries: 0,
    ...config,
    model,
    fetch: async (_url, init) => {
      body = JSON.parse(String(init?.body)) as Record<string, any>;
      return responsesSseResponse();
    },
  });
  await collect(stream({
    model: { provider: "openai", id: model },
    messages: [{ role: "user", content: "hello" }],
    ...request,
  }, {}));
  return body!;
}

async function completionsBody(
  config: Partial<OpenAICompletionsConfig>,
  request: Partial<LlmRequest> = {},
): Promise<Record<string, any>> {
  let body: Record<string, any> | undefined;
  const model = config.model ?? "test-model";
  const stream = createOpenAICompletionsStream({
    baseUrl: "https://api.example/v1",
    apiKey: "test-key",
    maxRetries: 0,
    ...config,
    model,
    fetch: async (_url, init) => {
      body = JSON.parse(String(init?.body)) as Record<string, any>;
      return completionsSseResponse();
    },
  });
  await collect(stream({
    model: { provider: "openai", id: model },
    messages: [{ role: "user", content: "hello" }],
    ...request,
  }, {}));
  return body!;
}

async function geminiBody(
  config: Partial<GeminiCompatibleConfig>,
  request: Partial<LlmRequest> = {},
): Promise<Record<string, any>> {
  let body: Record<string, any> | undefined;
  const model = config.model ?? "gemini-2.5-pro";
  const stream = createGeminiCompatibleStream({
    baseUrl: "https://api.example/v1beta",
    apiKey: "test-key",
    maxRetries: 0,
    ...config,
    model,
    fetch: async (_url, init) => {
      body = JSON.parse(String(init?.body)) as Record<string, any>;
      return geminiSseResponse();
    },
  });
  await collect(stream({
    model: { provider: "google", id: model },
    messages: [{ role: "user", content: "hello" }],
    ...request,
  }, {}));
  return body!;
}

function base64url(value: string): string {
  return btoa(value).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function codexAccessToken(accountId: string): string {
  const header = base64url(JSON.stringify({ alg: "none", typ: "JWT" }));
  const payload = base64url(JSON.stringify({
    "https://api.openai.com/auth": { chatgpt_account_id: accountId },
  }));
  return `${header}.${payload}.signature`;
}

class MemoryCredentialStore implements OAuthCredentialStore {
  constructor(public credential: OAuthCredential | undefined) {}
  async load(): Promise<OAuthCredential | undefined> {
    return this.credential;
  }
  async save(_providerId: string, credential: OAuthCredential): Promise<void> {
    this.credential = credential;
  }
}

test("Anthropic honors explicit thinkingMode and ModelGenerationOptions", async () => {
  const adaptive = await anthropicBody({
    model: "claude-test",
    thinkingMode: "adaptive",
    thinkingLevel: "low",
    topP: 0.8,
    stopSequences: ["STOP"],
    serviceTier: "priority",
    temperature: 0.4,
  });
  expect(adaptive.thinking).toEqual({ type: "adaptive", display: "summarized" });
  expect(adaptive.output_config).toEqual({ effort: "low" });
  expect(adaptive.top_p).toBeUndefined();
  expect(adaptive.stop_sequences).toEqual(["STOP"]);
  expect(adaptive.service_tier).toBe("auto");
  expect(adaptive.temperature).toBeUndefined();

  const budget = await anthropicBody({
    model: "claude-opus-5",
    thinkingMode: "budget",
    thinkingBudget: 2048,
    thinkingLevel: "high",
  });
  expect(budget.thinking).toEqual({ type: "enabled", budget_tokens: 2048 });
  expect(budget.output_config).toBeUndefined();

  const budgetOverride = await anthropicBody(
    { model: "claude-opus-5", thinkingMode: "budget", thinkingBudget: 2048 },
    { thinkingBudget: 4096 },
  );
  expect(budgetOverride.thinking).toEqual({ type: "enabled", budget_tokens: 4096 });
});

test("Anthropic clamps explicit thinkingBudget to available maxTokens", async () => {
  const clamped = await anthropicBody({
    model: "claude-opus-5",
    maxTokens: 4096,
    thinkingMode: "budget",
    thinkingBudget: 8192,
  });
  expect(clamped.thinking).toEqual({ type: "enabled", budget_tokens: 3072 });

  const zero = await anthropicBody({
    model: "claude-opus-5",
    thinkingMode: "budget",
    thinkingBudget: 0,
  });
  expect(zero.thinking).toBeUndefined();
  expect(zero.output_config).toBeUndefined();

  const noRoom = await anthropicBody({
    model: "claude-opus-5",
    maxTokens: 1536,
    thinkingMode: "budget",
    thinkingBudget: 2048,
  });
  expect(noRoom.thinking).toBeUndefined();
});

test("Anthropic maps serviceTier to Anthropic's service_tier enum", async () => {
  expect((await anthropicBody({ model: "claude-test", serviceTier: "auto" })).service_tier).toBe("auto");
  expect((await anthropicBody({ model: "claude-test", serviceTier: "priority" })).service_tier).toBe("auto");
  expect((await anthropicBody({ model: "claude-test", serviceTier: "default" })).service_tier).toBe("standard_only");
  expect((await anthropicBody({ model: "claude-test", serviceTier: "flex" })).service_tier).toBeUndefined();
  const override = await anthropicBody(
    { model: "claude-test", serviceTier: "priority" },
    { serviceTier: "default" },
  );
  expect(override.service_tier).toBe("standard_only");
});

test("Anthropic thinkingMode none disables thinking and request overrides config", async () => {
  const none = await anthropicBody({
    model: "claude-opus-5",
    thinkingMode: "none",
    thinkingLevel: "high",
  });
  expect(none.thinking).toBeUndefined();
  expect(none.output_config).toBeUndefined();

  const temperature = await anthropicBody({
    model: "claude-test",
    thinkingMode: "none",
    temperature: 0.3,
    topP: 0.7,
  });
  expect(temperature.temperature).toBe(0.3);
  expect(temperature.top_p).toBe(0.7);

  const override = await anthropicBody(
    { model: "claude-test", thinkingMode: "none", thinkingLevel: "high" },
    { thinkingMode: "adaptive", thinkingLevel: "medium", topP: 0.5 },
  );
  expect(override.thinking).toEqual({ type: "adaptive", display: "summarized" });
  expect(override.output_config).toEqual({ effort: "medium" });
  expect(override.top_p).toBeUndefined();
});

test("Anthropic wires cacheRetention to cache_control markers", async () => {
  const request: Partial<LlmRequest> = {
    system: "Be helpful.",
    tools: [{
      name: "read",
      description: "Read a file.",
      parameters: { type: "object", properties: {} },
    }],
  };

  const defaultBody = await anthropicBody({}, request);
  expect(defaultBody.system).toEqual([
    { type: "text", text: "Be helpful.", cache_control: { type: "ephemeral" } },
  ]);
  expect(defaultBody.messages[0].content).toEqual([
    { type: "text", text: "hello", cache_control: { type: "ephemeral" } },
  ]);
  expect(defaultBody.tools[0].cache_control).toEqual({ type: "ephemeral" });

  const longBody = await anthropicBody({ cacheRetention: "long" }, request);
  expect(longBody.system[0].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
  expect(longBody.messages[0].content[0].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
  expect(longBody.tools[0].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });

  const noneBody = await anthropicBody({ cacheRetention: "none" }, request);
  expect(noneBody.system).toBe("Be helpful.");
  expect(noneBody.messages[0].content).toBe("hello");
  expect(noneBody.tools[0].cache_control).toBeUndefined();

  const overrideBody = await anthropicBody(
    { cacheRetention: "long" },
    { ...request, cacheRetention: "short" },
  );
  expect(overrideBody.system[0].cache_control).toEqual({ type: "ephemeral" });
});

test("OpenAI Responses honors verbosity, serviceTier, cacheRetention, topP, and temperature rules", async () => {
  const body = await responsesBody({
    model: "gpt-test",
    verbosity: "high",
    serviceTier: "flex",
    cacheRetention: "long",
    topP: 0.9,
    temperature: 0.2,
    thinkingMode: "none",
    thinkingLevel: "high",
  });
  expect(body.text).toEqual({ verbosity: "high" });
  expect(body.service_tier).toBe("flex");
  expect(body.prompt_cache_retention).toBe("24h");
  expect(body.top_p).toBe(0.9);
  expect(body.reasoning).toBeUndefined();
  expect(body.temperature).toBe(0.2);

  const reasoning = await responsesBody({
    model: "gpt-test",
    cacheRetention: "short",
    thinkingLevel: "high",
    temperature: 0.5,
    topP: 0.6,
  });
  expect(reasoning.text).toBeUndefined();
  expect(reasoning.prompt_cache_retention).toBe("in_memory");
  expect(reasoning.reasoning).toEqual({ effort: "high", summary: "auto" });
  expect(reasoning.temperature).toBeUndefined();
  expect(reasoning.top_p).toBeUndefined();

  const override = await responsesBody(
    {
      model: "gpt-test",
      verbosity: "low",
      serviceTier: "default",
      cacheRetention: "short",
      topP: 0.1,
      temperature: 0.3,
    },
    {
      verbosity: "medium",
      serviceTier: "priority",
      cacheRetention: "none",
      topP: 0.7,
      temperature: 0.4,
      thinkingLevel: "low",
    },
  );
  expect(override.text).toEqual({ verbosity: "medium" });
  expect(override.service_tier).toBe("priority");
  expect(override.prompt_cache_retention).toBeUndefined();
  expect(override.top_p).toBeUndefined();
  expect(override.temperature).toBeUndefined();
  expect(override.reasoning).toEqual({ effort: "low", summary: "auto" });
});

test("OpenAI Codex Responses keeps verbosity default and honors overrides", async () => {
  const store = new MemoryCredentialStore({
    flow: "openai-codex",
    access: codexAccessToken("acct-options"),
    refresh: "codex-refresh",
    expires: Date.now() + 60 * 60 * 1000,
    accountId: "acct-options",
  });
  let body: Record<string, any> | undefined;
  const stream = createOpenAICodexResponsesStream({
    baseUrl: "https://chatgpt.com/backend-api",
    auth: "oauth",
    providerId: "openai-codex-oauth",
    model: "gpt-5.5",
    verbosity: "medium",
    serviceTier: "priority",
    topP: 0.75,
    temperature: 0.25,
    cacheRetention: "none",
    fetch: async (_url, init) => {
      body = JSON.parse(String(init?.body)) as Record<string, any>;
      return responsesSseResponse("response.done");
    },
  });
  await collect(stream({
    model: { provider: "openai-codex-oauth", id: "gpt-5.5" },
    messages: [{ role: "user", content: "hello" }],
    sessionId: "session-123",
  }, { oauthCredentialStore: store }));
  expect(body?.text).toEqual({ verbosity: "medium" });
  expect(body?.service_tier).toBe("priority");
  expect(body?.top_p).toBe(0.75);
  expect(body?.temperature).toBe(0.25);
  expect(body?.prompt_cache_key).toBeUndefined();
  expect(body?.prompt_cache_retention).toBeUndefined();

  await collect(stream({
    model: { provider: "openai-codex-oauth", id: "gpt-5.5" },
    messages: [{ role: "user", content: "hello" }],
    sessionId: "session-123",
    thinkingLevel: "high",
    temperature: 0.5,
    topP: 0.5,
  }, { oauthCredentialStore: store }));
  expect(body?.reasoning).toEqual({ effort: "high", summary: "auto" });
  expect(body?.temperature).toBeUndefined();
  expect(body?.top_p).toBeUndefined();
});

test("OpenAI Completions honors topP, stopSequences, serviceTier, and thinkingMode none", async () => {
  const body = await completionsBody({
    model: "test-model",
    topP: 0.85,
    stopSequences: ["END", "STOP"],
    serviceTier: "priority",
    temperature: 0.3,
    thinkingLevel: "high",
    thinkingMode: "none",
  });
  expect(body.top_p).toBe(0.85);
  expect(body.temperature).toBe(0.3);
  expect(body.stop).toEqual(["END", "STOP"]);
  expect(body.service_tier).toBe("priority");
  expect(body.reasoning_effort).toBeUndefined();

  const off = await completionsBody({
    model: "test-model",
    topP: 0.6,
    temperature: 0.4,
    thinkingLevel: "off",
  });
  expect(off.top_p).toBe(0.6);
  expect(off.temperature).toBe(0.4);
  expect(off.reasoning_effort).toBeUndefined();

  const override = await completionsBody(
    {
      model: "test-model",
      topP: 0.2,
      stopSequences: ["A"],
      serviceTier: "default",
      temperature: 0.2,
      thinkingLevel: "low",
    },
    {
      topP: 0.9,
      stopSequences: ["B"],
      serviceTier: "flex",
      temperature: 0.5,
      thinkingLevel: "medium",
    },
  );
  expect(override.top_p).toBeUndefined();
  expect(override.temperature).toBeUndefined();
  expect(override.stop).toEqual(["B"]);
  expect(override.service_tier).toBe("flex");
  expect(override.reasoning_effort).toBe("medium");
});

test("Gemini honors topP, stopSequences, explicit thinkingBudget, and thinkingLevel off", async () => {
  const body = await geminiBody({
    model: "gemini-2.5-pro",
    topP: 0.7,
    stopSequences: ["END"],
    thinkingBudget: 2048,
    thinkingLevel: "high",
  });
  expect(body.generationConfig).toMatchObject({
    topP: 0.7,
    stopSequences: ["END"],
    thinkingConfig: { includeThoughts: true, thinkingBudget: 2048 },
  });

  const off = await geminiBody({
    model: "gemini-2.5-pro",
    thinkingLevel: "off",
  });
  expect(off.generationConfig.thinkingConfig).toEqual({ thinkingBudget: 0 });

  const gemini3Off = await geminiBody({
    model: "gemini-3-pro-preview",
    thinkingLevel: "off",
  });
  expect(gemini3Off.generationConfig.thinkingConfig).toEqual({ thinkingLevel: "MINIMAL" });

  const gemini3None = await geminiBody({
    model: "gemini-3-pro-preview",
    thinkingMode: "none",
  });
  expect(gemini3None.generationConfig.thinkingConfig).toEqual({ thinkingLevel: "MINIMAL" });

  const override = await geminiBody(
    {
      model: "gemini-2.5-pro",
      topP: 0.2,
      stopSequences: ["A"],
      thinkingBudget: 1024,
    },
    {
      topP: 0.9,
      stopSequences: ["B"],
      thinkingBudget: 4096,
    },
  );
  expect(override.generationConfig).toMatchObject({
    topP: 0.9,
    stopSequences: ["B"],
    thinkingConfig: { includeThoughts: true, thinkingBudget: 4096 },
  });
});

test("providerConfigFromModel forwards ModelGenerationOptions and thinkingMode", () => {
  const model: Model = {
    id: "test-model",
    protocol: "openai-responses",
    provider: "openai",
    baseUrl: "https://api.example/v1",
    reasoning: true,
    input: ["text"],
    cost: ZERO_COST,
    contextWindow: 128_000,
    maxTokens: 4096,
    thinkingMode: "adaptive",
    thinkingLevel: "low",
    thinkingBudget: 1024,
    temperature: 0.4,
    topP: 0.8,
    stopSequences: ["END"],
    verbosity: "high",
    serviceTier: "priority",
    cacheRetention: "long",
  };
  expect(providerConfigFromModel(model)).toMatchObject({
    model: "test-model",
    maxTokens: 4096,
    thinkingMode: "adaptive",
    thinkingLevel: "low",
    thinkingBudget: 1024,
    temperature: 0.4,
    topP: 0.8,
    stopSequences: ["END"],
    verbosity: "high",
    serviceTier: "priority",
    cacheRetention: "long",
  });
  expect(providerConfigFromModel(model)).not.toHaveProperty("providerOptions");
});
