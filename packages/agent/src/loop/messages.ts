import type { StreamBlock } from "@rowan-agent/models";
import type {
  AgentId,
  AssistantContent,
  AssistantMessage,
  JsonObject,
  Message,
  MessageContent,
  MessageId,
  RunId,
  ToolCallId,
  ToolMessage,
  ToolMessageContent,
  UserContent,
  UserMessage,
} from "../runtime-events";
import { isJsonValue } from "../runtime/json";
import { createId, createTimestamp } from "../utils";

export type MessageIdentity = Readonly<{
  agentId?: AgentId;
  runId?: RunId;
  sequenceWithinRun?: number;
}>;

export function createMessage(
  role: "user",
  content: UserContent,
  metadata?: Record<string, unknown>,
  identity?: MessageIdentity,
): UserMessage;
export function createMessage(
  role: "assistant",
  content: AssistantContent,
  metadata?: Record<string, unknown>,
  identity?: MessageIdentity,
): AssistantMessage;
export function createMessage(
  role: "tool",
  content: ToolMessageContent,
  metadata?: Record<string, unknown>,
  identity?: MessageIdentity,
): ToolMessage;
export function createMessage(
  role: "user" | "assistant" | "tool",
  content: UserContent | AssistantContent | ToolMessageContent,
  metadata?: Record<string, unknown>,
  identity?: MessageIdentity,
): Message {
  const base = {
    id: createId("msg") as MessageId,
    agentId: (identity?.agentId ?? "") as AgentId,
    runId: (identity?.runId ?? "") as RunId,
    sequenceWithinRun: identity?.sequenceWithinRun ?? 0,
    createdAt: createTimestamp(),
    ...(metadata ? { metadata: metadata as JsonObject } : {}),
  };
  if (role === "user") return { ...base, role: "user", content: content as UserContent };
  if (role === "assistant") return { ...base, role: "assistant", content: content as AssistantContent };
  return { ...base, role: "tool", content: content as ToolMessageContent };
}

export function messageContentText(content: MessageContent): string {
  if (typeof content === "string") {
    return content;
  }

  return content
    .map((part) => {
      if (part.type === "text") return part.text;
      if (part.type === "thinking") return part.thinking;
      if (part.type === "tool_result") {
        return typeof part.result.content === "string"
          ? part.result.content
          : JSON.stringify(part.result.content);
      }
      if (part.type === "tool_use") return JSON.stringify(part.input);
      if (part.type === "image") return `[image:${part.mimeType}]`;
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

export function contentBlocksToMessageContent(blocks: readonly StreamBlock[]): AssistantContent {
  return blocks.map((block) => {
    if (block.type === "text") {
      return { type: "text" as const, text: block.text };
    }
    if (block.type === "thinking") {
      return { type: "thinking" as const, thinking: block.thinking, ...(block.signature ? { signature: block.signature } : {}) };
    }
    if (block.type === "tool_call") {
      let input: unknown = block.args;
      try {
        input = JSON.parse(block.args);
      } catch {
        // Keep raw arguments when the provider streamed incomplete or non-JSON input.
      }
      return {
        type: "tool_use" as const,
        toolCallId: block.id as ToolCallId,
        providerToolCallId: block.id,
        name: block.name,
        input: isJsonValue(input) ? input : null,
        ...(block.signature ? { signature: block.signature } : {}),
      };
    }
    return { type: "text" as const, text: JSON.stringify(block) };
  });
}
