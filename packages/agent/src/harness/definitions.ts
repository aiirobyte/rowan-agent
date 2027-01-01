import { parseModelRef, type ModelRef } from "@mori-ai/models";
import { basename } from "node:path";
import {
  discoverFileResources,
  parseFrontmatter,
  readResourceMarkdown,
  scanResourceBoundary,
  type ParsedResource,
  type ResourceLoadOptions,
  type ResourceLoadResult,
  type ResourceOwner,
  type ResourceParseContext,
} from "./loader";
import type { Skill } from "../protocol";
import type { JsonValue } from "../runtime-events";
import { isJsonValue } from "../runtime/json";
import { normalizeDefinitionMetadata } from "./definition-metadata";
import { normalizeSelectionEntries, type ResourceSelectionKind } from "./resource-selection";
import { validateResourceHeader, type ResourceDiagnostic } from "./resource-validation";
import { loadSkillContainer } from "./skills";
import { parsePhase } from "./phases/loader";
import { scanChildContainer } from "./loader";
import type { PhaseDefinition } from "./phases/types";

export type PhaseSelectionInput =
  | readonly string[]
  | Readonly<{
      entry?: string | null;
      select?: readonly string[];
    }>;

export type PhaseSelection = Readonly<{
  entry?: string | null;
  select?: readonly string[];
}>;

export type AgentDefinition = Readonly<{
  name: string;
  description: string;
  prompt: string;
  tools?: readonly string[];
  skills?: readonly string[];
  /** Host-supplied Skills private to this Agent Definition/Bundle. */
  bundledSkills?: readonly Skill[];
  /** Phases bundled inside this Agent's `phases/<id>/PHASE.md` container. */
  bundledPhases?: readonly PhaseDefinition[];
  phases?: PhaseSelection;
  contexts?: readonly string[];
  model?: ModelRef;
  /** Host-defined values from unrecognized definition frontmatter. */
  metadata?: Readonly<Record<string, JsonValue>>;
}>;

export function assertAgentDefinition(value: unknown): asserts value is AgentDefinition {
  if (!isRecord(value)) throw new TypeError("config.definition is invalid");
  requiredString(value.name, "definition.name");
  requiredString(value.description, "definition.description");
  requiredString(value.prompt, "definition.prompt");
  normalizeDefinitionResources(value, "definition");
}

function normalizeDefinitionResources(
  value: Record<string, unknown>,
  field: string,
): Omit<AgentDefinition, "name" | "description" | "prompt"> {
  const tools = optionalResourceSelectionList(value.tools, `${field}.tools`, "Tool");
  const skills = optionalResourceSelectionList(value.skills, `${field}.skills`, "Skill");
  const bundledSkills = optionalBundledSkills(value.bundledSkills, `${field}.bundledSkills`);
  const phases = optionalPhaseSelection(value.phases, `${field}.phases`);
  const contexts = optionalResourceSelectionList(value.contexts, `${field}.contexts`, "Context");
  if (value.metadata !== undefined && (!isRecord(value.metadata) || !isJsonValue(value.metadata))) {
    throw new TypeError(`${field}.metadata must be a JSON object`);
  }
  const model = optionalDefinitionModel(value.model, `${field}.model`);
  return {
    ...(tools ? { tools } : {}),
    ...(skills ? { skills } : {}),
    ...(bundledSkills ? { bundledSkills } : {}),
    ...(phases ? { phases } : {}),
    ...(contexts ? { contexts } : {}),
    ...(model ? { model } : {}),
    ...(value.metadata === undefined ? {} : { metadata: value.metadata as Readonly<Record<string, JsonValue>> }),
  };
}

/** Parse one Markdown definition using the same frontmatter vocabulary as Phase resources. */
export function parseAgentDefinition(raw: string): AgentDefinition {
  const { frontmatter, body } = parseFrontmatter<Record<string, unknown>>(raw);
  return normalizeAgentDefinition(frontmatter, body);
}

