import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Type from "typebox";
import { getModel } from "@mori-ai/models";
import { clearModels } from "../../models/src/models";
import {
  createExtensionRunner,
  createEventBus,
} from "../src/extensions";
import { loadExtensionsFromPath, loadExtensionFromFactory } from "../src/extensions/loader";
import type { ExtensionAPI, LoadedExtension } from "../src/extensions";

const phaseFixture = (name: string): string => `${process.cwd()}/packages/agent/test/fixtures/phases/${name}`;

test("loadExtensionFromFactory creates a LoadedExtension object", () => {
  const extension = loadExtensionFromFactory(async (ctx) => {
    await ctx.phases.register(phaseFixture("custom"));
  }, process.cwd(), "<test:factory>");

  expect(extension.path).toBe("<test:factory>");
  expect(extension.name).toBe("<test:factory>");
});

test("ExtensionRunner loads extensions and registers phases", async () => {
  const runner = createExtensionRunner();

  const ext: LoadedExtension = {
    path: "<test>",
    name: "test",
    factory: async (ctx) => {
      await ctx.phases.register(phaseFixture("test-phase"));
    },
  };

  await runner.loadExtensions([ext]);
  runner.bind();

  const phases = runner.getRegisteredPhases();
  expect(phases.length).toBeGreaterThan(0);
  expect(phases.some((p) => p.definition.name === "test-phase")).toBe(true);
});

test("ExtensionAPI utils provide helper functions", async () => {
  let capturedCtx: ExtensionAPI | null = null;

  const runner = createExtensionRunner();
  const ext: LoadedExtension = {
    path: "<test>",
    name: "test",
    factory: (ctx) => {
      capturedCtx = ctx;
    },
  };

  await runner.loadExtensions([ext]);

  expect(capturedCtx).not.toBeNull();
  expect(Object.keys(capturedCtx!).sort()).toEqual([
    "agents", "config", "context", "events", "hooks", "models", "phases", "skills", "state", "tools",
  ]);
});

