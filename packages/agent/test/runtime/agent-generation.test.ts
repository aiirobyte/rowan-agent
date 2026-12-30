import { expect, test } from "bun:test";
import type { LlmRequest, StreamFn } from "@rowan-agent/models";
import {
  AgentRuntime,
  InMemoryConfigProvider,
  InMemoryStore,
  ResourceRegistry,
  assertAgentConfiguration,
  brandConfigToken,
  resolveConfigurationSnapshot,
  type AgentConfiguration,
  type AgentGenerationOptions,
} from "../../src/runtime/index";
import type { AgentId } from "../../src/runtime-events";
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
  const runtime = await AgentRuntime.init({ store: new InMemoryStore(), concurrency: 1 });
  try {
    const agentId = await runtime.createAgent({
      definition: { inline: { prompt: "Generation request test." } },
      model,
      generation,
      stream,
    }, { idempotencyKey: "generation-agent" });

    const first = await runtime.start(agentId, {
      content: "Use turn overrides",
      thinkingLevel: "off",
      providerOptions: {
        shared: "turn",
        turnOnly: 1,
        nested: { from: "turn" },
      },
    }, { idempotencyKey: "generation-run-override" });
    await expect(first.wait()).resolves.toMatchObject({ type: "completed" });

    const second = await runtime.start(agentId, "Use configuration generation", {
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

test("generation validates providerOptions, scalar fields, and identity limits", () => {
  const minimal: AgentConfiguration = {
    definition: { inline: { prompt: "Validate me." } },
    model,
  };
  expect(() => assertAgentConfiguration(minimal)).not.toThrow();
  expect(() => assertAgentConfiguration({ ...minimal, identity: "" })).toThrow(/config\.identity/);
  expect(() => assertAgentConfiguration({
    ...minimal,
    generation: { providerOptions: [] as never },
  })).toThrow(/providerOptions/);
  expect(() => assertAgentConfiguration({
    ...minimal,
    generation: { providerOptions: { invalid: undefined } as never },
  })).toThrow(/providerOptions/);
  expect(() => assertAgentConfiguration({
    ...minimal,
    generation: { stopSequences: [1 as never] },
  })).toThrow(/stopSequences/);
  expect(() => assertAgentConfiguration({
    ...minimal,
    generation: { temperature: Number.NaN },
  })).toThrow(/temperature/);
  expect(() => assertAgentConfiguration({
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
    expect(() => assertAgentConfiguration({
      ...minimal,
      generation: { [field]: value } as never,
    })).toThrow(new RegExp(field));
  }
});

test("InMemoryConfigProvider freezes generation and resolveConfigurationSnapshot keeps it canonical", async () => {
  const provider = new InMemoryConfigProvider();
  const agentId = "generation-freeze-agent" as AgentId;
  const signal = new AbortController().signal;
  const config: AgentConfiguration = {
    definition: { inline: { prompt: "Freeze generation." } },
    model,
    generation: {
      temperature: 0.4,
      stopSequences: ["END"],
      providerOptions: { nested: { ok: true } },
    },
  };
  const put = await provider.put({ agentId, config, operationId: "generation-freeze-op", signal });
  expect(put.kind).toBe("stored");
  const token = brandConfigToken(put.kind === "stored" ? put.token : "");
  const resolution = await provider.resolve({ agentId, token, signal });
  expect(resolution.kind).toBe("available");
  if (resolution.kind !== "available") throw new Error("Expected stored generation config");
  expect(resolution.config.generation).toEqual(config.generation);
  expect(Object.isFrozen(resolution.config)).toBe(true);
  expect(Object.isFrozen(resolution.config.generation)).toBe(true);
  expect(Object.isFrozen(resolution.config.generation?.stopSequences)).toBe(true);
  expect(Object.isFrozen(resolution.config.generation?.providerOptions)).toBe(true);
  expect(Object.isFrozen(resolution.config.generation?.providerOptions?.nested)).toBe(true);

  const snapshot = resolveConfigurationSnapshot(new ResourceRegistry(), {
    definition: { inline: { prompt: "Snapshot generation." } },
    model,
    generation: { temperature: 0.25, maxTokens: 77, providerOptions: { mode: "test" } },
  });
  expect(snapshot.generation).toEqual({
    temperature: 0.25,
    maxTokens: 77,
    providerOptions: { mode: "test" },
  });
  expect(snapshot.identity).toMatch(/^auto:[0-9a-f]{32}$/);
  expect(snapshot.definition).toMatchObject({
    name: "inline",
    description: "inline",
    prompt: "Snapshot generation.",
  });
  expect(snapshot.resourceView).toEqual({ agents: [], tools: [], skills: [], phases: [] });
  expect(snapshot.resources.refs.agent).toEqual([]);
});
