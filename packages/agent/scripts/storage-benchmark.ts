import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Type from "typebox";
import type { StreamFn } from "@rowan-agent/models";
import { AgentRuntime, SqliteStore } from "../src/runtime/index";
import type { Tool } from "../src/index";

const TURNS = 100;
const TOOL_OUTPUT_TARGET_BYTES = 100 * 1024; // 100 KiB x 100 turns ~= 10 MiB total
const ASSISTANT_TEXT_BYTES = 200; // ~20 KiB total across 100 turns
const USER_TEXT_BYTES = 200; // ~20 KiB total across 100 turns

interface BenchmarkResult {
  label: string;
  turns: number;
  rawPayloadBytes: number;
  sqliteMainBytes: number;
  walBytesBeforeCheckpoint: number;
  walBytes: number;
  sessionJsonlBytes: number;
  toolResultsBytes: number;
  blobStoredBytes: number;
  blobCount: number;
  blobRefCount: number;
  totalDiskBytes: number;
  preCompactDiskBytes: number;
  afterCompactDiskBytes: number;
  workingSetBytes: number;
  peakHeapUsedBytes: number;
  peakRssBytes: number;
  compactPeakRssBytes: number;
  elapsedMs: number;
  compactElapsedMs: number;
}

function makePrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function archiveSizeBreakdown(dir: string): { sessionJsonlBytes: number; toolResultsBytes: number } {
  let sessionJsonlBytes = 0;
  let toolResultsBytes = 0;
  const walk = (current: string, inToolResults: boolean) => {
    if (!existsSync(current)) return;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const fullPath = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath, inToolResults || entry.name === "tool-results");
      } else if (entry.isFile()) {
        const size = statSync(fullPath).size;
        if (inToolResults) toolResultsBytes += size;
        else if (entry.name === "session.jsonl") sessionJsonlBytes += size;
      }
    }
  };
  walk(dir, false);
  return { sessionJsonlBytes, toolResultsBytes };
}

function fileSizeBytes(path: string): number {
  return existsSync(path) ? statSync(path).size : 0;
}

function buildRealisticChunk(turn: number, kind: "json" | "code" | "diff" | "log", unique: boolean): string {
  const rng = makePrng(unique ? 1000 + turn * 37 : 42 + (turn % 5));
  const tag = unique ? `t${turn}` : `shared-${turn % 5}`;
  const lines: string[] = [];
  let bytes = 0;
  let i = 0;

  while (bytes < TOOL_OUTPUT_TARGET_BYTES) {
    const code = Math.floor(rng() * 9000 + 1000);
    let line: string;
    if (kind === "json") {
      line = `{"id":"${tag}-${i}","seq":${i},"status":"ok","latencyMs":${code % 250},"module":"packages/agent/src/runtime/worker-${i % 12}.ts","message":"Processed batch item ${i} for ${tag} with checksum ${code.toString(16)}"}`;
    } else if (kind === "code") {
      line = `export function handler_${tag}_${i}(input: Record<string, unknown>): { ok: boolean; code: number } { return { ok: Boolean(input["flag_${i % 8}"]), code: ${code} }; }`;
    } else if (kind === "diff") {
      line = i % 3 === 0
        ? `@@ -${i + 1},4 +${i + 1},5 @@ packages/agent/src/runtime/module-${tag}.ts`
        : i % 3 === 1
          ? `-  const value_${i} = legacyCompute(${code}, "${tag}");`
          : `+  const value_${i} = optimizedCompute(${code}, "${tag}", { normalized: true });`;
    } else {
      line = `2026-12-30T14:${String(i % 60).padStart(2, "0")}:${String((i * 7) % 60).padStart(2, "0")}.123Z INFO [${tag}] request=${code} path=/v1/runs/${tag}/events status=200 duration_ms=${code % 180}`;
    }
    lines.push(line);
    bytes += line.length + 1;
    i++;
  }

  return lines.join("\n").slice(0, TOOL_OUTPUT_TARGET_BYTES);
}

