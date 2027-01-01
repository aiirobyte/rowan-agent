import { chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, relative, resolve } from "node:path";
import { tmpdir } from "node:os";
import Type from "typebox";
import Schema from "typebox/schema";
import type { JsonObject, JsonValue, LlmToolCall, ToolResult } from "@mori-ai/models";
import type {
  AfterToolCall,
  BeforeToolCall,
  BeforeToolCallDecision,
  Tool,
  ToolInvocationContext,
} from "../../runtime/contracts";
import { formatResourceOutput, detectResourceType, type ResourceType } from "../context/resource-formatter";
import { parseFrontmatter, inferResourceName } from "../loader";
import { normalizeRelativePath } from "../path";
import { RunInteractionBoundary, RunInteractionCancelledError } from "../phases/interactions";

// Re-export route tool
export { createRouteTool, extractRouteCall, PhaseRouteTool } from "./route-tool";
export type { RouteToolArgs } from "./route-tool";

const DEFAULT_MAX_READ_BYTES = 50 * 1024;
const DEFAULT_MAX_READ_LINES = 2_000;
const DEFAULT_BASH_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_BASH_OUTPUT_BYTES = 64_000;

/**
 * `root` anchors relative paths and the Bash working directory. It is not a
 * filesystem sandbox: core Tools use the permissions of the host process.
 */
export type CoreToolContext = {
  root?: string;
  /** Directory for complete Tool Result spill files. */
  archiveDir?: string;
  maxReadBytes?: number;
  maxReadLines?: number;
  bashTimeoutMs?: number;
  maxBashOutputBytes?: number;
};

type ResolvedCoreToolPath = {
  root: string;
  inputPath: string;
  absolutePath: string;
  relativePath: string;
};

type NormalizedCoreToolContext = Required<CoreToolContext>;

const ReadArgsSchema = Type.Object({
  path: Type.String({ description: "Path to the file to read." }),
  offset: Type.Optional(Type.Number({ description: "1-based line to start from." })),
  limit: Type.Optional(Type.Number({ description: "Maximum number of lines." })),
});

type ReadArgs = Type.Static<typeof ReadArgsSchema>;
const ReadArgsValidator = Schema.Compile(ReadArgsSchema);

const WriteArgsSchema = Type.Object({
  path: Type.String({ description: "Path to the file to write." }),
  content: Type.String({ description: "Complete file contents." }),
});

type WriteArgs = Type.Static<typeof WriteArgsSchema>;
const WriteArgsValidator = Schema.Compile(WriteArgsSchema);

const EditArgsSchema = Type.Object({
  path: Type.String({ description: "Path to the file to edit." }),
  edits: Type.Array(Type.Object({
    oldText: Type.String({ description: "Exact unique text to replace." }),
    newText: Type.String({ description: "Replacement text." }),
  }), { description: "One or more non-overlapping replacements." }),
});

type EditArgs = Type.Static<typeof EditArgsSchema>;
const EditArgsValidator = Schema.Compile(EditArgsSchema);

const BashArgsSchema = Type.Object({
  command: Type.String({ description: "Bash command to execute." }),
  timeout: Type.Optional(Type.Number({ description: "Timeout in seconds." })),
});

type BashArgs = Type.Static<typeof BashArgsSchema>;
const BashArgsValidator = Schema.Compile(BashArgsSchema);

type CapturedOutput = {
  text: string;
  truncated: boolean;
};

type ToolArgsValidator = {
  Parse(value: unknown): unknown;
};

const validatorCache = new WeakMap<object, ToolArgsValidator>();

function validatorFor(schema: Type.TSchema | JsonObject): ToolArgsValidator {
  const cached = validatorCache.get(schema as object);
  if (cached) {
    return cached;
  }

  const validator = Schema.Compile(schema as any);
  validatorCache.set(schema as object, validator);
  return validator;
}

export type RuntimeToolExecutionEvent =
  | { type: "approval_requested"; tool: Tool; args: unknown }
  | {
      type: "approval_result";
      tool: Tool;
      args: unknown;
      decision: { allow: true } | { allow: false; reason: string };
    }
  | { type: "tool_start"; tool: Tool; args: unknown }
  | { type: "tool_blocked"; tool: Tool; reason: string }
  | { type: "result_review_requested"; tool: Tool; result: ToolResult }
  | { type: "result_review_result"; tool: Tool; result: ToolResult }
  | { type: "tool_end"; toolName: string; result: ToolResult };

