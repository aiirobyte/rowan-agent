import type { Skill } from "../../protocol";
import type {
  LlmRequest,
  LlmMessage,
  LlmContentBlock,
  LlmToolDefinition,
  ModelRef,
  JsonObject,
  JsonValue,
} from "@mori-ai/models";
import { pickGenerationOptions } from "@mori-ai/models";
import type { AgentGenerationOptions } from "../../runtime/configuration-snapshot";
import type { Message } from "../../runtime-events";
import { isParallelPhaseOutput, renderInteractionText } from "../../runtime/model-context";
import { buildContextDescription } from "./resource-formatter";
import { buildSystemPrompt } from "./system-prompt";
import { messageContentText } from "../../loop/messages";

export type PromptTool = { name: string; description: string; parameters: unknown };

export type SerializableTool = {
  name: string;
  description: string;
  parameters: unknown;
};

// ---------------------------------------------------------------------------
// Internal utilities
// ---------------------------------------------------------------------------

export function serializeSkills(skills: Skill[]): Array<{
  name: string;
  description: string;
  filePath: string;
  disableAutoInvocation?: boolean;
  disableModelInvocation?: boolean;
}> {
  return skills.map((skill) => ({
    name: skill.name,
    description: skill.description,
    filePath: skill.filePath,
    disableAutoInvocation: skill.disableAutoInvocation,
    disableModelInvocation: skill.disableModelInvocation,
  }));
}

export function latestUserInput(messages: readonly Message[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role === "user"
      && message.metadata?.kind !== "phase_prompt"
      && message.metadata?.kind !== "phase_input") {
      return messageContentText(message.content);
    }
  }

  return "";
}

function jsonText(value: JsonValue): string {
  return typeof value === "string" ? value : JSON.stringify(value) ?? "null";
}

/** One-way projection from canonical durable Message[] to SDK LlmMessage[]. */
export function conversationMessages(messages: readonly Message[]): LlmMessage[] {
  const toolInteractionTexts = new Map<string, string[]>();
  for (const message of messages) {
    if (message.role === "interaction" && message.toolCallId !== undefined) {
      const text = renderInteractionText(message);
      const existing = toolInteractionTexts.get(String(message.toolCallId));
      if (existing) {
        existing.push(text);
      } else {
        toolInteractionTexts.set(String(message.toolCallId), [text]);
      }
    }
  }

  return messages.flatMap((message): LlmMessage[] => {
    if (isParallelPhaseOutput(message)) return [];

    if (message.role === "interaction") {
      if (message.toolCallId !== undefined) return [];
      const text = renderInteractionText(message);
      const leading: LlmContentBlock[] = [];
      if (message.configuration?.notice !== undefined) {
        leading.push({ type: "text", text: message.configuration.notice });
      }
      if (message.contexts && message.contexts.length > 0) {
        leading.push({ type: "text", text: `<turn_context>\n${buildContextDescription(message.contexts)}\n</turn_context>` });
      }
      if (leading.length > 0) {
        return [{
          role: "user",
          content: [...leading, { type: "text", text }],
        }];
      }
      return [{ role: "user", content: text }];
    }

    if (message.role === "user") {
      const leading: LlmContentBlock[] = [];
      if (message.configuration?.notice !== undefined) {
        leading.push({ type: "text", text: message.configuration.notice });
      }
      if (message.contexts && message.contexts.length > 0) {
        const turnContextText = `<turn_context>\n${buildContextDescription(message.contexts)}\n</turn_context>`;
        leading.push({ type: "text", text: turnContextText });
      }
      if (leading.length > 0) {
        const contentParts: LlmContentBlock[] = [
          ...leading,
          ...(typeof message.content === "string"
            ? [{ type: "text" as const, text: message.content }]
            : message.content.map((part) => ({ ...part }))),
        ];
        return [{ role: "user", content: contentParts }];
      }
      return [{
        role: "user",
        content: typeof message.content === "string"
          ? message.content
          : message.content.map((part) => ({ ...part })),
      }];
    }

    if (message.role === "assistant") {
      if (typeof message.content === "string") {
        return [{ role: "assistant", content: message.content }];
      }
      const content: LlmContentBlock[] = message.content.map((part) => {
        if (part.type === "text" || part.type === "thinking") return { ...part };
        return {
          type: "tool_use",
          id: part.providerToolCallId ?? part.toolCallId,
          name: part.name,
          input: part.input,
          ...(part.signature ? { signature: part.signature } : {}),
        };
      });
      return [{ role: "assistant", content }];
    }

    if (message.role === "tool") {
      const content: LlmContentBlock[] = message.content.map((part) => {
        const isError = "isError" in part.result ? Boolean(part.result.isError) : !part.result.ok;
        const rawResult = Array.isArray(part.result.content)
          ? part.result.content
              .map((block: { type?: string; text?: string }) => (block?.type === "text" ? block.text : JSON.stringify(block)))
              .join("\n\n")
          : jsonText(part.result.content);
        const interactionTexts = toolInteractionTexts.get(String(part.toolCallId));
        let text = rawResult;
        if (interactionTexts && interactionTexts.length > 0) {
          const prefix = interactionTexts.join("\n\n");
          text = rawResult === "null" || rawResult.length === 0
            ? prefix
            : `${prefix}\n\n${rawResult}`;
        }
        return {
          type: "tool_result",
          toolUseId: part.providerToolCallId ?? String(part.toolCallId),
          content: text,
          ...(isError ? { isError: true } : {}),
        };
      });
      return [{ role: "tool", content }];
    }

    return [];
  });
}