function buildConfigFixture(onToolExecute: () => void): {
  prompt: string;
  tools: Tool[];
  skillMarkdown: string;
  rawConfigBytes: number;
} {
  // ~18 KiB system prompt
  const promptSections: string[] = [];
  for (let i = 0; i < 60; i++) {
    promptSections.push(
      `## Policy Section ${i + 1}\nFollow repository conventions for module ${i + 1}. Always validate inputs, emit structured errors, keep diffs minimal, and cite exact file paths and line numbers when reporting findings.\n`,
    );
  }
  const prompt = promptSections.join("\n");

  // ~20 KiB skill markdown
  const skillSections: string[] = [];
  for (let i = 0; i < 55; i++) {
    skillSections.push(
      `### Skill Workflow Step ${i + 1}\nRun verification command for slice ${i + 1}, inspect the output JSON, verify no regressions were introduced, and summarize exact byte counts and timings.\n`,
    );
  }
  const skillMarkdown = skillSections.join("\n");

  // ~12 KiB tool schemas (5 realistic tools)
  const toolOutputs = new Array<string>(TURNS);
  const kinds: Array<"json" | "code" | "diff" | "log"> = ["json", "code", "diff", "log"];
  for (let t = 0; t < TURNS; t++) {
    // 60% unique, 40% repeated (across 5 shared templates)
    const unique = t % 5 >= 2;
    toolOutputs[t] = buildRealisticChunk(t, kinds[t % kinds.length]!, unique);
  }

  const benchmarkTool: Tool = {
    name: "inspect_artifact",
    description: "Inspect a build artifact, diff, log stream, or JSON report from the workspace. ".repeat(12),
    parameters: JSON.parse(JSON.stringify(Type.Object({
      target: Type.String({ description: "Workspace-relative path or artifact identifier to inspect. ".repeat(6) }),
      format: Type.Union([
        Type.Literal("json"),
        Type.Literal("code"),
        Type.Literal("diff"),
        Type.Literal("log"),
      ], { description: "Expected output representation format. ".repeat(4) }),
      turnIndex: Type.Number({ description: "Deterministic benchmark turn index. ".repeat(4) }),
      includeMetadata: Type.Optional(Type.Boolean({ description: "Include structural metadata header. ".repeat(4) })),
      maxBytes: Type.Optional(Type.Number({ description: "Upper bound on returned byte count. ".repeat(4) })),
      contextLines: Type.Optional(Type.Number({ description: "Surrounding context lines for diff mode. ".repeat(4) })),
    }))),
    execute: async (args: unknown) => {
      onToolExecute();
      const idx = Math.max(0, Math.min(TURNS - 1, Math.floor((args as { turnIndex: number }).turnIndex)));
      const text = toolOutputs[idx]!;
      return { ok: true as const, content: { text, turnIndex: idx, bytes: text.length } };
    },
  };

  const extraTools: Tool[] = [1, 2, 3, 4].map((n) => ({
    name: `workspace_helper_${n}`,
    description: `Auxiliary schema-heavy diagnostic tool #${n} representing realistic agent toolsets. `.repeat(12),
    parameters: JSON.parse(JSON.stringify(Type.Object({
      query: Type.String({ description: `Diagnostic query expression for helper ${n}. `.repeat(6) }),
      scope: Type.String({ description: `Target package or module scope for helper ${n}. `.repeat(6) }),
      limit: Type.Optional(Type.Number({ description: `Maximum entries returned by helper ${n}. `.repeat(5) })),
      filters: Type.Optional(Type.Array(Type.String({ description: "Filter tag pattern. ".repeat(4) }))),
    }))),
    execute: async () => ({ ok: true as const, content: "ok" }),
  }));

  const tools = [benchmarkTool, ...extraTools];
  const rawConfigBytes = Buffer.byteLength(prompt, "utf8")
    + Buffer.byteLength(skillMarkdown, "utf8")
    + Buffer.byteLength(JSON.stringify(tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }))), "utf8");

  return { prompt, tools, skillMarkdown, rawConfigBytes };
}

