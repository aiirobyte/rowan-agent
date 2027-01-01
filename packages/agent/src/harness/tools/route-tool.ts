import Type from "typebox";
import type { Tool } from "../../runtime/contracts";
import type { PhaseDefinition } from "../../harness/phases/types";
import { phaseInputSchema } from "../../harness/phases/input";
import { buildStructuredSection } from "../context/resource-formatter";

export const PhaseRouteTool = "route";

export type RouteToolArgs = {
  decision: Array<{ phase: string; reason?: string; payload?: unknown }>;
  instruction?: string;
};

function buildPhaseEntry(p: Pick<PhaseDefinition, 'name' | 'description' | 'tools' | 'bundledSkills' | 'input' | 'isolated'>): Record<string, string> {
  const entry: Record<string, string> = { name: p.name, description: p.description };
  if (p.tools && p.tools.length > 0) {
    entry.available_tools = p.tools.join(", ");
  }
  if (p.input !== undefined) {
    entry.payload_schema = JSON.stringify(phaseInputSchema(p.input));
  } else {
    entry.payload_schema = "any JSON-safe value";
  }
  return entry;
}

function buildRouteDescription(
  availablePhases: Pick<PhaseDefinition, 'name' | 'description' | 'tools' | 'bundledSkills' | 'input' | 'isolated'>[],
  hasStopPhase: boolean,
): string {
  const routablePhases = availablePhases.filter(({ name }) => name !== "stop");
  const phasesBlock = buildStructuredSection("phase", [
    ...routablePhases.map(buildPhaseEntry),
    {
      name: "previous",
      description: "Return to the phase that routed here; stops when there is none",
    },
    {
      name: "stop",
      description: hasStopPhase
        ? "Complete the task; when the current reply has no final user-facing conclusion, the built-in Stop Phase provides one"
        : "Complete the task; the current reply is the final user-facing outcome",
    },
  ]);

  return [
    "Route is optional. Omit it when the current reply should wait for more user input and remain in the current phase.",
    "",
    "Rules:",
    "- Call route only to continue execution immediately in one or more phases, or to explicitly stop.",
    "- `decision` lists phase executions; a single target equal to the current phase starts another iteration of that phase.",
    "- `previous` returns to the phase that routed here; stops when there is none.",
    hasStopPhase
      ? "- `stop` completes the task; when the current reply has no final user-facing conclusion, the built-in Stop Phase provides one. Use it only when the task is complete and no further user input is needed, and make it the only target."
      : "- `stop` completes the task with the current reply as the final user-facing outcome. Use it only when the task is complete and no further user input is needed, and make it the only target.",
    "- Each target may include `phase`, `reason`, `payload`.",
    "- A phase may appear multiple times as independent execution instances.",
    "- `payload` MUST match the phase's `payload_schema`",
    "- `instruction` is optional shared guidance for all phases.",
    "- Executions are independent and concurrent; order is irrelevant.",
    "- Do not call route in the same response as an ordinary tool; finish ordinary tools first.",
    "",
    "<available_phases>",
    phasesBlock,
    "</available_phases>",
  ].join("\n");
}

/**
 * Create a route tool with the available phase names as valid route targets.
 * The execute function is a no-op placeholder - phase routing is handled by
 * intercepting route tool calls in each phase's run function.
 */
