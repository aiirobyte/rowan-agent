import type { AgentContext } from "./types";
import type {
  LlmToolCall,
  LlmTokenUsage,
  ModelRef,
  StreamBlock,
  ToolResult,
} from "@mori-ai/models";
import type { AssistantContent, Message, ToolMessageContent, ToolResultRecord } from "../runtime-events";
import type { PhaseOutput, PhaseContext, PhaseStatus } from "../harness/phases/types";
import type { RunInteractionDriver, RunInteractionRequest } from "../harness/phases/interactions";
import type { AgentConfig, UserInput } from "../runtime/contracts";
import type { AgentId, JsonObject, JsonValue, RunId } from "../runtime-events";
import type { ScopeRef } from "@mori-ai/models";

export type { PhaseOutput };

export type ModelInvokeOutput = {
  text: string;
  contentBlocks: StreamBlock[];
  toolCalls: LlmToolCall[];
  stopReason?: string;
  model?: ModelRef;
  usage?: LlmTokenUsage;
};

export type InternalModelLoopOptions = {
  prompt: string;
  tools?: readonly string[];
  maxToolRounds?: number;
};

/** Execution capabilities for a phase — operates on PhaseContext. */
export type PhaseExecution = {
  invokeModel(context: PhaseContext, options?: { output?: "reply" | "internal" }): Promise<ModelInvokeOutput>;
  runInternalModelLoop(context: PhaseContext, options: InternalModelLoopOptions): Promise<ModelInvokeOutput>;
  reportStatus(status: PhaseStatus): Promise<void>;
  executeTools(
    context: AgentContext,
    toolCalls: readonly LlmToolCall[],
    contentBlocks?: readonly StreamBlock[],
    meta?: { model?: ModelRef; usage?: LlmTokenUsage },
  ): Promise<readonly ToolResultRecord[]>;
  interaction: RunInteractionDriver;
  /** Ask the host/user for input on this Run and wait for the answer without tearing down the Phase. */
  ask?(request: RunInteractionRequest): Promise<JsonValue>;
  /** Child Agents of the Agent running this Phase. */
  agents: {
    /**
     * Creates a child Agent and starts its Run, or continues a child given by
     * `agentId`: a Run waiting for input resumes with `input` as the answer, a
     * running one queues a new Run behind it, a settled one starts a new Run.
     * The caller observes outcomes and escalates interactions directly via the Run handle.
     */
    delegate(options: DelegateOptions): Promise<DelegateResult>;
  };
  /** Message lifecycle manager for streaming updates from programmatic phases */
  messages: PhaseMessageManager;
};

/** Message lifecycle manager for streaming updates */
export type PhaseMessageManager = {
  /** Get all visible messages in the transcript */
  visible(): Message[];
  /** Reserve the eventual message identity before stream deltas arrive. */
  reserve(role: "assistant" | "tool", metadata?: Record<string, unknown>): string;
  /** Start a new message stream, returns message id */
  start(role: "assistant" | "tool", content: AssistantContent | ToolMessageContent, metadata?: Record<string, unknown>): string;
  /** Stream a text delta */
  update(messageId: string, delta: string): Promise<void>;
  /** Replace the active message content with canonical assistant content parts */
  replaceContent(messageId: string, content: AssistantContent): void;
  /** End the message stream, appends to transcript */
  end(messageId: string, meta?: { model?: ModelRef; usage?: LlmTokenUsage }): Promise<void>;
  /** Drop an unstarted stream that produced no content. */
  discard(messageId: string): void;
};

/** Tool execution lifecycle manager */
export type PhaseToolExecutionManager = {
  /** Start tool execution */
  start(toolCallId: string, toolName: string, args: unknown): Promise<void>;
  /** End tool execution */
  end(toolCallId: string, toolName: string, result: ToolResult, isError: boolean): Promise<void>;
};

/** Starts or continues a child Agent of the Agent running the Phase. */
export type DelegateOptions = Readonly<{
  /** A child to continue; omitted, a new child is created. */
  agentId?: AgentId;
  /** Builds the new child's configuration; called only when creating. */
  create: () => AgentConfig | Promise<AgentConfig>;
  input: UserInput;
  /** Agent metadata and the first Run's metadata when creating; Run metadata when continuing. */
  metadata?: JsonObject;
  /** Creates an ephemeral child backed by the runtime's internal in-memory store. */
  ephemeral?: boolean;
  /** Optional working directory for the child Run. */
  cwd?: string;
  /** Optional scope for the child Run. */
  scope?: ScopeRef;
  /** Optional timeout in milliseconds for an ephemeral child Run. */
  timeoutMs?: number;
  /** Optional abort signal for an ephemeral child Run. */
  signal?: AbortSignal;
  /** Defaults to a key derived from this Phase execution, so a re-executed Phase finds its child again. */
  idempotencyKey?: string;
}>;

export type DelegateResult = Readonly<{ agentId: AgentId; runId: RunId; created: boolean }>;
