import { createModelStream } from "@rowan-agent/models";
import type { ModelConfig, ModelRef, StreamFn } from "@rowan-agent/models";
import type { AgentConfiguration, ConfigurationSnapshot } from "./configuration-snapshot";

let modelCatalogPromise: Promise<typeof import("@rowan-agent/models/catalog")> | undefined;

function loadModelCatalog() {
  if (!modelCatalogPromise) {
    modelCatalogPromise = import("@rowan-agent/models/catalog").catch((error) => {
      modelCatalogPromise = undefined;
      throw error;
    });
  }
  return modelCatalogPromise;
}

function isModelConfig(model: AgentConfiguration["model"]): model is ModelConfig {
  return "protocol" in model && typeof model.protocol === "string";
}

export type ResolvedSnapshotStream = Readonly<{
  model: ModelRef;
  stream: StreamFn;
}>;

/** Resolve the exact model stream used by both durable Runs and ephemeral runOnce calls. */
export async function resolveSnapshotStream(
  snapshot: Pick<ConfigurationSnapshot, "model" | "stream">,
): Promise<ResolvedSnapshotStream> {
  const model = snapshot.model;
  if (snapshot.stream) {
    return { model: model as ModelRef, stream: snapshot.stream };
  }
  const catalog = (await loadModelCatalog()).MODELS;
  if (isModelConfig(model)) {
    return {
      model: { provider: model.provider, id: model.id },
      stream: createModelStream(model, { catalog }),
    };
  }
  return {
    model: { provider: model.provider, id: model.id },
    stream: createModelStream(undefined, { catalog }),
  };
}
