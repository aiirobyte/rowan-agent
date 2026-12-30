import type { TextBlock } from "@rowan-agent/models";
import type {
  AssistantContent,
  AssistantMessage,
  InteractionRecord,
  Message,
} from "../runtime-events";

export const DEFAULT_INTERACTION_TEMPLATES: Record<
  "user_input" | "permission" | "elicitation" | "confirmation",
  Record<"answered" | "replied" | "cancelled", string>
> = {
  user_input: {
    answered: 'The user answered "{{prompt}}": {{answer}}',
    replied: "The user replied instead: {{reply}}",
    cancelled: "The user cancelled input: {{prompt}}",
  },
  permission: {
    answered: "The user granted permission: {{prompt}}",
    replied: "The user replied instead: {{reply}}",
    cancelled: "The user did not grant permission: {{prompt}}",
  },
  elicitation: {
    answered: 'The user answered "{{prompt}}": {{answer}}',
    replied: "The user replied instead: {{reply}}",
    cancelled: "The user cancelled elicitation: {{prompt}}",
  },
  confirmation: {
    answered: "The user confirmed: {{prompt}}",
    replied: "The user replied instead: {{reply}}",
    cancelled: "The user cancelled: {{prompt}}",
  },
};

export function renderInteractionText(
  record: Pick<InteractionRecord, "kind" | "status" | "prompt" | "answer" | "reply" | "result">,
): string {
  const template = record.result?.[record.status]
    ?? DEFAULT_INTERACTION_TEMPLATES[record.kind]?.[record.status]
    ?? "{{prompt}}";
  const answerStr = typeof record.answer === "string"
    ? record.answer
    : (record.answer !== undefined ? JSON.stringify(record.answer) : "");
  const replyStr = record.reply ?? "";
  return template
    .replaceAll("{{prompt}}", record.prompt)
    .replaceAll("{{answer}}", answerStr)
    .replaceAll("{{reply}}", replyStr);
}

/**
 * Message metadata key marking a parallel Phase's committed reply. The join Phase already
 * received that reply as a previous Phase output, so it stays out of later model context.
 */
export const PARALLEL_PHASE_METADATA_KEY = "parallelPhase";

export function isParallelPhaseOutput(message: Message): boolean {
  return message.role === "assistant" && message.metadata?.[PARALLEL_PHASE_METADATA_KEY] !== undefined;
}

/** Mark a canonical AssistantMessage as interrupted, retaining only user-visible text. */
export function interruptAssistantMessage(message: AssistantMessage): AssistantMessage {
  const content: AssistantContent = typeof message.content === "string"
    ? message.content
    : message.content
        .filter((part): part is TextBlock => part.type === "text")
        .map((part) => ({ type: "text", text: part.text }));
  return {
    ...message,
    content,
    interrupted: true,
  };
}
