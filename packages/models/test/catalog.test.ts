import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { transformPiCatalog } from "../scripts/import-pi-catalog";
import { findCatalogModel, MODELS, resolveCatalogCost } from "../src/catalog";
import { getModel } from "../src/models";
import { createModelStream, registerApiProvider, resolveConfigCost } from "../src/registry";
import type { LlmStreamEvent, Model, ModelConfig } from "../src/protocol";

test("transformPiCatalog pure transform over in-test fixtures (offline)", () => {
  const fixture1 = {
    "openai-completions": {
      "chat:model-a": {
        type: "chat",
        id: "model-a",
        name: "Model A",
        api: "openai-completions",
        provider: "provider-1",
        baseUrl: "https://api.provider-1.example/v1",
        reasoning: false,
        input: ["text"],
        cost: {
          input: 1.5,
          output: 6.0,
          cacheRead: 0.15,
          cacheWrite: 1.0,
          tiers: [
            {
              inputTokensAbove: 50_000,
              input: 3.0,
              output: 12.0,
              cacheRead: 0.3,
              cacheWrite: 2.0,
            },
          ],
        },
        contextWindow: 128_000,
        maxTokens: 8192,
        compat: { someFlag: true },
        thinkingLevelMap: { high: "high" },
      },
      "classifier:non-chat-item": {
        type: "classifier",
        id: "non-chat-item",
        name: "Non Chat Classifier",
        api: "openai-completions",
        baseUrl: "https://api.provider-1.example/v1",
      },
    },
    "unsupported-custom-protocol": {
      "chat:unsupported-item": {
        type: "chat",
        id: "unsupported-item",
        name: "Unsupported Item",
        api: "unsupported-custom-protocol",
        baseUrl: "https://api.provider-1.example/v1",
      },
    },
  };

  const fixture2 = {
    "anthropic-messages": {
      "chat:model-b": {
        type: "chat",
        id: "model-b",
        name: "Model B",
        api: "anthropic-messages",
        provider: "provider-2",
        baseUrl: "https://api.provider-2.example",
        reasoning: true,
        input: ["text", "image"],
        cost: {
          input: 3.0,
          output: 15.0,
          cacheRead: 0.3,
          cacheWrite: 3.75,
        },
        contextWindow: 200_000,
        maxTokens: 16_000,
      },
    },
  };

  const fixture3 = {
    "google-generative-ai": {
      "chat:gemini-fixture": {
        type: "chat",
        id: "gemini-fixture",
        name: "Gemini Fixture",
        api: "google-generative-ai",
        provider: "google",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        reasoning: true,
        input: ["text", "image"],
        cost: {
          input: 1.25,
          output: 5.0,
          cacheRead: 0.125,
          cacheWrite: 0,
        },
        contextWindow: 1_048_576,
        maxTokens: 65_536,
      },
    },
  };

  const catalog = transformPiCatalog({
    "google.json": fixture3,
    "provider-2.json": fixture2,
    "provider-1.json": fixture1,
  });

  // Deterministically sorted: google before provider-1 before provider-2
  expect(Object.keys(catalog)).toEqual(["google", "provider-1", "provider-2"]);
  expect(Object.keys(catalog["provider-1"])).toEqual(["model-a"]);
  expect(Object.keys(catalog["provider-2"])).toEqual(["model-b"]);
  expect(Object.keys(catalog["google"])).toEqual(["gemini-fixture"]);

  // Model-a structure
  expect(catalog["provider-1"]["model-a"]).toEqual({
    id: "model-a",
    name: "Model A",
    protocol: "openai-completions",
    provider: "provider-1",
    baseUrl: "https://api.provider-1.example/v1",
    reasoning: false,
    input: ["text"],
    cost: {
      input: 1.5,
      output: 6.0,
      cacheRead: 0.15,
      cacheWrite: 1.0,
      tiers: [
        {
          inputTokensAbove: 50_000,
          input: 3.0,
          output: 12.0,
          cacheRead: 0.3,
          cacheWrite: 2.0,
        },
      ],
    },
    contextWindow: 128_000,
    maxTokens: 8192,
  });

  // Model-b structure
  expect(catalog["provider-2"]["model-b"]).toEqual({
    id: "model-b",
    name: "Model B",
    protocol: "anthropic-messages",
    provider: "provider-2",
    baseUrl: "https://api.provider-2.example",
    reasoning: true,
    input: ["text", "image"],
    cost: {
      input: 3.0,
      output: 15.0,
      cacheRead: 0.3,
      cacheWrite: 3.75,
    },
    contextWindow: 200_000,
    maxTokens: 16_000,
  });

  // Google/Gemini API maps to Rowan's gemini-compatible protocol
  expect(catalog["google"]["gemini-fixture"]).toEqual({
    id: "gemini-fixture",
    name: "Gemini Fixture",
    protocol: "gemini-compatible",
    provider: "google",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    reasoning: true,
    input: ["text", "image"],
    cost: {
      input: 1.25,
      output: 5.0,
      cacheRead: 0.125,
      cacheWrite: 0,
    },
    contextWindow: 1_048_576,
    maxTokens: 65_536,
  });
});