export type RuntimeToolExecutionInput = {
  tools: Tool[];
  toolCall: LlmToolCall;
  toolContext: ToolInvocationContext;
  beforeToolCall?: BeforeToolCall;
  afterToolCall?: AfterToolCall;
  signal?: AbortSignal;
  observe?: (event: RuntimeToolExecutionEvent) => void | Promise<void>;
};

function normalizeCoreToolInputPath(path = "."): string {
  const trimmed = path.trim();
  if (!trimmed || trimmed === "/" || trimmed === "\\") {
    return ".";
  }

  return path;
}

function createCoreToolContext(input: CoreToolContext = {}): NormalizedCoreToolContext {
  return {
    root: resolve(input.root ?? process.cwd()),
    archiveDir: resolve(input.archiveDir ?? `${tmpdir()}/rowan-tool-results`),
    maxReadBytes: input.maxReadBytes ?? DEFAULT_MAX_READ_BYTES,
    maxReadLines: input.maxReadLines ?? DEFAULT_MAX_READ_LINES,
    bashTimeoutMs: input.bashTimeoutMs ?? DEFAULT_BASH_TIMEOUT_MS,
    maxBashOutputBytes: input.maxBashOutputBytes ?? DEFAULT_MAX_BASH_OUTPUT_BYTES,
  };
}

function resolveCoreToolPath(context: Pick<NormalizedCoreToolContext, "root">, path = "."): ResolvedCoreToolPath {
  const root = resolve(context.root);
  const inputPath = normalizeCoreToolInputPath(path);
  const absolutePath = resolve(root, inputPath);
  const relativePath = relative(root, absolutePath);

  return {
    root,
    inputPath,
    absolutePath,
    relativePath: normalizeRelativePath(relativePath || "."),
  };
}

function toolResult(input: {
  ok: boolean;
  content: JsonValue;
  error?: string;
}): ToolResult {
  return input.ok
    ? { ok: true, content: input.content }
    : { ok: false, content: input.content, error: input.error ?? "Tool execution failed" };
}

/** A typebox ParseError: not an Error, it carries the failed schema checks in `errors`. */
export function isSchemaParseError(error: unknown): error is { errors: Array<{ instancePath?: string; message?: string }> } {
  return !(error instanceof Error) && Array.isArray((error as { errors?: unknown } | null)?.errors);
}

/** A thrown value as a message, with a schema ParseError spelled out. */
export function toolErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (isSchemaParseError(error) && error.errors.length > 0) {
    const { errors } = error;
    return `Invalid arguments: ${errors.map((item) => `${item.instancePath || "/"} ${item.message ?? "is invalid"}`).join("; ")}`;
  }
  return String(error);
}

export async function executeRuntimeToolCall(input: RuntimeToolExecutionInput): Promise<ToolResult> {
  const tool = input.tools.find((candidate) => candidate.name === input.toolCall.name);
  if (!tool) {
    const result = toolResult({
      ok: false,
      content: null,
      error: `Unknown tool: ${input.toolCall.name}`,
    });
    await input.observe?.({ type: "tool_end", toolName: input.toolCall.name, result });
    return result;
  }

  let args: unknown;
  try {
    let rawArgs: unknown = input.toolCall.arguments;
    // Some models JSON-encode the arguments object a second time.
    if (typeof rawArgs === "string") {
      try { rawArgs = JSON.parse(rawArgs); } catch { /* validation reports it */ }
    }
    args = validatorFor(tool.parameters).Parse(rawArgs);
  } catch (error) {
    const result = toolResult({
      ok: false,
      content: null,
      error: toolErrorMessage(error),
    });
    await input.observe?.({ type: "tool_end", toolName: tool.name, result });
    return result;
  }

  let decision: BeforeToolCallDecision | undefined;
  const effectiveSignal = input.signal ?? new AbortController().signal;
  if (input.beforeToolCall) {
    await input.observe?.({ type: "approval_requested", tool, args });
    decision = await input.beforeToolCall({
      tool,
      args: args as JsonValue,
      context: input.toolContext,
      signal: effectiveSignal,
    });
    if (decision && "allow" in decision) {
      await input.observe?.({
        type: "approval_result",
        tool,
        args,
        decision,
      });
    }
  }

  if (decision && "interaction" in decision) {
    input.toolContext.interaction.request(decision.interaction);
    input.toolContext.interaction.suspend();
  }

  if (decision && "allow" in decision && !decision.allow) {
    const result = toolResult({
      ok: false,
      content: null,
      error: decision.reason,
    });
    await input.observe?.({ type: "tool_blocked", tool, reason: decision.reason });
    return result;
  }

  await input.observe?.({ type: "tool_start", tool, args });

  try {
    let result = await tool.execute(args as JsonValue, input.toolContext, effectiveSignal);
    if (!("ok" in result)) {
      result = { ok: !result.isError, ...result };
    }
    if (input.afterToolCall) {
      await input.observe?.({
        type: "result_review_requested",
        tool,
        result,
      });
      result = await input.afterToolCall({
        tool,
        result,
        context: input.toolContext,
        signal: effectiveSignal,
      });
      if (!("ok" in result)) {
        result = { ok: !result.isError, ...result };
      }
      await input.observe?.({
        type: "result_review_result",
        tool,
        result,
      });
    }

    await input.observe?.({ type: "tool_end", toolName: tool.name, result });
    return result;
  } catch (error) {
    if (error instanceof RunInteractionBoundary || error instanceof RunInteractionCancelledError) {
      throw error;
    }
    const result = toolResult({
      ok: false,
      content: null,
      error: error instanceof Error ? error.message : "Tool execution failed.",
    });
    await input.observe?.({ type: "tool_end", toolName: tool.name, result });
    return result;
  }
}