// ---------------------------------------------------------------------------
// buildModelRequest — builds a complete LlmRequest
// ---------------------------------------------------------------------------

/** Input for building an LLM request — generic, not phase-specific. */
type ModelRequestInput = {
  systemPrompt: string;
  messages: readonly Message[];
  tools: Array<{ name: string; description: string; parameters: unknown; promptSnippet?: string; promptGuidelines?: readonly string[] }>;
  skills: Skill[];
  /** What the System Prompt lists; defaults to the request's tools and skills. */
  prompt?: {
    tools: Array<{ name: string; description: string; parameters: unknown; promptSnippet?: string; promptGuidelines?: readonly string[] }>;
    skills: Skill[];
  };
  promptGuidelines?: readonly string[];
  appendSystemPrompt?: string;
};

export function buildModelRequest(
  input: ModelRequestInput,
  options?: {
    model?: ModelRef;
    generation?: AgentGenerationOptions;
    sessionId?: string;
  },
): LlmRequest {
  const promptTools = input.prompt?.tools ?? input.tools;
  const promptSkills = input.prompt?.skills ?? input.skills;
  const toolMeta = promptTools.map((t) => ({
    name: t.name,
    description: t.description,
    promptSnippet: t.promptSnippet,
    promptGuidelines: t.promptGuidelines,
  }));

  let systemText = buildSystemPrompt({
    systemPrompt: input.systemPrompt,
    tools: toolMeta,
    skills: promptSkills.length > 0 ? serializeSkills(promptSkills) : undefined,
    promptGuidelines: input.promptGuidelines,
    appendSystemPrompt: input.appendSystemPrompt,
  });

  const messages: LlmMessage[] = [...conversationMessages(input.messages)];

  const modelTools: LlmToolDefinition[] = input.tools.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: (t.parameters ?? {}) as JsonObject,
  }));
  const generation = pickGenerationOptions(options?.generation);
  const providerOptions = options?.generation?.providerOptions;

  return {
    model: options?.model ?? { provider: "", id: "" },
    ...generation,
    ...(providerOptions === undefined ? {} : { providerOptions }),
    ...(options?.sessionId === undefined ? {} : { sessionId: options.sessionId }),
    system: systemText,
    messages,
    tools: modelTools.length > 0 ? modelTools : undefined,
  };
}