export function normalizeAgentDefinition(
  frontmatter: Record<string, unknown>,
  prompt: string,
  options: Readonly<{ fallbackName?: string }> = {},
): AgentDefinition {
  const normalizedMetadata = normalizeDefinitionMetadata("agent-definition", frontmatter);
  const metadataProblem = normalizedMetadata.problems.find((problem) => problem.code !== "non_json_value");
  if (metadataProblem) throw new TypeError(metadataProblem.message);
  const fields = normalizedMetadata.fields;
  const name = fields.name === undefined && options.fallbackName
    ? options.fallbackName
    : requiredString(fields.name, "name");
  const description = fields.description === undefined
    ? name
    : requiredString(fields.description, "description");
  const normalizedPrompt = requiredString(prompt, "prompt");
  const tools = optionalResourceSelectionList(fields.tools, "tools", "Tool");
  const skills = optionalResourceSelectionList(fields.skills, "skills", "Skill");
  const phases = optionalPhaseSelection(fields.phases, "phases");
  const contexts = optionalResourceSelectionList(fields.contexts, "contexts", "Context");
  const model = optionalModel(fields.model);

  return {
    name,
    description,
    prompt: normalizedPrompt,
    ...(tools ? { tools } : {}),
    ...(skills ? { skills } : {}),
    ...(phases ? { phases } : {}),
    ...(contexts ? { contexts } : {}),
    ...(model ? { model } : {}),
    ...(normalizedMetadata.metadata ? { metadata: normalizedMetadata.metadata } : {}),
  };
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new TypeError(`${field} is required`);
  }
  return value.trim();
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim() === "") {
    throw new TypeError(`${field} must be a non-empty string`);
  }
  return value.trim();
}