function positiveNumber(value: number, name: string): string | undefined {
  if (!Number.isFinite(value) || value <= 0) {
    return `${name} must be a positive number.`;
  }
  return undefined;
}

function positiveInteger(value: number, name: string): string | undefined {
  if (!Number.isInteger(value) || value <= 0) {
    return `${name} must be a positive integer.`;
  }
  return undefined;
}

function readTextLines(text: string, offset?: number, limit?: number): string {
  if (offset === undefined && limit === undefined) {
    return text;
  }

  const start = (offset ?? 1) - 1;
  const lines = text.split(/\r\n|\n|\r/);
  return lines.slice(start, limit === undefined ? undefined : start + limit).join("\n");
}

async function captureStream(stream: ReadableStream<Uint8Array>, maxBytes: number): Promise<CapturedOutput> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let truncated = false;

  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    if (!value) {
      continue;
    }

    chunks.push(value);
    totalBytes += value.byteLength;
    if (totalBytes > maxBytes) truncated = true;
  }

  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return {
    text: new TextDecoder().decode(bytes),
    truncated,
  };
}

async function spillResult(context: NormalizedCoreToolContext, toolName: string, content: string): Promise<string> {
  await mkdir(context.archiveDir, { recursive: true, mode: 0o700 });
  await chmod(context.archiveDir, 0o700).catch(() => undefined);
  const path = `${context.archiveDir}/rowan-${toolName}-${Date.now()}-${crypto.randomUUID()}.log`;
  await writeFile(path, content, { encoding: "utf8", mode: 0o600 });
  await chmod(path, 0o600).catch(() => undefined);
  return path;
}

function boundedPreview(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const bytes = new TextEncoder().encode(text);
  if (bytes.byteLength <= maxBytes) return { text, truncated: false };
  return { text: new TextDecoder().decode(bytes.subarray(0, maxBytes)), truncated: true };
}

