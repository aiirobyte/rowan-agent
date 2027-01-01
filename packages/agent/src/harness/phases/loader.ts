import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import type { PhaseDefinition, PhaseInput } from "./types";
import { parsePhaseInput } from "./input";
import { optionalStringList, normalizeAgentDefinition } from "../definitions";
import { normalizeDefinitionMetadata } from "../definition-metadata";
import { formatResourceOutput } from "../context/resource-formatter";
import {
  discoverFileResources,
  readResourceMarkdown,
  resourceRelativePath,
  scanResourceBoundary,
  type ParsedResource,
  type ResourceLoadOptions,
  type ResourceLoadResult,
  type ResourceOwner,
  type ResourceParseContext,
} from "../loader";
import {
  validatePhaseTarget,
  validateResourceHeader,
  type ResourceDiagnostic,
} from "../resource-validation";
import { loadSkillContainer } from "../skills";

/** Format phase content for LLM consumption using unified XML format. */
export function readPhaseContent(phase: PhaseDefinition): string {
  return formatResourceOutput({
    type: "phase",
    name: phase.name,
    location: phase.filePath,
    content: phase.content,
    baseDir: phase.baseDir,
  });
}

export async function parsePhase(context: ResourceParseContext): Promise<ParsedResource<PhaseDefinition>> {
  const { scan, directory, markerPath, relativeMarkerPath, owners, kind } = context;
  const markdown = await readResourceMarkdown(context);
  if ("diagnostic" in markdown) return { skipped: [markdown.diagnostic] };

  const metadata = { ...(markdown.loaded.frontmatter as Record<string, unknown>) };
  const directoryName = basename(directory);
  if (typeof metadata.name === "string") {
    metadata.name = metadata.name.trim();
  }
  if (typeof metadata.description === "string") {
    metadata.description = metadata.description.trim();
  }
  const frontmatterName = typeof metadata.name === "string" ? metadata.name : undefined;

  const metadataResolution = normalizeDefinitionMetadata("phase", metadata);
  const invalidMetadata = metadataResolution.problems.find((problem) => problem.code !== "non_json_value");
  if (invalidMetadata) {
    return {
      skipped: [{
        kind: "invalid",
        code: "invalid_metadata",
        resourceKind: kind,
        path: relativeMarkerPath,
        ...(frontmatterName === undefined ? {} : { name: frontmatterName }),
        ...(owners.length > 0 ? { owners } : {}),
        message: invalidMetadata.message,
      }],
    };
  }

  const warnings: ResourceDiagnostic[] = [];
  for (const problem of metadataResolution.problems) {
    if (problem.code !== "non_json_value") continue;
    warnings.push({
      kind: "invalid",
      code: "invalid_metadata",
      resourceKind: kind,
      path: relativeMarkerPath,
      ...(frontmatterName === undefined ? {} : { name: frontmatterName }),
      message: problem.message,
    });
  }

  let definition;
  let promptGuidelines: readonly string[] | undefined;
  try {
    definition = normalizeAgentDefinition(metadataResolution.fields, markdown.loaded.body, {
      fallbackName: directoryName,
    });
    promptGuidelines = optionalStringList(metadata["prompt-guidelines"], "prompt-guidelines");
  } catch (error) {
    return {
      skipped: [{
        kind: "invalid",
        code: "invalid_metadata",
        resourceKind: kind,
        path: relativeMarkerPath,
        ...(frontmatterName === undefined ? {} : { name: frontmatterName }),
        ...(owners.length > 0 ? { owners } : {}),
        message: error instanceof Error ? error.message : String(error),
      }],
    };
  }

  let input: PhaseInput | undefined;
  try {
    input = parsePhaseInput(metadata.input);
  } catch (error) {
    return {
      skipped: [{
        kind: "invalid",
        code: "invalid_metadata",
        resourceKind: kind,
        path: relativeMarkerPath,
        ...(frontmatterName === undefined ? {} : { name: frontmatterName }),
        ...(owners.length > 0 ? { owners } : {}),
        message: error instanceof Error ? error.message : String(error),
      }],
    };
  }

  const name = definition.name;
  const header = validateResourceHeader({
    kind,
    name,
    id: directoryName,
    description: definition.description,
    requireDescription: false,
    path: relativeMarkerPath,
    owners,
  });
  if (header.skipped.length > 0) return { skipped: header.skipped, warnings: [...warnings, ...header.warnings] };
  warnings.push(...header.warnings);
  const { selfOwner, chain } = header;
  const targetProblems = validatePhaseTarget(metadata.target);
  if (targetProblems.length > 0) {
    warnings.push({
      kind: "invalid",
      code: "invalid_metadata",
      resourceKind: kind,
      path: relativeMarkerPath,
      name,
      owners: chain,
      message: targetProblems.join("; "),
    });
  }

  const phase: PhaseDefinition = {
    name,
    description: header.description ?? name,
    ...(definition.tools === undefined ? {} : { tools: [...definition.tools] }),
    ...(typeof metadata.target === "string" ? { target: metadata.target } : {}),
    ...(promptGuidelines === undefined ? {} : { promptGuidelines: [...promptGuidelines] }),
    ...(input === undefined ? {} : { input }),
    ...(typeof metadata.isolated === "boolean" ? { isolated: metadata.isolated } : {}),
    filePath: markerPath,
    baseDir: directory,
    content: definition.prompt,
    ...(definition.model === undefined ? {} : { model: definition.model }),
    disableAutoInvocation: metadata["disable-auto-invocation"] === true,
    disableImplicitInvocation: metadata["disable-implicit-invocation"] === true,
    ...(metadataResolution.metadata ? { metadata: metadataResolution.metadata } : {}),
  };

  const boundary = await scanResourceBoundary(context, selfOwner);
  const executable = ["index.ts", "index.js"].find((candidate) => existsSync(join(directory, candidate)));
  if (executable && !scan.allowExecutablePhases) {
    warnings.push({
      kind: "invalid",
      code: "executable_disabled",
      resourceKind: "phase",
      path: resourceRelativePath(scan, join(directory, executable)),
      name,
      owners: chain,
      message: `Phase module "${executable}" is disabled.`,
    });
  }
  const bundledSkills = boundary.skillsContainer
    ? await loadSkillContainer(scan, boundary.skillsContainer, chain)
    : [];
  if (bundledSkills.length > 0) {
    return {
      value: { ...phase, bundledSkills },
      name,
      warnings,
    };
  }

  return { value: phase, name, warnings };
}

export function loadPhase(
  path: string,
  options?: ResourceLoadOptions,
): Promise<ResourceLoadResult<PhaseDefinition>> {
  return discoverFileResources({ kind: "phase", path, plural: false, options, parse: parsePhase });
}

export function loadPhases(
  path: string,
  options?: ResourceLoadOptions,
): Promise<ResourceLoadResult<PhaseDefinition>> {
  return discoverFileResources({ kind: "phase", path, plural: true, options, parse: parsePhase });
}
