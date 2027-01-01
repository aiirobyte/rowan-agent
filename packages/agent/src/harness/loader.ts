import { readFile, readdir, stat } from "node:fs/promises";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { parse as parseYaml } from "yaml";
import {
  RESOURCE_MARKERS,
  markerKindOf,
  type FileResourceKind,
  type ResourceDiagnostic,
  type ResourceDiagnosticCode,
  type ResourceLoadOptions,
  type ResourceLoadResult,
  type ResourceOwner,
  type ResourceSourceId,
} from "./resource-validation";

export type {
  FileResourceKind,
  ResourceDiagnostic,
  ResourceLoadOptions,
  ResourceLoadResult,
  ResourceOwner,
  ResourceSourceId,
} from "./resource-validation";

export class FrontmatterParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FrontmatterParseError";
  }
}

export interface FrontmatterResult<T = Record<string, unknown>> {
  frontmatter: T;
  body: string;
}

export interface MarkdownLoadResult<T = Record<string, unknown>> {
  frontmatter: T;
  body: string;
  raw: string;
}

/** Parse YAML frontmatter and return the markdown body after the closing delimiter. */
export function parseFrontmatter<T = Record<string, unknown>>(raw: string): FrontmatterResult<T> {
  const normalized = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (!normalized.startsWith("---")) return { frontmatter: {} as T, body: normalized };
  const endIndex = normalized.indexOf("\n---", 3);
  if (endIndex === -1) return { frontmatter: {} as T, body: normalized };
  try {
    return {
      frontmatter: (parseYaml(normalized.slice(4, endIndex)) ?? {}) as T,
      body: normalized.slice(endIndex + 4).trim(),
    };
  } catch (error) {
    throw new FrontmatterParseError(error instanceof Error ? error.message : String(error));
  }
}

/** Infer resource name from file path (parent directory for marker files, basename otherwise). */
export function inferResourceName(path: string, markerFile: string): string {
  const file = basename(path);
  if (file.toLowerCase() === markerFile.toLowerCase()) return basename(dirname(path));
  const extension = extname(file);
  return extension ? file.slice(0, -extension.length) : file;
}

export interface ResourceScan {
  readonly root: string;
  readonly suppliedPath: string;
  readonly sourceId?: ResourceSourceId;
  readonly signal?: AbortSignal;
  readonly allowExecutablePhases?: boolean;
  readonly skipped: ResourceDiagnostic[];
  readonly warnings: ResourceDiagnostic[];
}

export interface ResourceParseContext {
  readonly scan: ResourceScan;
  readonly kind: FileResourceKind;
  readonly markerPath: string;
  readonly directory: string;
  readonly relativeMarkerPath: string;
  readonly relativeDirectory: string;
  readonly owners: readonly ResourceOwner[];
}

export interface ParsedResource<T> {
  readonly value?: T;
  readonly name?: string;
  readonly skipped?: readonly ResourceDiagnostic[];
  readonly warnings?: readonly ResourceDiagnostic[];
}

export type ResourceParser<T> = (context: ResourceParseContext) => Promise<ParsedResource<T>>;

export interface DiscoverResourcesParams<T> {
  readonly kind: FileResourceKind;
  readonly path: string;
  readonly plural: boolean;
  readonly options?: ResourceLoadOptions;
  readonly parse: ResourceParser<T>;
}

export interface BoundaryScanResult {
  skillsContainer?: string;
  phasesContainer?: string;
}

export type ResourceMarkdownResult<T> =
  | { readonly loaded: MarkdownLoadResult<T> }
  | { readonly diagnostic: ResourceDiagnostic };

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  if (signal.reason instanceof Error) throw signal.reason;
  const error = new Error("The operation was aborted.");
  error.name = "AbortError";
  throw error;
}

export function resourceRelativePath(scan: ResourceScan, absolutePath: string): string {
  return relative(scan.root, absolutePath).split(sep).join("/");
}

function pushDiagnostic(list: ResourceDiagnostic[], scan: ResourceScan, diagnostic: ResourceDiagnostic): void {
  list.push(diagnostic.sourceId === undefined && scan.sourceId !== undefined
    ? { ...diagnostic, sourceId: scan.sourceId }
    : diagnostic);
}

export function emitSkipped(scan: ResourceScan, diagnostic: ResourceDiagnostic): void {
  pushDiagnostic(scan.skipped, scan, diagnostic);
}

export function emitWarning(scan: ResourceScan, diagnostic: ResourceDiagnostic): void {
  pushDiagnostic(scan.warnings, scan, diagnostic);
}