export function createReadTool(context: NormalizedCoreToolContext): Tool {
  return {
    name: "read",
    version: "1",
    description: "Read a file using the host process filesystem permissions.",
    parameters: ReadArgsSchema,
    promptSnippet: "Read file contents.",
    promptGuidelines: ["Read files before editing them."],
    async execute(args: JsonValue, toolContext: ToolInvocationContext): Promise<ToolResult> {
      const parsed = ReadArgsValidator.Parse(args);
      const offsetError = parsed.offset === undefined ? undefined : positiveInteger(parsed.offset, "offset");
      const limitError = parsed.limit === undefined ? undefined : positiveInteger(parsed.limit, "limit");
      if (offsetError || limitError) {
        return toolResult({
          ok: false,
          content: null,
          error: offsetError ?? limitError,
        });
      }

      const resolved = resolveCoreToolPath(context, parsed.path);
      const maxBytes = context.maxReadBytes;
      const invalidLimit = positiveNumber(maxBytes, "maxBytes");
      if (invalidLimit) {
        return toolResult({
          ok: false,
          content: null,
          error: invalidLimit,
        });
      }

      let fileStat;
      try {
        fileStat = await stat(resolved.absolutePath);
      } catch (error) {
        return toolResult({
          ok: false,
          content: null,
          error: toolErrorMessage(error),
        });
      }

      if (!fileStat.isFile()) {
        return toolResult({
          ok: false,
          content: null,
          error: `Not a file: ${resolved.relativePath}`,
        });
      }

      let bytes: Uint8Array;
      try {
        bytes = await readFile(resolved.absolutePath);
      } catch (error) {
        return toolResult({
          ok: false,
          content: null,
          error: toolErrorMessage(error),
        });
      }
      const source = new TextDecoder().decode(bytes);
      const sourceLines = source.split(/\r\n|\n|\r/);
      const requestedOffset = parsed.offset ?? 1;
      const requestedLimit = parsed.limit ?? context.maxReadLines;
      const selected = readTextLines(source, requestedOffset, requestedLimit);
      const preview = boundedPreview(selected, maxBytes);
      const text = preview.text;
      const shownLines = text.split(/\r\n|\n|\r/).length;
      const selectedLineEnd = Math.min(sourceLines.length, requestedOffset + shownLines - 1);

      // Resolve resource type and name
      const resourceType: ResourceType = detectResourceType(resolved.absolutePath);
      let name: string;
      let baseDir: string | undefined;

      if (resourceType === "skill" || resourceType === "phase") {
        const { frontmatter } = parseFrontmatter(source);
        const marker = resourceType === "skill" ? "SKILL.md" : "PHASE.md";
        name = (frontmatter.name as string) ?? inferResourceName(resolved.absolutePath, marker);
        baseDir = dirname(resolved.absolutePath);
      } else {
        name = inferResourceName(resolved.absolutePath, basename(resolved.absolutePath));
      }

      const formatted = resourceType === "skill" || resourceType === "phase"
        ? formatResourceOutput({ type: resourceType, name, location: resolved.absolutePath, content: text, baseDir })
        : text;
      const fullFormatted = resourceType === "skill" || resourceType === "phase"
        ? formatResourceOutput({ type: resourceType, name, location: resolved.absolutePath, content: source, baseDir })
        : source;
      const lineTruncated = parsed.limit === undefined && requestedOffset + requestedLimit - 1 < sourceLines.length;
      const truncated = preview.truncated || lineTruncated;
      let content = truncated ? `${formatted}\n[truncated]` : formatted;
      const archivePath = await spillResult(context, "read", fullFormatted);
      content += `\n\n[Full result: ${archivePath}, offset 0]`;
      if (lineTruncated) {
        content += `\nShowing lines ${requestedOffset}-${selectedLineEnd} of ${sourceLines.length}. Use offset=${selectedLineEnd + 1} to continue.`;
      }

      return toolResult({
        ok: true,
        content,
      });
    },
  };
}

export function createWriteTool(context: NormalizedCoreToolContext): Tool {
  return {
    name: "write",
    version: "1",
    description: "Create or overwrite a file using the host process filesystem permissions.",
    parameters: WriteArgsSchema,
    promptSnippet: "Create or overwrite files.",
    promptGuidelines: ["Use edit for partial changes."],
    async execute(args: JsonValue, toolContext: ToolInvocationContext): Promise<ToolResult> {
      const parsed = WriteArgsValidator.Parse(args);
      const resolved = resolveCoreToolPath(context, parsed.path);
      await mkdir(dirname(resolved.absolutePath), { recursive: true });
      await writeFile(resolved.absolutePath, parsed.content, "utf8");

      return toolResult({
        ok: true,
        content: `Successfully wrote ${parsed.content.length} bytes to ${resolved.relativePath}.`,
      });
    },
  };
}

function applyEditReplacements(
  current: string,
  edits: EditArgs["edits"],
): { content: string; replacements: number } {
  if (edits.length === 0) {
    throw new Error("edits must contain at least one replacement.");
  }

  const matches: Array<{ start: number; end: number; newText: string }> = [];
  for (const edit of edits) {
    if (!edit.oldText) throw new Error("oldText must not be empty.");

    const start = current.indexOf(edit.oldText);
    if (start < 0) throw new Error(`oldText not found in file.`);
    const second = current.indexOf(edit.oldText, start + edit.oldText.length);
    if (second >= 0) {
      const count = current.split(edit.oldText).length - 1;
      throw new Error(`oldText appears ${count} times; provide more context.`);
    }

    matches.push({ start, end: start + edit.oldText.length, newText: edit.newText });
  }

  matches.sort((a, b) => a.start - b.start);
  for (let index = 1; index < matches.length; index += 1) {
    const previous = matches[index - 1];
    const currentMatch = matches[index];
    if (currentMatch.start < previous.end) {
      throw new Error("edits must not overlap.");
    }
  }

  let content = current;
  for (let index = matches.length - 1; index >= 0; index -= 1) {
    const match = matches[index];
    content = content.slice(0, match.start) + match.newText + content.slice(match.end);
  }
  return { content, replacements: matches.length };
}