test("loadExtensionsFromPath loads TypeScript extensions from a directory", async () => {
  const root = await mkdtemp(join(tmpdir(), "rowan-extension-loader-"));
  try {
    const extDir = join(root, ".rowan", "extensions", "echo");
    await mkdir(extDir, { recursive: true });
    await writeFile(join(extDir, "package.json"), JSON.stringify({
      name: "rowan-test-extension",
      rowan: { extensions: ["./index.ts"] },
    }));
    await writeFile(join(extDir, "index.ts"), `
      import type { ExtensionFactory } from "@mori-ai/rowan-agent";
      const extension: ExtensionFactory = async (ctx) => {
        await ctx.phases.register("./phase");
      };
      export default extension;
    `);
    await mkdir(join(extDir, "phase"), { recursive: true });
    await writeFile(join(extDir, "phase", "PHASE.md"), `---
name: echo
description: Echo test phase.
---
Echo.
`);
    await writeFile(join(extDir, "phase", "index.ts"), `
      export async function run() {
        return { message: "Loaded extension", route: "stop" };
      }
    `);

    const result = await loadExtensionsFromPath(join(root, ".rowan", "extensions"));

    expect(result.errors).toEqual([]);
    expect(result.extensions).toHaveLength(1);
    expect(result.extensions[0]?.name).toBe("echo");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("loadExtensionsFromPath reports invalid extension factories", async () => {
  const root = await mkdtemp(join(tmpdir(), "rowan-extension-loader-bad-"));
  try {
    const extensionsDir = join(root, ".rowan", "extensions");
    await mkdir(extensionsDir, { recursive: true });
    await writeFile(join(extensionsDir, "bad.ts"), "export default 123;");

    const result = await loadExtensionsFromPath(extensionsDir);

    expect(result.extensions).toEqual([]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]?.path).toContain("bad.ts");
    expect(result.errors[0]?.error).toContain("valid factory");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("before_tool_call hook can block tool execution", async () => {
  const runner = createExtensionRunner();

  const ext: LoadedExtension = {
    path: "<test>",
    name: "test",
    factory: (ctx) => {
      ctx.hooks.on("before_tool_call", (event) => {
        if (event.tool.name === "blocked") {
          return { allow: false, reason: "Not allowed" };
        }
        return { allow: true };
      });
    },
  };

  await runner.loadExtensions([ext]);
  runner.bind();

  const tool = {
    name: "blocked",
    description: "Test tool",
    version: "1",
    parameters: Type.Object({}),
    execute: async () => ({ ok: true as const, content: "ok" }),
  };

  const result = await runner.emitBeforeToolCall(tool, {});
  expect(result.allow).toBe(false);
  expect(result.reason).toBe("Not allowed");
});

test("ExtensionAPI tools.register registers LLM-callable tools", async () => {
  const runner = createExtensionRunner();

  const ext: LoadedExtension = {
    path: "<test:tool>",
    name: "test-tool",
    factory: (ctx) => {
      ctx.tools.register({
        name: "search_docs",
        description: "Search documentation",
        version: "1",
        parameters: { type: "object", properties: { query: { type: "string" } } },
        execute: async () => {
          return { content: [{ type: "text", text: "result" }] };
        },
      });
    },
  };

  await runner.loadExtensions([ext]);
  runner.bind();

  const tools = runner.getAllRegisteredTools();
  expect(tools).toHaveLength(1);
  expect(tools[0]!.definition.name).toBe("search_docs");
  expect(tools[0]!.definition.description).toBe("Search documentation");

  const toolDef = runner.getToolDefinition("search_docs");
  expect(toolDef).toBeDefined();
  expect(toolDef!.name).toBe("search_docs");

  expect(runner.getToolDefinition("nonexistent")).toBeUndefined();
});

test("ExtensionAPI models.registerProvider preserves model transport configuration", async () => {
  clearModels();
  const runner = createExtensionRunner();
  const ext: LoadedExtension = {
    path: "<test:provider>",
    name: "test-provider",
    factory: (ctx) => {
      ctx.models.registerProvider({
        id: "extension-provider",
        baseUrl: "https://provider.example/v1",
        apiKey: "extension-key",
        protocol: "openai-completions",
        headers: { "x-tenant": "tenant-1" },
        timeoutMs: 1_000,
        maxRetries: 4,
        retryDelayMs: 25,
        models: [{
          id: "extension-model",
          protocol: "openai-completions",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 8_192,
          maxTokens: 1_024,
        }],
      });
    },
  };

  try {
    await runner.loadExtensions([ext]);
    runner.bind();

    expect(getModel("extension-provider", "extension-model")).toMatchObject({
      apiKey: "extension-key",
      headers: { "x-tenant": "tenant-1" },
      timeoutMs: 1_000,
      maxRetries: 4,
      retryDelayMs: 25,
    });
  } finally {
    clearModels();
  }
});

test("EventBus supports pub/sub communication", () => {
  const bus = createEventBus();
  const received: unknown[] = [];

  const unsub = bus.on("test:event", (data) => {
    received.push(data);
  });

  bus.emit("test:event", { value: 42 });
  bus.emit("test:event", "hello");

  expect(received).toEqual([{ value: 42 }, "hello"]);

  unsub();
  bus.emit("test:event", "after");
  expect(received).toEqual([{ value: 42 }, "hello"]);
});

test("EventBus is shared across extensions via api.events", async () => {
  const runner = createExtensionRunner();
  const received: string[] = [];

  const ext1: LoadedExtension = {
    path: "<test:ext1>",
    name: "ext1",
    factory: (ctx) => {
      ctx.events.on("custom:event", (msg) => {
        received.push(`ext1:${msg}`);
      });
    },
  };

  const ext2: LoadedExtension = {
    path: "<test:ext2>",
    name: "ext2",
    factory: (ctx) => {
      ctx.events.emit("custom:event", "hello");
    },
  };

  await runner.loadExtensions([ext1, ext2]);

  expect(received).toEqual(["ext1:hello"]);
});

test("ExtensionRunner.onError collects structured errors", async () => {
  const runner = createExtensionRunner();
  const errors: Array<{ extensionPath: string; event: string; error: string }> = [];

  runner.onError((err) => {
    errors.push({ extensionPath: err.extensionPath, event: err.event, error: err.error });
  });

  runner.emitError({
    extensionPath: "<test>",
    event: "test_event",
    error: "Something went wrong",
  });

  expect(errors).toHaveLength(1);
  expect(errors[0]!.extensionPath).toBe("<test>");
  expect(errors[0]!.event).toBe("test_event");
  expect(errors[0]!.error).toBe("Something went wrong");
});

test("ExtensionAPI tool namespace registers and unregisters LLM-callable tools", async () => {
  const runner = createExtensionRunner();
  let capturedApi: ExtensionAPI | null = null;
  const ext: LoadedExtension = {
    path: "<test:dynamic-tool>",
    name: "dynamic-tool",
    factory: (api) => {
      capturedApi = api;
      api.tools.register({
        name: "test_dynamic_tool",
        description: "Dynamic test tool",
        version: "1",
        parameters: Type.Object({ text: Type.String() }) as unknown as Record<string, unknown>,
        execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
      });
    },
  };

  await runner.loadExtensions([ext]);
  expect(runner.getToolDefinition("test_dynamic_tool")).toBeDefined();
  expect(runner.getAllRegisteredTools().map((t) => t.definition.name)).toContain("test_dynamic_tool");

  capturedApi!.tools.unregister("test_dynamic_tool");
  expect(runner.getToolDefinition("test_dynamic_tool")).toBeUndefined();
  expect(runner.getAllRegisteredTools().map((t) => t.definition.name)).not.toContain("test_dynamic_tool");
});

test("ExtensionAPI phase namespace registers and unregisters programmatic Phase objects", async () => {
  const runner = createExtensionRunner();
  let capturedApi: ExtensionAPI | null = null;
  const ext: LoadedExtension = {
    path: "<test:dynamic-phase>",
    name: "dynamic-phase",
    factory: async (api) => {
      capturedApi = api;
      await api.phases.register({
        name: "custom-programmatic-phase",
        description: "A programmatic phase",
        run: async () => {},
      } as any);
    },
  };

  await runner.loadExtensions([ext]);
  expect(runner.getRegisteredPhases().find((p) => p.definition.name === "custom-programmatic-phase")).toBeDefined();
  expect(runner.getRegisteredPhases().find((p) => p.definition.name === "custom-programmatic-phase")?.definition.name).toBe("custom-programmatic-phase");

  capturedApi!.phases.unregister("custom-programmatic-phase");
  expect(runner.getRegisteredPhases().find((p) => p.definition.name === "custom-programmatic-phase")).toBeUndefined();
});

test("ExtensionAPI skills namespace registers and unregisters Skill objects and replaces existing names", async () => {
  const runner = createExtensionRunner();
  let capturedApi: ExtensionAPI | null = null;
  const ext: LoadedExtension = {
    path: "<test:dynamic-skill>",
    name: "dynamic-skill",
    factory: async (api) => {
      capturedApi = api;
      await api.skills.register({
        name: "custom-skill-v1",
        description: "Initial description",
        filePath: "/test/v1/SKILL.md",
        baseDir: "/test/v1",
        content: "v1 content",
      });
    },
  };

  await runner.loadExtensions([ext]);
  expect(runner.getSkills().find((s) => s.name === "custom-skill-v1")).toBeDefined();
  expect(runner.getSkills().find((s) => s.name === "custom-skill-v1")?.description).toBe("Initial description");

  // Re-registering existing name replaces it
  await capturedApi!.skills.register({
    name: "custom-skill-v1",
    description: "Replaced description",
    filePath: "/test/v2/SKILL.md",
    baseDir: "/test/v2",
    content: "v2 content",
  });
  expect(runner.getSkills().find((s) => s.name === "custom-skill-v1")?.description).toBe("Replaced description");
  expect(runner.getSkills().length).toBe(1);

  // Unregister removes it
  capturedApi!.skills.unregister("custom-skill-v1");
  expect(runner.getSkills().find((s) => s.name === "custom-skill-v1")).toBeUndefined();
  expect(runner.getSkills().length).toBe(0);
});

test("api.hooks.on returns an unsubscribe function", async () => {
  const runner = createExtensionRunner();
  let off: (() => void) | undefined;
  await runner.loadExtensions([{
    path: "<test:hook-off>",
    name: "hook-off",
    factory: (api) => {
      off = api.hooks.on("before_tool_call", () => ({ allow: false }));
    },
  }]);
  expect(typeof off).toBe("function");
  off!();
  await runner.close();
});