test("resolveConfigCost stays lightweight without a catalog", () => {
  const config: ModelConfig = {
    id: "deepseek-flash",
    provider: "deepseek",
    protocol: "openai-completions",
    baseUrl: "https://api.deepseek.com",
    apiKey: "test-key",
  };
  expect(resolveConfigCost(config)).toEqual({
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
  });
  expect(resolveConfigCost({ ...config, cost: { input: 0.5 } })).toEqual({
    input: 0.5,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
  });
});

test("resolveConfigCost uses an explicitly supplied catalog", () => {
  const config: ModelConfig = {
    id: "deepseek-flash",
    provider: "deepseek",
    protocol: "openai-completions",
    baseUrl: "https://custom-proxy.example.com",
    apiKey: "test-key",
  };
  expect(resolveConfigCost(config, MODELS)).toEqual({
    input: 0.3,
    output: 1.2,
    cacheRead: 0.006,
    cacheWrite: 0,
  });
});

test("Price fallback: by baseUrl host when provider is custom/unmatched", () => {
  const config: ModelConfig = {
    id: "deepseek-flash",
    provider: "mori-custom-proxy",
    protocol: "openai-completions",
    baseUrl: "https://api.deepseek.com/v1",
    apiKey: "test-key",
  };

  const cost = resolveCatalogCost(config);
  expect(cost.input).toBe(0.3);
  expect(cost.output).toBe(1.2);
  expect(cost.cacheRead).toBe(0.006);
});

test("Price fallback: host-supplied cost always wins over catalog", () => {
  const config: ModelConfig = {
    id: "deepseek-flash",
    provider: "deepseek",
    protocol: "openai-completions",
    baseUrl: "https://api.deepseek.com",
    apiKey: "test-key",
    cost: {
      input: 99,
      output: 199,
      cacheRead: 9,
      cacheWrite: 19,
    },
  };

  const cost = resolveCatalogCost(config);
  expect(cost.input).toBe(99);
  expect(cost.output).toBe(199);
  expect(cost.cacheRead).toBe(9);
  expect(cost.cacheWrite).toBe(19);
});

test("Price fallback: local gateway stays zero", () => {
  const config1: ModelConfig = {
    id: "deepseek-flash",
    provider: "local-proxy",
    protocol: "openai-completions",
    baseUrl: "http://127.0.0.1:11434/v1",
    apiKey: "test-key",
  };
  expect(resolveCatalogCost(config1)).toEqual({
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
  });

  const config2: ModelConfig = {
    id: "deepseek-flash",
    provider: "local-proxy",
    protocol: "openai-completions",
    baseUrl: "http://localhost:8080",
    apiKey: "test-key",
  };
  expect(resolveCatalogCost(config2)).toEqual({
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
  });
});

test("the built-in catalog includes Google/Gemini and prices but does not register models", () => {
  expect(MODELS.deepseek?.["deepseek-flash"]?.cost.input).toBe(0.3);
  const googleModels = Object.values(MODELS.google ?? {});
  expect(googleModels.length).toBeGreaterThan(0);
  expect(googleModels.every((model) => model.protocol === "gemini-compatible")).toBe(true);
  expect(googleModels.some((model) => /gemini/i.test(model.id))).toBe(true);
  expect(MODELS.google?.["gemini-2.5-pro"]?.cost.input).toBe(1.5);
  expect(getModel("deepseek", "deepseek-flash")).toBeUndefined();
});

test("Price fallback: an all-zero host cost keeps the model free", () => {
  const cost = resolveCatalogCost({
    id: "deepseek-flash",
    provider: "deepseek",
    protocol: "openai-completions",
    baseUrl: "https://api.deepseek.com",
    apiKey: "test-key",
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  });
  expect(cost.input).toBe(0);
  expect(cost.output).toBe(0);
});

