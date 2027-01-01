export const MAX_RESOURCE_ID_LENGTH = 64;
export const MAX_DESCRIPTION_LENGTH = 1024;

export type ResourceSourceId = string;

export type FileResourceKind = "agent" | "phase" | "skill";
export type ResourceKind = FileResourceKind | "tool";

export type ResourceDiagnosticCode =
  | "path_missing"
  | "path_unreadable"
  | "expected_directory"
  | "invalid_marker"
  | "invalid_frontmatter"
  | "invalid_metadata"
  | "invalid_resource_name"
  | "reserved_name"
  | "duplicate_name"
  | "illegal_nesting"
  | "executable_disabled"
  | "executable_load_failed"
  | "core_override_disabled";

export type ResourceOwner = Readonly<{
  kind: FileResourceKind;
  name: string;
  path: string;
}>;

export type ResourceDiagnostic = Readonly<{
  kind: "invalid" | "missing" | "collision";
  code: ResourceDiagnosticCode;
  resourceKind: ResourceKind;
  sourceId?: string;
  path: string;
  name?: string;
  owners?: readonly ResourceOwner[];
  relatedPath?: string;
  message: string;
}>;

export type ResourceLoadOptions = Readonly<{
  sourceId?: ResourceSourceId;
  signal?: AbortSignal;
  allowExecutablePhases?: boolean;
}>;

export type ResourceLoadResult<T> = Readonly<{
  values: readonly T[];
  skipped: readonly ResourceDiagnostic[];
  warnings: readonly ResourceDiagnostic[];
}>;

export type SourceDiagnostic = ResourceDiagnostic & { readonly sourceId: string };

export type ResourceRef = Readonly<{
  kind: ResourceKind;
  sourceId: ResourceSourceId;
  name: string;
}>;

export type LoadResult = Readonly<{
  revision: string;
  registered: readonly ResourceRef[];
  skipped: readonly SourceDiagnostic[];
  warnings: readonly SourceDiagnostic[];
}>;

export type ResourceLoader<T> = (
  path: string,
  options?: ResourceLoadOptions,
) => Promise<ResourceLoadResult<T>>;

export function requireSingleResource<T>(result: ResourceLoadResult<T>): T {
  const value = result.values.length === 1 ? result.values[0] : undefined;
  if (value === undefined) {
    const diagnostic = result.skipped[0];
    throw new Error(diagnostic?.message ?? "Resource could not be loaded.");
  }
  return value;
}

export const RESOURCE_MARKERS: Readonly<Record<FileResourceKind, string>> = {
  agent: "AGENT.md",
  phase: "PHASE.md",
  skill: "SKILL.md",
};

const MARKER_KINDS: Readonly<Record<string, FileResourceKind>> = {
  "AGENT.md": "agent",
  "PHASE.md": "phase",
  "SKILL.md": "skill",
};

export function markerKindOf(fileName: string): FileResourceKind | undefined {
  return MARKER_KINDS[fileName];
}

export const RESOURCE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const KEBAB_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export type NameValidation = Readonly<{
  errors: readonly string[];
  warnings: readonly string[];
}>;

/** Validate one trimmed resource name against its directory-derived id. */
export function validateResourceName(
  name: string,
  id: string,
  kind?: FileResourceKind,
): NameValidation {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (name.length === 0) {
    errors.push("name is required");
    return { errors, warnings };
  }
  if (name.length > MAX_RESOURCE_ID_LENGTH) {
    errors.push(`name must be at most ${MAX_RESOURCE_ID_LENGTH} characters`);
  }
  if (!RESOURCE_NAME_PATTERN.test(name)) {
    errors.push(`name "${name}" must match ${RESOURCE_NAME_PATTERN.source}`);
  }
  if (kind === "phase" && (name === "previous" || name === "continue")) {
    errors.push(`Phase name "${name}" is reserved by Rowan routing controls`);
  }
  if (name !== id) {
    warnings.push(`name "${name}" does not match directory "${id}"`);
  }
  if (!KEBAB_NAME_PATTERN.test(name)) {
    warnings.push(`name "${name}" is not kebab-case`);
  }
  return { errors, warnings };
}

export type DescriptionValidation = Readonly<{
  description?: string;
  errors: readonly string[];
  warnings: readonly string[];
  missing: boolean;
}>;

/** Validate a resource description. Missing descriptions are hard errors only when required. */
export function validateDescription(value: unknown, required = false): DescriptionValidation {
  if (value === undefined) {
    return {
      description: undefined,
      errors: required ? ["description is required"] : [],
      warnings: [],
      missing: true,
    };
  }
  if (typeof value !== "string" || value.trim() === "") {
    return {
      description: undefined,
      errors: [required ? "description is required" : "description must be a non-empty string"],
      warnings: [],
      missing: true,
    };
  }
  const description = value.trim();
  const warnings: string[] = [];
  if (description.length > MAX_DESCRIPTION_LENGTH) {
    warnings.push(`description exceeds ${MAX_DESCRIPTION_LENGTH} characters`);
  }
  return { description, errors: [], warnings, missing: false };
}

export function validatePhaseTarget(value: unknown): string[] {
  if (value === undefined) return [];
  if (typeof value !== "string") return ["target must be a string"];
  const target = value.trim();
  if (target.length === 0) return ["target must be a non-empty string"];
  if (!RESOURCE_NAME_PATTERN.test(target)) {
    return [`target "${target}" must match ${RESOURCE_NAME_PATTERN.source}`];
  }
  return [];
}

/** Validate a resource's name and description and build standard diagnostics. */
export function validateResourceHeader(input: {
  kind: FileResourceKind;
  name: string;
  id: string;
  description: unknown;
  requireDescription: boolean;
  path: string;
  owners: readonly ResourceOwner[];
}): {
  description?: string;
  selfOwner: ResourceOwner;
  chain: readonly ResourceOwner[];
  skipped: ResourceDiagnostic[];
  warnings: ResourceDiagnostic[];
} {
  const { kind, name, id, path, owners } = input;
  const nameValidation = validateResourceName(name, id, kind);
  const desc = validateDescription(input.description, input.requireDescription);
  const selfOwner: ResourceOwner = { kind, name, path };
  const chain = [...owners, selfOwner];
  const skipped: ResourceDiagnostic[] = [];
  const warnings: ResourceDiagnostic[] = [];
  const baseOwners = owners.length > 0 ? { owners } : {};
  if (nameValidation.errors.length > 0) {
    skipped.push({
      kind: "invalid",
      code: nameValidation.errors.some((e) => e.includes("reserved")) ? "reserved_name" : "invalid_resource_name",
      resourceKind: kind,
      path,
      name,
      ...baseOwners,
      message: nameValidation.errors.join("; "),
    });
  }
  if (desc.errors.length > 0) {
    skipped.push({ kind: "invalid", code: "invalid_metadata", resourceKind: kind, path, name, ...baseOwners, message: desc.errors.join("; ") });
  }
  if (nameValidation.warnings.length > 0) {
    warnings.push({ kind: "invalid", code: "invalid_resource_name", resourceKind: kind, path, name, owners: chain, message: nameValidation.warnings.join("; ") });
  }
  if (desc.warnings.length > 0) {
    warnings.push({ kind: "invalid", code: "invalid_metadata", resourceKind: kind, path, name, owners: chain, message: desc.warnings.join("; ") });
  }
  return { description: desc.description, selfOwner, chain, skipped, warnings };
}