export function createRouteTool(
  availablePhases: Pick<PhaseDefinition, 'name' | 'description' | 'tools' | 'bundledSkills' | 'input' | 'isolated' | 'disableAutoInvocation' | 'promptGuidelines'>[],
  options: Readonly<{ hasStopPhase?: boolean }> = {},
): Tool {
  const hasStopPhase = options.hasStopPhase ?? availablePhases.some(({ name }) => name === "stop");
  const routablePhases = availablePhases.filter(({ name }) => name !== "stop" && name !== "previous");
  const phaseGuidelines = availablePhases
    .filter((phase) => phase.disableAutoInvocation !== true)
    .flatMap((phase) => phase.promptGuidelines ?? []);
  const decisionTargets = [
    ...routablePhases.map((phase) => Type.Object({
      phase: Type.Literal(phase.name),
      reason: Type.Optional(Type.String({ description: "Brief reason for this decision" })),
      payload: Type.Optional(
        phase.input === undefined
          ? Type.Unknown({ description: "Any JSON-safe value for the target phase" })
          : phaseInputSchema(phase.input),
      ),
    })),
    Type.Object({
      phase: Type.Literal("previous"),
      reason: Type.Optional(Type.String({ description: "Brief reason for this decision" })),
      payload: Type.Optional(Type.Unknown({ description: "Optional payload for the previous Phase" })),
    }),
    Type.Object({
      phase: Type.Literal("stop"),
      reason: Type.Optional(Type.String({ description: "Brief reason for this decision" })),
      payload: Type.Optional(Type.Unknown({ description: "Optional stop payload" })),
    }),
  ];

  return {
    name: PhaseRouteTool,
    version: "1",
    description: buildRouteDescription(availablePhases, hasStopPhase),
    promptSnippet: hasStopPhase
      ? "Route is optional: omit it to remain in the current phase and wait for user input; use it for immediate phase execution, or use stop to complete the task and obtain a final user-facing conclusion when needed."
      : "Route is optional: omit it to remain in the current phase and wait for user input; use it for immediate phase execution, or use stop to complete the task with the current reply as the final outcome.",
    promptGuidelines: [
      "Do not call route together with ordinary tools.",
      hasStopPhase
        ? "Use route(stop) only when the current user request or task is complete; the Stop Phase will provide the final user-facing conclusion."
        : "Use route(stop) only when the current user request or task is complete; your current reply will become the final user-facing outcome.",
      ...phaseGuidelines,
    ],
    parameters: Type.Object({
      decision: Type.Array(Type.Union(decisionTargets), { description: "Phase executions to start", minItems: 1 }),
      instruction: Type.Optional(Type.String({ description: "Overall instruction, passed as context" })),
    }),
    // No-op: this tool is intercepted by phases, never executed via tool execution
    execute: async () => ({
      ok: true,
      content: "",
    }),
  };
}

/** Extract route tool call from collected tool calls. Returns undefined if not found. */
export function extractRouteCall(toolCalls: Array<{ name: string; args?: unknown; arguments?: unknown }>): RouteToolArgs | undefined {
  const routeCalls = toolCalls.filter(t => t.name === PhaseRouteTool);
  if (routeCalls.length !== 1) return undefined;
  const routeCall = routeCalls[0]!;
  const callArgs = routeCall.arguments !== undefined ? routeCall.arguments : routeCall.args;

  let args: Record<string, unknown>;
  if (typeof callArgs === "string") {
    try {
      const parsed: unknown = JSON.parse(callArgs);
      args = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
        ? parsed as Record<string, unknown>
        : {};
    } catch {
      return { decision: [{ phase: "" }] };
    }
  } else {
    args = callArgs !== null && typeof callArgs === "object"
      ? callArgs as Record<string, unknown>
      : {};
  }

  // Extract decision array
  const decisionRaw = args.decision;
  let decision: RouteToolArgs["decision"] = [];

  if (Array.isArray(decisionRaw)) {
    decision = decisionRaw.map((d: unknown) => {
      const obj = d !== null && typeof d === "object" ? d as Record<string, unknown> : {};
      return {
        // Empty phase is an invalid target sentinel. Never coerce malformed
        // input to stop: only an explicit, valid stop target may terminate.
        phase: typeof obj.phase === "string" ? obj.phase : "",
        reason: typeof obj?.reason === "string" ? obj.reason : undefined,
        payload: obj?.payload,
      };
    });
  } else if (decisionRaw !== undefined) {
    decision = [{ phase: "" }];
  }

  return {
    decision,
    instruction: typeof args.instruction === "string" ? args.instruction : undefined,
  };
}