test("Price fallback: by provider + id even through a proxy baseUrl", () => {
  const cost = resolveCatalogCost({
    id: "deepseek-flash",
    provider: "deepseek",
    protocol: "openai-completions",
    baseUrl: "https://custom-proxy.example.com",
    apiKey: "test-key",
  });
  expect(cost).toEqual({ input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 });
});

test("Price fallback: each host rate overrides only its own catalog field", () => {
  const cost = resolveCatalogCost({
    id: "deepseek-flash",
    provider: "deepseek",
    protocol: "openai-completions",
    baseUrl: "https://api.deepseek.com",
    apiKey: "test-key",
    cost: { input: 0.5 },
  });
  expect(cost).toEqual({ input: 0.5, output: 1.2, cacheRead: 0.006, cacheWrite: 0 });
});

test("findCatalogModel matches provider/id and baseUrl host", () => {
  expect(findCatalogModel({
    id: "deepseek-flash",
    provider: "deepseek",
    protocol: "openai-completions",
    baseUrl: "https://custom-proxy.example.com",
  })?.cost.input).toBe(0.3);
  expect(findCatalogModel({
    id: "deepseek-flash",
    provider: "mori-custom-proxy",
    protocol: "openai-completions",
    baseUrl: "https://api.deepseek.com/v1",
  })?.cost.input).toBe(0.3);
  expect(findCatalogModel({
    id: "deepseek-flash",
    provider: "local-proxy",
    protocol: "openai-completions",
    baseUrl: "http://127.0.0.1:11434/v1",
  })).toBeUndefined();
});

test("catalog subpath isolates models.generated.ts from the main and providers entries", async () => {
  const buildInMemory = (entrypoint: string) => {
    const options: Parameters<typeof Bun.build>[0] & { write: boolean } = {
      entrypoints: [join(import.meta.dir, entrypoint)],
      target: "node",
      format: "esm",
      metafile: true,
      write: false,
    };
    return Bun.build(options);
  };
  const [main, providers, catalog] = await Promise.all([
    buildInMemory("../src/index.ts"),
    buildInMemory("../src/providers/index.ts"),
    buildInMemory("../src/catalog.ts"),
  ]);
  expect(main.success).toBe(true);
  expect(providers.success).toBe(true);
  expect(catalog.success).toBe(true);

  const mainInputs = Object.keys(main.metafile?.inputs ?? {});
  const providerInputs = Object.keys(providers.metafile?.inputs ?? {});
  const catalogInputs = Object.keys(catalog.metafile?.inputs ?? {});
  expect(mainInputs.some((path) => path.endsWith("models.generated.ts"))).toBe(false);
  expect(providerInputs.some((path) => path.endsWith("models.generated.ts"))).toBe(false);
  expect(catalogInputs.some((path) => path.endsWith("models.generated.ts"))).toBe(true);

  const mainOutput = await main.outputs[0]!.text();
  expect(mainOutput).not.toContain("gemini-2.5-pro");
  expect(mainOutput).not.toContain("Ling-2.6-1T");
});

test("package exports expose the catalog subpath", async () => {
  const pkg = JSON.parse(
    await readFile(join(import.meta.dir, "../package.json"), "utf8"),
  ) as { exports: Record<string, unknown> };
  expect(pkg.exports["./catalog"]).toEqual({
    types: "./dist/catalog.d.ts",
    import: "./dist/catalog.js",
    require: "./dist/catalog.cjs",
  });
});

test("createModelStream accepts catalog via ModelStreamOptions", async () => {
  const seen: Model[] = [];
  registerApiProvider({
    protocol: "test-catalog-stream",
    stream: (model) => {
      seen.push(model);
      return (async function* (): AsyncGenerator<LlmStreamEvent> {
        yield { type: "done", response: { content: "", stopReason: "end_turn" } };
      })();
    },
  });
  const config: ModelConfig = {
    id: "deepseek-flash",
    provider: "deepseek",
    protocol: "test-catalog-stream",
    baseUrl: "https://api.deepseek.com",
  };
  const request = {
    model: { provider: "deepseek", id: "deepseek-flash" },
    messages: [{ role: "user" as const, content: "hi" }],
  };
  for await (const _event of createModelStream(config, { catalog: MODELS })(request, {})) {
    // drain
  }
  for await (const _event of createModelStream(config)(request, {})) {
    // drain
  }
  expect(seen).toHaveLength(2);
  expect(seen[0]?.cost.input).toBe(0.3);
  expect(seen[1]?.cost.input).toBe(0);
});
