import type { ExtensionAPI } from "../../src/extensions/api";
import type { AgentRuntime } from "../../src/runtime";
import { initTestRuntime } from "./configuration";

export async function initRuntimeWithContextApi(
  options: Omit<Parameters<typeof initTestRuntime>[0], "bootstrap">,
): Promise<{ runtime: AgentRuntime; extensionApi: ExtensionAPI }> {
  let extensionApi: ExtensionAPI | undefined;
  const runtime = await initTestRuntime({
    ...options,
    bootstrap: async (registry) => {
      await registry.loadExtensions([{
        path: "<test-context-api>",
        name: "test-context-api",
        factory: (api) => {
          extensionApi = api;
        },
      }]);
    },
  });
  if (!extensionApi) {
    await runtime.close();
    throw new Error("Test extension API was not initialized");
  }
  return { runtime, extensionApi };
}
