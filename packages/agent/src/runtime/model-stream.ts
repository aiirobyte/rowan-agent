import { createModelStream } from "@mori-ai/models";
import type { ModelRef, StreamFn } from "@mori-ai/models";

let modelCatalogPromise: Promise<typeof import("@mori-ai/models/catalog")> | undefined;

function loadModelCatalog() {
  if (!modelCatalogPromise) {
    modelCatalogPromise = import("@mori-ai/models/catalog").catch((error) => {
      modelCatalogPromise = undefined;
      throw error;
    });
  }
  return modelCatalogPromise;
}

export type ResolvedSnapshotStream = Readonly<{
  model: ModelRef;
  stream: StreamFn;
  contextWindow?: number;
}>;

/** Resolve one catalog model stream when no host ModelStreamResolver handles it. */
export async function resolveCatalogModelStream(
  model: ModelRef,
): Promise<ResolvedSnapshotStream> {
  const catalog = (await loadModelCatalog()).MODELS;
  const entry = catalog[model.provider]?.[model.id];
  return {
    model: { provider: model.provider, id: model.id },
    stream: createModelStream(undefined, { catalog }),
    ...(entry?.contextWindow === undefined ? {} : { contextWindow: entry.contextWindow }),
  };
}