function makeFixedText(prefix: string, targetBytes: number): string {
  const unit = `${prefix} realistic payload segment for durable turn benchmark. `;
  return unit.repeat(Math.ceil(targetBytes / unit.length)).slice(0, targetBytes);
}

function formatMiB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function formatKiB(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

async function runBenchmark(label: string): Promise<BenchmarkResult> {
  const dir = mkdtempSync(join(tmpdir(), "rowan-storage-bench-"));
  const dbPath = join(dir, "runtime.sqlite");
  const store = new SqliteStore(dbPath);
  let toolExecutions = 0;
  const { prompt, tools, skillMarkdown, rawConfigBytes } = buildConfigFixture(() => { toolExecutions += 1; });

  let turnIndex = 0;
  let toolCallIssuedForTurn = -1;
  let rawPayloadBytes = rawConfigBytes;
  let peakHeapUsedBytes = 0;
  let peakRssBytes = 0;

  const sampleMemory = () => {
    const mem = process.memoryUsage();
    if (mem.heapUsed > peakHeapUsedBytes) peakHeapUsedBytes = mem.heapUsed;
    if (mem.rss > peakRssBytes) peakRssBytes = mem.rss;
  };

  const kinds: Array<"json" | "code" | "diff" | "log"> = ["json", "code", "diff", "log"];
  const stream: StreamFn = async function* (request) {
    // Only issue a tool call during the normal agent turn before this turn's tool_result exists.
    const currentCallId = `call_turn_${turnIndex}`;
    const hasCurrentToolResult = request.messages.some(
      (msg) => Array.isArray(msg.content) && msg.content.some(
        (part) => part.type === "tool_result" && part.toolUseId === currentCallId,
      ),
    );
    const hasInspectTool = (request.tools ?? []).some((t) => t.name === "inspect_artifact");
    if (hasInspectTool && !hasCurrentToolResult && toolCallIssuedForTurn !== turnIndex) {
      toolCallIssuedForTurn = turnIndex;
      const callId = currentCallId;
      const argsJson = JSON.stringify({
        target: `artifacts/turn-${turnIndex}.${kinds[turnIndex % kinds.length]}`,
        format: kinds[turnIndex % kinds.length],
        turnIndex,
        includeMetadata: true,
        maxBytes: TOOL_OUTPUT_TARGET_BYTES,
      });
      const partial = {
        role: "assistant" as const,
        contentBlocks: [{ type: "tool_call" as const, id: callId, name: "inspect_artifact", args: argsJson }],
      };
      yield { type: "tool_call_start", id: callId, name: "inspect_artifact", partial };
      yield { type: "tool_call_end", id: callId, name: "inspect_artifact", arguments: argsJson, partial };
      yield {
        type: "done",
        response: {
          content: "",
          toolCalls: [{ id: callId, name: "inspect_artifact", arguments: argsJson }],
          stopReason: "tool_use",
        },
      };
      rawPayloadBytes += Buffer.byteLength(argsJson, "utf8");
      return;
    }

    const assistantText = makeFixedText(`assistant-turn-${turnIndex}`, ASSISTANT_TEXT_BYTES);
    rawPayloadBytes += Buffer.byteLength(assistantText, "utf8");
    yield {
      type: "text_delta",
      text: assistantText,
      partial: { role: "assistant", contentBlocks: [{ type: "text", text: assistantText }] },
    };
    yield {
      type: "done",
      response: {
        content: assistantText,
        toolCalls: [{
          id: `route_stop_${turnIndex}`,
          name: "route",
          arguments: JSON.stringify({ decision: [{ phase: "stop" }] }),
        }],
        stopReason: "tool_use",
      },
    };
  };

  const startMs = performance.now();
  const runtime = await AgentRuntime.init({ store });
  try {
    await runtime.load({
      kind: "tool",
      sourceId: "bench.source",
      values: tools,
    });
    await runtime.load({
      kind: "skill",
      sourceId: "bench.source",
      values: [{
        name: "bench-analysis",
        description: "Benchmark skill containing realistic multi-section instructions.",
        filePath: "/bench/skills/bench-analysis/SKILL.md",
        baseDir: "/bench/skills/bench-analysis",
        content: skillMarkdown,
      }],
    });

    const agentId = await runtime.createAgent({
      identity: "bench-agent-v1",
      model: { provider: "bench", id: "bench-model" },
      name: "bench-agent",
      description: "Deterministic storage benchmark agent.",
      prompt,
      tools: tools.map((t) => t.name),
      skills: ["bench-analysis"],
      resourceView: {
        agents: [],
        tools: ["bench.source"],
        skills: ["bench.source"],
        phases: [],
      },
      stream,
    } as Parameters<AgentRuntime["createAgent"]>[0]);

    for (let t = 0; t < TURNS; t++) {
      turnIndex = t;
      const userText = makeFixedText(`user-turn-${t}`, USER_TEXT_BYTES);
      rawPayloadBytes += Buffer.byteLength(userText, "utf8");
      rawPayloadBytes += TOOL_OUTPUT_TARGET_BYTES;
      const run = await runtime.run(agentId, userText, {
        idempotencyKey: `bench-turn-${t}`,
      });
      const boundary = await run.wait();
      if (boundary.type !== "completed") {
        throw new Error(`Benchmark turn ${t} did not complete: ${JSON.stringify(boundary)}`);
      }
      sampleMemory();
    }

    console.error(`[bench:${label}] toolExecutions=${toolExecutions} / ${TURNS}`);
    const walBytesBeforeCheckpoint = fileSizeBytes(`${dbPath}-wal`);
    const elapsedMs = performance.now() - startMs;

    const measureDiskBytes = (): number => {
      const db = new Database(dbPath, { readwrite: true });
      try {
        db.run("PRAGMA wal_checkpoint(TRUNCATE)");
      } finally {
        db.close();
      }
      const { sessionJsonlBytes: sj, toolResultsBytes: tr } = archiveSizeBreakdown(join(dir, "context-archives"));
      return fileSizeBytes(dbPath) + fileSizeBytes(`${dbPath}-wal`) + sj + tr;
    };

    const preCompactDiskBytes = measureDiskBytes();

    const compactStartMs = performance.now();
    await runtime.compact({
      now: new Date(Date.now() + 1_000).toISOString(),
      retentionMs: 0,
      pruneConsumedEvents: true,
      pruneOrphanSnapshots: true,
    });
    const compactElapsedMs = performance.now() - compactStartMs;
    const compactMem = process.memoryUsage();
    const compactPeakRssBytes = Math.max(peakRssBytes, compactMem.rss);
    const workingSet = await runtime.exportWorkingSet(agentId);
    const workingSetBytes = Buffer.byteLength(JSON.stringify(workingSet));
    sampleMemory();

    await runtime.close();

    const checkpointDb = new Database(dbPath, { readwrite: true });
    let blobStoredBytes = 0;
    let blobCount = 0;
    let blobRefCount = 0;
    try {
      checkpointDb.run("PRAGMA wal_checkpoint(TRUNCATE)");
      checkpointDb.run("PRAGMA incremental_vacuum");
      const tables = new Set(
        (checkpointDb.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>)
          .map((r) => r.name),
      );
      if (tables.has("blobs")) {
        const blobStats = checkpointDb.query(
          "SELECT COUNT(*) AS cnt, COALESCE(SUM(LENGTH(data)), 0) AS bytes FROM blobs",
        ).get() as { cnt: number; bytes: number };
        blobCount = blobStats.cnt;
        blobStoredBytes = blobStats.bytes;
      }
      if (tables.has("blob_refs")) {
        const refStats = checkpointDb.query("SELECT COUNT(*) AS cnt FROM blob_refs").get() as { cnt: number };
        blobRefCount = refStats.cnt;
      }
    } finally {
      checkpointDb.close();
    }

    const sqliteMainBytes = fileSizeBytes(dbPath);
    const walBytes = fileSizeBytes(`${dbPath}-wal`);
    const { sessionJsonlBytes, toolResultsBytes } = archiveSizeBreakdown(join(dir, "context-archives"));
    const afterCompactDiskBytes = sqliteMainBytes + walBytes + sessionJsonlBytes + toolResultsBytes;
    const totalDiskBytes = preCompactDiskBytes;

    return {
      label,
      turns: TURNS,
      rawPayloadBytes,
      sqliteMainBytes,
      walBytesBeforeCheckpoint,
      walBytes,
      sessionJsonlBytes,
      toolResultsBytes,
      blobStoredBytes,
      blobCount,
      blobRefCount,
      totalDiskBytes,
      preCompactDiskBytes,
      afterCompactDiskBytes,
      workingSetBytes,
      peakHeapUsedBytes,
      peakRssBytes,
      compactPeakRssBytes,
      elapsedMs: Math.round(elapsedMs),
      compactElapsedMs: Math.round(compactElapsedMs),
    };
  } finally {
    try { await runtime.close(); } catch { /* already closed */ }
    rmSync(dir, { recursive: true, force: true });
  }
}

const label = process.argv[2] ?? "current";
const result = await runBenchmark(label);

console.log(JSON.stringify(result, null, 2));
console.log("");
console.log(`| Metric | ${result.label} |`);
console.log("| :--- | ---: |");
console.log(`| turns | ${result.turns} |`);
console.log(`| rawPayloadBytes | ${formatMiB(result.rawPayloadBytes)} (${result.rawPayloadBytes}) |`);
console.log(`| sqliteMainBytes | ${formatMiB(result.sqliteMainBytes)} (${result.sqliteMainBytes}) |`);
console.log(`| walBytesBeforeCheckpoint | ${formatMiB(result.walBytesBeforeCheckpoint)} (${result.walBytesBeforeCheckpoint}) |`);
console.log(`| walBytes | ${formatKiB(result.walBytes)} (${result.walBytes}) |`);
console.log(`| sessionJsonlBytes | ${formatMiB(result.sessionJsonlBytes)} (${result.sessionJsonlBytes}) |`);
console.log(`| toolResultsBytes | ${formatMiB(result.toolResultsBytes)} (${result.toolResultsBytes}) |`);
console.log(`| blobStoredBytes | ${formatKiB(result.blobStoredBytes)} (${result.blobStoredBytes}) |`);
console.log(`| blobCount / blobRefCount | ${result.blobCount} / ${result.blobRefCount} |`);
console.log(`| preCompactDiskBytes | ${formatMiB(result.preCompactDiskBytes)} (${result.preCompactDiskBytes}) |`);
console.log(`| afterCompactDiskBytes | ${formatMiB(result.afterCompactDiskBytes)} (${result.afterCompactDiskBytes}) |`);
console.log(`| workingSetBytes | ${formatMiB(result.workingSetBytes)} (${result.workingSetBytes}) |`);
console.log(`| peakHeapUsedBytes | ${formatMiB(result.peakHeapUsedBytes)} (${result.peakHeapUsedBytes}) |`);
console.log(`| peakRssBytes | ${formatMiB(result.peakRssBytes)} (${result.peakRssBytes}) |`);
console.log(`| compactPeakRssBytes | ${formatMiB(result.compactPeakRssBytes)} (${result.compactPeakRssBytes}) |`);
console.log(`| elapsedMs / compactElapsedMs | ${result.elapsedMs} / ${result.compactElapsedMs} ms |`);