function diag(
  code: ResourceDiagnosticCode,
  resourceKind: FileResourceKind,
  path: string,
  message: string,
  owners?: readonly ResourceOwner[],
): ResourceDiagnostic {
  return {
    kind: code === "path_missing" ? "missing" : "invalid",
    code,
    resourceKind,
    path,
    ...(owners && owners.length > 0 ? { owners } : {}),
    message,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorCode(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error ? (error as { code?: string }).code : undefined;
}

function isEnoent(error: unknown): boolean {
  return errorCode(error) === "ENOENT";
}

function isUnreadable(error: unknown): boolean {
  const code = errorCode(error);
  return code === "EACCES" || code === "EPERM" || code === "EISDIR" || code === "ENOTDIR";
}

async function statPath(path: string): Promise<Awaited<ReturnType<typeof stat>> | undefined> {
  try {
    return await stat(path);
  } catch (error) {
    if (isEnoent(error) || isUnreadable(error)) return undefined;
    throw error;
  }
}

async function readdirSorted(scan: ResourceScan, directory: string, kind: FileResourceKind) {
  throwIfAborted(scan.signal);
  try {
    const entries = await readdir(directory, { withFileTypes: true });
    return entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  } catch (error) {
    const rel = resourceRelativePath(scan, directory);
    if (isEnoent(error)) emitSkipped(scan, diag("path_missing", kind, rel, `Directory "${rel}" does not exist.`));
    else if (isUnreadable(error)) emitSkipped(scan, diag("path_unreadable", kind, rel, `Directory "${rel}" could not be read: ${errorMessage(error)}`));
    else throw error;
    return [];
  }
}

function makeScan(root: string, suppliedPath: string, options?: ResourceLoadOptions): ResourceScan {
  return {
    root,
    suppliedPath,
    ...(options?.sourceId === undefined ? {} : { sourceId: options.sourceId }),
    ...(options?.signal === undefined ? {} : { signal: options.signal }),
    ...(options?.allowExecutablePhases === undefined ? {} : { allowExecutablePhases: options.allowExecutablePhases }),
    skipped: [],
    warnings: [],
  };
}

function finishScan<T>(scan: ResourceScan, values: readonly T[]): ResourceLoadResult<T> {
  return { values: Object.freeze([...values]), skipped: Object.freeze([...scan.skipped]), warnings: Object.freeze([...scan.warnings]) };
}

/** Read a resource marker with diagnostic attribution for read and YAML failures. */
export async function readResourceMarkdown<T = Record<string, unknown>>(
  context: ResourceParseContext,
): Promise<ResourceMarkdownResult<T>> {
  const { scan, markerPath, relativeMarkerPath, kind } = context;
  throwIfAborted(scan.signal);
  let raw: string;
  try {
    raw = await readFile(markerPath, "utf8");
  } catch (error) {
    if (isEnoent(error)) return { diagnostic: diag("path_missing", kind, relativeMarkerPath, `Resource marker "${relativeMarkerPath}" does not exist.`) };
    if (isUnreadable(error)) return { diagnostic: diag("path_unreadable", kind, relativeMarkerPath, `Resource marker "${relativeMarkerPath}" could not be read: ${errorMessage(error)}`) };
    throw error;
  }
  try {
    return { loaded: { ...parseFrontmatter<T>(raw), raw } };
  } catch (error) {
    if (!(error instanceof FrontmatterParseError)) throw error;
    return { diagnostic: diag("invalid_frontmatter", kind, relativeMarkerPath, `frontmatter could not be parsed: ${error.message}`) };
  }
}

function parseContextFor(
  scan: ResourceScan,
  kind: FileResourceKind,
  markerPath: string,
  directory: string,
  owners: readonly ResourceOwner[],
): ResourceParseContext {
  return {
    scan,
    kind,
    markerPath,
    directory,
    relativeMarkerPath: resourceRelativePath(scan, markerPath),
    relativeDirectory: resourceRelativePath(scan, directory),
    owners,
  };
}

function recordParsedDiagnostics<T>(scan: ResourceScan, parsed: ParsedResource<T>): void {
  for (const d of parsed.skipped ?? []) emitSkipped(scan, d);
  for (const d of parsed.warnings ?? []) emitWarning(scan, d);
}

/** Discover direct child resources inside a container directory (first valid sibling wins). */
export async function scanChildContainer<T>(
  scan: ResourceScan,
  kind: FileResourceKind,
  containerDir: string,
  owners: readonly ResourceOwner[],
  parseChild: ResourceParser<T>,
  options: { scanDeeper?: boolean } = {},
): Promise<T[]> {
  const entries = await readdirSorted(scan, containerDir, kind);
  const values: T[] = [];
  const winners = new Map<string, string>();
  for (const entry of entries) {
    throwIfAborted(scan.signal);
    const entryPath = join(containerDir, entry.name);
    if (entry.isFile()) {
      const markerKind = markerKindOf(entry.name);
      if (markerKind === undefined) continue;
      const rel = resourceRelativePath(scan, entryPath);
      emitSkipped(scan, markerKind === kind
        ? diag("illegal_nesting", kind, rel, `Flat ${kind} marker "${rel}" must live in its own ${kind} directory.`, owners)
        : diag("invalid_marker", markerKind, rel, `Unexpected ${markerKind} marker "${rel}" in a ${kind} container.`, owners));
      continue;
    }
    if (!entry.isDirectory()) continue;

    const markerPath = join(entryPath, RESOURCE_MARKERS[kind]);
    const markerInfo = await statPath(markerPath);
    if (markerInfo?.isFile()) {
      const context = parseContextFor(scan, kind, markerPath, entryPath, owners);
      const parsed = await parseChild(context);
      recordParsedDiagnostics(scan, parsed);
      if (parsed.value === undefined) continue;
      const name = parsed.name ?? "";
      const winner = winners.get(name);
      if (winner !== undefined) {
        emitSkipped(scan, {
          kind: "collision",
          code: "duplicate_name",
          resourceKind: kind,
          path: context.relativeMarkerPath,
          name,
          relatedPath: winner,
          owners: [...owners, { kind, name, path: context.relativeMarkerPath }],
          message: `Duplicate ${kind} name "${name}"; first valid sibling "${winner}" wins.`,
        });
        continue;
      }
      winners.set(name, context.relativeMarkerPath);
      values.push(parsed.value);
    } else if (markerInfo) {
      const rel = resourceRelativePath(scan, markerPath);
      emitSkipped(scan, diag("invalid_marker", kind, rel, `Resource marker "${rel}" must be a file.`, owners));
    } else if (options.scanDeeper !== false) {
      await reportUnexpectedMarkers(scan, kind, entryPath, owners, 3);
    }
  }
  return values;
}

/** Recursively report unexpected or illegally nested resource markers under a directory. */
async function reportUnexpectedMarkers(
  scan: ResourceScan,
  parentKind: FileResourceKind,
  directory: string,
  owners: readonly ResourceOwner[],
  depth: number,
  forbidden = false,
): Promise<void> {
  if (depth <= 0) return;
  const entries = await readdirSorted(scan, directory, parentKind);
  for (const entry of entries) {
    const entryPath = join(directory, entry.name);
    if (entry.isFile()) {
      const markerKind = markerKindOf(entry.name);
      if (markerKind === undefined) continue;
      const rel = resourceRelativePath(scan, entryPath);
      const illegal = forbidden || markerKind === parentKind || (markerKind === "skill" && parentKind !== "skill");
      emitSkipped(scan, illegal
        ? diag("illegal_nesting", markerKind, rel, `Nested ${markerKind} resource "${rel}" is not allowed under a ${parentKind} resource.`, owners)
        : diag("invalid_marker", markerKind, rel, `Unexpected ${markerKind} marker "${rel}" under a ${parentKind} resource.`, owners));
    } else if (entry.isDirectory() && depth > 1) {
      await reportUnexpectedMarkers(scan, parentKind, entryPath, owners, depth - 1, forbidden);
    }
  }
}

/** Check a valid resource boundary for flat, repeated or deeper illegal markers. */
export async function scanResourceBoundary(
  context: ResourceParseContext,
  selfOwner: ResourceOwner,
): Promise<BoundaryScanResult> {
  const { scan, kind, directory, owners } = context;
  const chain = [...owners, selfOwner];
  const entries = await readdirSorted(scan, directory, kind);
  const result: BoundaryScanResult = {};
  for (const entry of entries) {
    throwIfAborted(scan.signal);
    const entryPath = join(directory, entry.name);
    const rel = resourceRelativePath(scan, entryPath);
    if (entry.isFile()) {
      if (entry.name === "skills" && kind !== "skill") {
        emitSkipped(scan, diag("expected_directory", "skill", rel, `"${rel}" must be a directory.`, chain));
        continue;
      }
      const markerKind = markerKindOf(entry.name);
      if (markerKind === undefined || markerKind === kind) continue;
      emitSkipped(scan, markerKind === "skill" && kind !== "skill"
        ? diag("illegal_nesting", markerKind, rel, `Flat ${markerKind} marker "${rel}" must live in a skills/<id>/SKILL.md container.`, chain)
        : diag("invalid_marker", markerKind, rel, `Unexpected ${markerKind} marker "${rel}" under a ${kind} resource.`, chain));
      continue;
    }
    if (!entry.isDirectory()) continue;

    if (entry.name === "skills" && kind !== "skill") {
      if ((await statPath(entryPath))?.isDirectory()) result.skillsContainer = entryPath;
      else emitSkipped(scan, diag("expected_directory", "skill", rel, `"${rel}" must be a directory.`, chain));
    } else if (entry.name === "phases" && kind === "agent") {
      if ((await statPath(entryPath))?.isDirectory()) result.phasesContainer = entryPath;
      else emitSkipped(scan, diag("expected_directory", "phase", rel, `"${rel}" must be a directory.`, chain));
    } else {
      const isForbidden = entry.name === "skills" || entry.name === "phases";
      await reportUnexpectedMarkers(scan, kind, entryPath, chain, 2, isForbidden);
    }
  }
  return result;
}

/** Unified discovery entry used by all six file-resource loaders. */
export async function discoverFileResources<T>(
  params: DiscoverResourcesParams<T>,
): Promise<ResourceLoadResult<T>> {
  const { kind, path: suppliedPath, plural, options, parse } = params;
  throwIfAborted(options?.signal);
  const marker = RESOURCE_MARKERS[kind];
  const resolved = resolve(suppliedPath);
  const missingScan = makeScan(dirname(resolved), suppliedPath, options);

  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(resolved);
  } catch (error) {
    if (isEnoent(error)) emitSkipped(missingScan, diag("path_missing", kind, suppliedPath, `Resource path "${suppliedPath}" does not exist.`));
    else if (isUnreadable(error)) emitSkipped(missingScan, diag("path_unreadable", kind, suppliedPath, `Resource path "${suppliedPath}" could not be read: ${errorMessage(error)}`));
    else throw error;
    return finishScan(missingScan, []);
  }

  if (info.isFile()) {
    const baseDir = dirname(resolved);
    const scan = makeScan(baseDir, suppliedPath, options);
    const fileKind = markerKindOf(basename(resolved));
    const values: T[] = [];
    if (fileKind === kind) {
      const parsed = await parse(parseContextFor(scan, kind, resolved, baseDir, []));
      recordParsedDiagnostics(scan, parsed);
      if (parsed.value !== undefined) values.push(parsed.value);
      return finishScan(scan, values);
    }
    const rel = resourceRelativePath(scan, resolved);
    if (fileKind !== undefined) emitSkipped(scan, diag("invalid_marker", fileKind, rel, `Expected a ${kind} marker, found ${fileKind} marker "${rel}".`));
    else if (plural) emitSkipped(scan, diag("expected_directory", kind, suppliedPath, `"${suppliedPath}" must be a directory.`));
    else emitSkipped(scan, diag("invalid_marker", kind, rel, `Expected ${marker} marker, found "${rel}".`));
    return finishScan(scan, values);
  }

  const scan = makeScan(resolved, suppliedPath, options);
  const rootMarkerPath = join(resolved, marker);
  const rootMarkerInfo = await statPath(rootMarkerPath);
  if (rootMarkerInfo?.isFile()) {
    const parsed = await parse(parseContextFor(scan, kind, rootMarkerPath, resolved, []));
    recordParsedDiagnostics(scan, parsed);
    return finishScan(scan, parsed.value !== undefined ? [parsed.value] : []);
  }
  if (rootMarkerInfo) {
    const rel = resourceRelativePath(scan, rootMarkerPath);
    emitSkipped(scan, diag("invalid_marker", kind, rel, `Resource marker "${rel}" must be a file.`));
    return finishScan(scan, []);
  }

  if (!plural) {
    const entries = await readdirSorted(scan, resolved, kind);
    const wrongMarkers = entries.filter((entry) => entry.isFile() && markerKindOf(entry.name) !== undefined);
    if (wrongMarkers.length > 0) {
      for (const entry of wrongMarkers) {
        const markerKind = markerKindOf(entry.name)!;
        const rel = resourceRelativePath(scan, join(resolved, entry.name));
        emitSkipped(scan, diag("invalid_marker", markerKind, rel, `Expected ${marker} marker, found ${markerKind} marker "${rel}".`));
      }
    } else {
      emitSkipped(scan, diag("path_missing", kind, marker, `Resource directory "${suppliedPath}" does not contain ${marker}.`));
    }
    return finishScan(scan, []);
  }

  return finishScan(scan, await scanChildContainer(scan, kind, resolved, [], parse, { scanDeeper: false }));
}
