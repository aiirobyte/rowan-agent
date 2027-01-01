import { basename } from "node:path";
import type { Skill } from "../protocol/agent";
import {
  discoverFileResources,
  readResourceMarkdown,
  scanChildContainer,
  scanResourceBoundary,
  type ParsedResource,
  type ResourceLoadOptions,
  type ResourceLoadResult,
  type ResourceOwner,
  type ResourceParseContext,
  type ResourceScan,
} from "./loader";
import { validateResourceHeader } from "./resource-validation";

async function parseSkill(context: ResourceParseContext): Promise<ParsedResource<Skill>> {
  const { directory, markerPath, relativeMarkerPath, owners, kind } = context;
  const markdown = await readResourceMarkdown(context);
  if ("diagnostic" in markdown) return { skipped: [markdown.diagnostic] };

  const metadata = markdown.loaded.frontmatter as Record<string, unknown>;
  const id = basename(directory);
  const frontmatterName = typeof metadata.name === "string" ? metadata.name.trim() : "";
  const name = frontmatterName || id;
  const header = validateResourceHeader({
    kind,
    name,
    id,
    description: metadata.description,
    requireDescription: true,
    path: relativeMarkerPath,
    owners,
  });
  if (header.skipped.length > 0) return { skipped: header.skipped };
  const { selfOwner, warnings } = header;

  const skill: Skill = {
    name,
    description: header.description!,
    filePath: markerPath,
    baseDir: directory,
    content: markdown.loaded.body,
    disableAutoInvocation: metadata["disable-auto-invocation"] === true
      || metadata["disable-model-invocation"] === true,
    disableImplicitInvocation: metadata["disable-implicit-invocation"] === true,
    ...(metadata["disable-model-invocation"] === true
      ? { disableModelInvocation: true }
      : {}),
  };

  await scanResourceBoundary(context, selfOwner);
  return { value: skill, name, warnings };
}

/**
 * Load the Skills inside a `skills/` container owned by an Agent or Phase.
 * The returned array is sorted by name.
 */
export async function loadSkillContainer(
  scan: ResourceScan,
  containerDir: string,
  owners: readonly ResourceOwner[],
): Promise<Skill[]> {
  const skills = await scanChildContainer(scan, "skill", containerDir, owners, parseSkill);
  return [...skills].sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
}

export function loadSkill(
  path: string,
  options?: ResourceLoadOptions,
): Promise<ResourceLoadResult<Skill>> {
  return discoverFileResources({ kind: "skill", path, plural: false, options, parse: parseSkill });
}

export function loadSkills(
  path: string,
  options?: ResourceLoadOptions,
): Promise<ResourceLoadResult<Skill>> {
  return discoverFileResources({ kind: "skill", path, plural: true, options, parse: parseSkill });
}
