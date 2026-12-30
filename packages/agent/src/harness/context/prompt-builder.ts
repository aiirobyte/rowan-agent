import type { AgentMessage, Skill } from "../../protocol";
import type {
  LlmRequest,
  LlmMessage,
  LlmContentBlock,
  LlmToolDefinition,
  ModelRef,
  JsonObject,
} from "@rowan-agent/models";
import { pickGenerationOptions } from "@rowan-agent/models";
import type { AgentGenerationOptions } from "../../runtime/configuration-snapshot";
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

export function latestUserInput(messages: AgentMessage[]): string {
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

export function conversationMessages(messages: AgentMessage[]): LlmMessage[] {
  return messages.flatMap((message): LlmMessage[] => {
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
            : message.content),
        ];
        return [{ role: "user", content: contentParts }];
      }
      return [{ role: "user", content: message.content }];
    }

    if (message.role === "assistant") {
      return [{ role: "assistant", content: message.content }];
    }

    if (message.role === "tool") {
      return [{ role: "tool", content: message.content }];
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
  messages: AgentMessage[];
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
