import { expect, test } from "bun:test";
import type { LlmRequest, StreamFn } from "@mori-ai/models";
import {
  InMemoryStore,
  ResourceRegistry,
  parseAgentConfig,
  resolveConfigurationSnapshot,
  type AgentConfig,
  type AgentGenerationOptions,
} from "../../src/runtime/index";
import { initTestRuntime } from "../fixtures/configuration";
import { stopResponse } from "./route-test-utils";

function capturingStream(requests: LlmRequest[]): StreamFn {
  return async function* (request) {
    requests.push(request);
    yield {
      type: "text_delta",
      text: "ok",
      partial: { role: "assistant", contentBlocks: [{ type: "text", text: "ok" }] },
    };
    yield { type: "done", response: stopResponse("ok") };
  };
}

const model = { provider: "test", id: "model" } as const;

test("AgentConfiguration.generation flows into LlmRequest with UserInput overrides", async () => {
  const requests: LlmRequest[] = [];
  const stream = capturingStream(requests);
  const generation: AgentGenerationOptions = {
    temperature: 0.7,
    maxTokens: 1234,
    topP: 0.9,
    stopSequences: ["STOP", "HALT"],
    thinkingLevel: "high",
    thinkingMode: "budget",
    thinkingBudget: 2048,
    verbosity: "low",
    serviceTier: "priority",
    cacheRetention: "long",
    providerOptions: {
      base: true,
      shared: "generation",
      nested: { from: "generation" },
    },
  };
  const runtime = await initTestRuntime({ store: new InMemoryStore(), concurrency: 1, stream });
  try {
    const agentId = await runtime.createAgent({
      definition: { prompt: "Generation request test." },
      model,
      generation,
    }, { idempotencyKey: "generation-agent" });

    const first = await runtime.run(agentId, {
      content: "Use turn overrides",
      thinkingLevel: "off",
      providerOptions: {
        shared: "turn",
        turnOnly: 1,
        nested: { from: "turn" },
      },
    }, { idempotencyKey: "generation-run-override" });
    await expect(first.wait()).resolves.toMatchObject({ type: "completed" });

    const second = await runtime.run(agentId, "Use configuration generation", {
      idempotencyKey: "generation-run-default",
    });
    await expect(second.wait()).resolves.toMatchObject({ type: "completed" });

    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({
      temperature: 0.7,
      maxTokens: 1234,
      topP: 0.9,
      stopSequences: ["STOP", "HALT"],
      thinkingLevel: "off",
      thinkingMode: "budget",
      thinkingBudget: 2048,
      verbosity: "low",
      serviceTier: "priority",
      cacheRetention: "long",
      providerOptions: {
        base: true,
        shared: "turn",
        turnOnly: 1,
        nested: { from: "turn" },
      },
    });
    expect(requests[0]?.providerOptions).toEqual({
      base: true,
      shared: "turn",
      turnOnly: 1,
      nested: { from: "turn" },
    });
    expect(requests[1]).toMatchObject({
      temperature: 0.7,
      maxTokens: 1234,
      topP: 0.9,
      stopSequences: ["STOP", "HALT"],
      thinkingLevel: "high",
      thinkingMode: "budget",
      thinkingBudget: 2048,
      verbosity: "low",
      serviceTier: "priority",
      cacheRetention: "long",
      providerOptions: {
        base: true,
        shared: "generation",
        nested: { from: "generation" },
      },
    });
    expect(generation.providerOptions).toEqual({
      base: true,
      shared: "generation",
      nested: { from: "generation" },
    });
  } finally {
    await runtime.close();
  }
});

test("generation validates providerOptions and scalar fields", () => {
  const minimal: AgentConfig = {
    definition: { prompt: "Validate me." },
    model,
  };
  expect(() => parseAgentConfig(minimal)).not.toThrow();
  expect(() => parseAgentConfig({
    ...minimal,
    generation: { providerOptions: [] as never },
  })).toThrow(/providerOptions/);
  expect(() => parseAgentConfig({
    ...minimal,
    generation: { providerOptions: { invalid: undefined } as never },
  })).toThrow(/providerOptions/);
  expect(() => parseAgentConfig({
    ...minimal,
    generation: { stopSequences: [1 as never] },
  })).toThrow(/stopSequences/);
  expect(() => parseAgentConfig({
    ...minimal,
    generation: { temperature: Number.NaN },
  })).toThrow(/temperature/);
  expect(() => parseAgentConfig({
    ...minimal,
    generation: { unknownOption: true } as never,
  })).toThrow(/unknownOption/);
  for (const [field, value] of [
    ["thinkingLevel", "turbo"],
    ["thinkingMode", "always"],
    ["verbosity", "loud"],
    ["serviceTier", "express"],
    ["cacheRetention", "forever"],
  ] as const) {
    expect(() => parseAgentConfig({
      ...minimal,
      generation: { [field]: value } as never,
    })).toThrow(new RegExp(field));
  }
});

test("parseAgentConfig freezes generation and resolveConfigurationSnapshot keeps it canonical", () => {
  const config: AgentConfig = {
    definition: { prompt: "Freeze generation." },
    model,
    generation: {
      temperature: 0.4,
      stopSequences: ["END"],
      providerOptions: { nested: { ok: true } },
    },
  };
  const parsed = parseAgentConfig(config);
  expect(parsed.generation).toEqual(config.generation);
  expect(Object.isFrozen(parsed)).toBe(true);
  expect(Object.isFrozen(parsed.generation)).toBe(true);
  expect(Object.isFrozen(parsed.generation?.stopSequences)).toBe(true);
  expect(Object.isFrozen(parsed.generation?.providerOptions)).toBe(true);
  expect(Object.isFrozen(parsed.generation?.providerOptions?.nested)).toBe(true);

  const { snapshot } = resolveConfigurationSnapshot(new ResourceRegistry(), {
    definition: { prompt: "Snapshot generation." },
    model,
    generation: { temperature: 0.25, maxTokens: 77, providerOptions: { mode: "test" } },
  });
  expect(snapshot.generation).toEqual({
    temperature: 0.25,
    maxTokens: 77,
    providerOptions: { mode: "test" },
  });
  expect(snapshot.definition).toMatchObject({
    name: "inline",
    description: "inline",
    prompt: "Snapshot generation.",
  });
  expect(snapshot.resources.agent).toBeUndefined();
});
