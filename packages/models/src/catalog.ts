import { MODELS } from "./models.generated";
import {
  findCatalogModel as findCatalogModelIn,
  resolveConfigCost,
} from "./registry";
import type { Model, ModelCatalog, ModelConfig, ModelCost } from "./protocol";

export { MODELS };

/** Find a catalog model by provider/id, then by configured baseUrl host. */
export function findCatalogModel(
  config: ModelConfig,
  catalog: ModelCatalog = MODELS,
): Model | undefined {
  return findCatalogModelIn(config, catalog);
}

/** Resolve model cost from the static catalog, with host-supplied rate overrides. */
export function resolveCatalogCost(
  config: ModelConfig,
  catalog: ModelCatalog = MODELS,
): ModelCost {
  return resolveConfigCost(config, catalog);
}
