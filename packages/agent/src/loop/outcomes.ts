import type { Message, Outcome, OutcomeId, ToolCallId, ToolResultRecord } from "../runtime-events";
import type { PhaseOutput } from "../harness/phases/types";
import { createId } from "../utils";

export type LoopOutcome = Outcome & Readonly<{ display?: boolean }>;

type ExtractedToolResult = ToolResultRecord;

function parseToolResult(content: string): ExtractedToolResult | undefined {
  try {
    const parsed = JSON.parse(content) as Partial<ExtractedToolResult>;
    if (
      typeof parsed.toolCallId === "string" &&
      typeof parsed.toolName === "string" &&
      typeof parsed.ok === "boolean"
    ) {
      const base = {
        toolCallId: parsed.toolCallId as ToolCallId,
        toolName: parsed.toolName,
        content: parsed.content ?? null,
      };
      if (parsed.ok) {
        return { ...base, ok: true };
      }
      return {
        ...base,
        ok: false,
        error: typeof (parsed as { error?: unknown }).error === "string"
          ? (parsed as { error: string }).error
          : "Tool execution failed.",
      };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function extractToolResults(transcript: readonly Message[]): NonNullable<Outcome["toolResults"]> {
  const results: ExtractedToolResult[] = [];
  for (const msg of transcript) {
    if (msg.role !== "tool") continue;
    for (const part of msg.content) {
      if (part.type !== "tool_result") continue;
      if (typeof part.result.content === "string") {
        const result = parseToolResult(part.result.content);
        if (result) {
          results.push(result);
        }
      }
    }
  }
  return results;
}

export const createOutcome = {
  phaseNotFound(output: PhaseOutput): LoopOutcome {
    return {
      id: createId("out") as OutcomeId,
      message: `Phase "${output.phase ?? "Unknown"}" not found.`,
      display: true,
    };
  },

  default(output: PhaseOutput, transcript?: readonly Message[]): LoopOutcome {
    const toolResults = transcript ? extractToolResults(transcript) : [];
    const message = output.message || output.routeReason || `${output.phase ?? "Unknown"} phase completed.`;
    return {
      id: createId("out") as OutcomeId,
      message,
      ...(output.payload !== undefined ? { payload: output.payload as never } : {}),
      ...(toolResults.length > 0 ? { toolResults } : {}),
    };
  },

  phase(output: PhaseOutput, transcript?: readonly Message[]): LoopOutcome {
    return {
      ...this.default(output, transcript),
      display: true,
    };
  },

  aborted(): LoopOutcome {
    return { id: createId("out") as OutcomeId, message: "Agent run aborted." };
  },

  error(message: string): LoopOutcome {
    return { id: createId("out") as OutcomeId, message, display: true };
  },
};