export function createEditTool(context: NormalizedCoreToolContext): Tool {
  return {
    name: "edit",
    version: "1",
    description: "Apply exact text replacements using the host process filesystem permissions.",
    parameters: EditArgsSchema,
    promptSnippet: "Apply exact text replacements.",
    promptGuidelines: ["Read the file first; each oldText must match exactly once."],
    async execute(args: JsonValue, toolContext: ToolInvocationContext): Promise<ToolResult> {
      const parsed = EditArgsValidator.Parse(args);
      const resolved = resolveCoreToolPath(context, parsed.path);
      const current = await readFile(resolved.absolutePath, "utf8");
      let next: string;
      let replacements: number;
      try {
        const result = applyEditReplacements(current, parsed.edits);
        next = result.content;
        replacements = result.replacements;
      } catch (error) {
        return toolResult({
          ok: false,
          content: null,
          error: toolErrorMessage(error),
        });
      }
      await writeFile(resolved.absolutePath, next, "utf8");

      return toolResult({
        ok: true,
        content: `Successfully replaced ${replacements} block(s) in ${resolved.relativePath}.`,
      });
    },
  };
}

export function createBashTool(context: NormalizedCoreToolContext): Tool {
  return {
    name: "bash",
    version: "1",
    description: "Run a bash command with the host process filesystem permissions; root is the working directory.",
    parameters: BashArgsSchema,
    promptSnippet: "Run shell commands.",
    promptGuidelines: ["Use read/write/edit for file operations."],
    async execute(args: JsonValue, toolContext: ToolInvocationContext, signal?: AbortSignal): Promise<ToolResult> {
      const parsed = BashArgsValidator.Parse(args);
      const timeoutMs = parsed.timeout === undefined ? context.bashTimeoutMs : parsed.timeout * 1000;
      const maxOutputBytes = context.maxBashOutputBytes;
      const invalidTimeout = positiveNumber(timeoutMs, "timeout");
      const invalidOutputLimit = positiveNumber(maxOutputBytes, "maxOutputBytes");

      if (invalidTimeout || invalidOutputLimit) {
        return toolResult({
          ok: false,
          content: null,
          error: invalidTimeout ?? invalidOutputLimit,
        });
      }

      const cwd = resolveCoreToolPath(context, ".");
      let timedOut = false;
      let aborted = false;
      const proc = Bun.spawn(["bash", "-lc", parsed.command], {
        cwd: cwd.absolutePath,
        stdout: "pipe",
        stderr: "pipe",
      });

      const kill = () => {
        proc.kill();
      };
      const timeout = setTimeout(() => {
        timedOut = true;
        kill();
      }, timeoutMs);
      const onAbort = () => {
        aborted = true;
        kill();
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      try {
        const [stdout, stderr, exitCode] = await Promise.all([
          captureStream(proc.stdout, maxOutputBytes),
          captureStream(proc.stderr, maxOutputBytes),
          proc.exited,
        ]);
        const ok = exitCode === 0 && !timedOut && !aborted;
        const output = [stdout.text, stderr.text].filter(Boolean).join(stdout.text && stderr.text ? "\n" : "");
        const preview = boundedPreview(output, maxOutputBytes);
        let content = preview.truncated ? `${preview.text}\n[truncated]` : output;
        const archivePath = await spillResult(context, "bash", output);
        content += `\n\n[Full result: ${archivePath}, offset 0]`;

        return toolResult({
          ok,
          content,
          ...(ok
            ? {}
            : {
                error: timedOut
                  ? `Command timed out after ${timeoutMs}ms.`
                  : aborted
                    ? "Command aborted."
                    : `Command exited with ${exitCode}.`,
              }),
        });
      } finally {
        clearTimeout(timeout);
        signal?.removeEventListener("abort", onAbort);
      }
    },
  };
}

export function createCoreTools(input: CoreToolContext = {}): Tool[] {
  const context = createCoreToolContext(input);
  return [
    createReadTool(context),
    createBashTool(context),
    createEditTool(context),
    createWriteTool(context),
  ];
}