export function optionalStringList(value: unknown, field: string): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new TypeError(`${field} must be an array of strings`);
  const names: string[] = [];
  const seen = new Set<string>();
  for (const [index, item] of value.entries()) {
    if (typeof item !== "string" || item.trim() === "") {
      throw new TypeError(`${field}[${index}] must be a non-empty string`);
    }
    const name = item.trim();
    if (seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  return names;
}

function optionalResourceSelectionList(
  value: unknown,
  field: string,
  kind: ResourceSelectionKind,
): readonly string[] | undefined {
  const entries = optionalStringList(value, field);
  if (entries === undefined) return undefined;
  try {
    normalizeSelectionEntries(entries, kind);
  } catch (error) {
    throw new TypeError(`${field}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return entries;
}

function optionalBundledSkills(value: unknown, field: string): readonly Skill[] | undefined {
  if (value === undefined) return;
  if (!Array.isArray(value)) throw new TypeError(`${field} must be an array of Skills`);
  const names = new Set<string>();
  for (const [index, item] of value.entries()) {
    if (!isRecord(item)
      || typeof item.name !== "string"
      || item.name.trim() === ""
      || typeof item.description !== "string"
      || typeof item.filePath !== "string"
      || typeof item.baseDir !== "string"
      || typeof item.content !== "string"
      || (item.disableAutoInvocation !== undefined && typeof item.disableAutoInvocation !== "boolean")
      || (item.disableImplicitInvocation !== undefined && typeof item.disableImplicitInvocation !== "boolean")) {
      throw new TypeError(`${field}[${index}] is invalid`);
    }
    if (names.has(item.name)) throw new TypeError(`Duplicate bundled Skill "${item.name}".`);
    names.add(item.name);
  }
  return value as readonly Skill[];
}

/** Normalize one Phase selection written as a shorthand list or an object. */
export function optionalPhaseSelection(
  value: unknown,
  field: string,
): PhaseSelection | undefined {
  if (value === undefined) return undefined;
  if (Array.isArray(value)) {
    const select = optionalResourceSelectionList(value, field, "Phase");
    return select === undefined ? {} : { select };
  }
  if (!isRecord(value)) throw new TypeError(`${field} must be an array or an object`);
  const keys = Object.keys(value);
  const unknown = keys.find((key) => key !== "entry" && key !== "select");
  if (unknown !== undefined) {
    throw new TypeError(`${field} has an unknown key "${unknown}"; expected "entry" or "select"`);
  }
  if (keys.length === 0) {
    throw new TypeError(`${field} must not be empty; expected "entry" or "select"`);
  }
  const selection: { entry?: string | null; select?: readonly string[] } = {};
  if (Object.hasOwn(value, "entry")) {
    const entry = value.entry;
    if (entry !== null && (typeof entry !== "string" || entry.trim() === "")) {
      throw new TypeError(`${field}.entry must be a non-empty string or null`);
    }
    selection.entry = entry === null ? null : entry.trim();
  }
  if (Object.hasOwn(value, "select")) {
    const select = optionalResourceSelectionList(value.select, `${field}.select`, "Phase");
    if (select !== undefined) selection.select = select;
  }
  return selection;
}

function optionalModel(value: unknown): ModelRef | undefined {
  const source = optionalString(value, "model");
  if (!source) return undefined;
  const model = parseModelRef(source);
  if (!model || model.provider.trim() === "" || model.id.trim() === "") {
    throw new TypeError("model must be a valid model reference");
  }
  return model;
}

function optionalDefinitionModel(value: unknown, field: string): ModelRef | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)
    || typeof value.provider !== "string"
    || value.provider.trim() === ""
    || typeof value.id !== "string"
    || value.id.trim() === "") {
    throw new TypeError(`${field} must be a valid model reference`);
  }
  return { provider: value.provider.trim(), id: value.id.trim() };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function parseAgent(context: ResourceParseContext): Promise<ParsedResource<AgentDefinition>> {
  const { scan, directory, relativeMarkerPath, owners, kind } = context;
  const markdown = await readResourceMarkdown(context);
  if ("diagnostic" in markdown) return { skipped: [markdown.diagnostic] };

  const frontmatter = { ...(markdown.loaded.frontmatter as Record<string, unknown>) };
  const id = basename(directory);
  if (typeof frontmatter.name === "string") {
    frontmatter.name = frontmatter.name.trim();
  }
  if (typeof frontmatter.description === "string") {
    frontmatter.description = frontmatter.description.trim();
  }
  const frontmatterName = typeof frontmatter.name === "string" ? frontmatter.name : undefined;
  const name = frontmatterName ?? id;
  const header = validateResourceHeader({
    kind,
    name,
    id,
    description: frontmatter.description,
    requireDescription: false,
    path: relativeMarkerPath,
    owners,
  });
  if (header.skipped.length > 0) return { skipped: header.skipped };
  const warnings: ResourceDiagnostic[] = header.warnings;
  const { selfOwner, chain } = header;

  let normalized: AgentDefinition;
  try {
    normalized = normalizeAgentDefinition(frontmatter, markdown.loaded.body, { fallbackName: id });
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return {
      skipped: [{
        kind: "invalid",
        code: "invalid_metadata",
        resourceKind: kind,
        path: relativeMarkerPath,
        name,
        ...(owners.length > 0 ? { owners } : {}),
        message: error.message,
      }],
    };
  }

  const boundary = await scanResourceBoundary(context, selfOwner);
  const bundledSkills = boundary.skillsContainer
    ? await loadSkillContainer(scan, boundary.skillsContainer, chain)
    : [];
  const bundledPhases = boundary.phasesContainer
    ? await scanChildContainer(scan, "phase", boundary.phasesContainer, chain, parsePhase)
    : [];
  const sortedBundledPhases = [...bundledPhases].sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
  const definition: AgentDefinition = {
    ...normalized,
    name,
    description: header.description ?? name,
    ...(bundledSkills.length > 0 ? { bundledSkills } : {}),
    ...(sortedBundledPhases.length > 0 ? { bundledPhases: sortedBundledPhases } : {}),
  };
  return { value: definition, name, warnings };
}

export function loadAgent(
  path: string,
  options?: ResourceLoadOptions,
): Promise<ResourceLoadResult<AgentDefinition>> {
  return discoverFileResources({ kind: "agent", path, plural: false, options, parse: parseAgent });
}

export function loadAgents(
  path: string,
  options?: ResourceLoadOptions,
): Promise<ResourceLoadResult<AgentDefinition>> {
  return discoverFileResources({ kind: "agent", path, plural: true, options, parse: parseAgent });
}
