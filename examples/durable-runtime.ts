import {
  AgentRuntime,
  InMemoryStore,
} from "@rowan-agent/agent/runtime";
import { createModelStream } from "@rowan-agent/models";

const runtime = await AgentRuntime.init({
  store: new InMemoryStore(),
  resolveModelStream: ({ snapshot }) => ({
    kind: "available",
    model: snapshot.model,
    stream: createModelStream(),
  }),
});

try {
  const agentId = await runtime.createAgent({
    identity: "example:concise-assistant",
    model: { provider: "openai", id: "gpt-4.1-mini" },
    name: "concise-assistant",
    description: "Draft concise responses.",
    prompt: "You are a concise assistant.",
    tools: [],
    skills: [],
  });

  const run = await runtime.run(agentId, "Draft a release summary.", {
    idempotencyKey: "run-example-summary",
  });

  console.log(`Agent ${agentId}; Run ${run.id}`);
  const boundary = await run.wait();
  if (boundary.type === "completed") {
    console.log(boundary.outcome.message);
  } else if (boundary.type === "input_required") {
    await run.respondInteraction({
      interactionId: boundary.interactions[0]!.id,
      input: "Focus on Runtime ownership and recovery semantics.",
    });
    const resumed = await run.wait();
    if (resumed.type === "completed") console.log(resumed.outcome.message);
  }
} finally {
  await runtime.close();
}
