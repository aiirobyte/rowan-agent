import type { PhaseOutput } from "../src/harness/phases/types";
import type { LlmRequest, LlmStreamEvent } from "@mori-ai/models";

const chatOutput: PhaseOutput = {
  route: "stop",
  message: "Hello.",
};

void chatOutput;

const llmRequest: LlmRequest = {
  model: { provider: "test", id: "model" },
  messages: [{ role: "user", content: "hello" }],
};
const llmEvent: LlmStreamEvent = { type: "done" };

void llmRequest;
void llmEvent;
