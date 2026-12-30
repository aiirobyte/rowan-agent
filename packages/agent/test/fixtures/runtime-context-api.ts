import type { ExtensionAPI } from "../../src/extensions/api";
import { AgentRuntime, type AgentRuntimeOptions } from "../../src/runtime";

export async function initRuntimeWithContextApi(
  options: Omit<AgentRuntimeOptions, "bootstrap">,
): Promise<{ runtime: AgentRuntime; extensionApi: ExtensionAPI }> {
  let extensionApi: ExtensionAPI | undefined;
  const runtime = await AgentRuntime.init({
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
