import { expect, test } from "bun:test";
import { parseAgentDefinition } from "../src/runtime";
import { assertAgentDefinition, normalizeAgentDefinition, optionalPhaseSelection } from "../src/harness/definitions";

test("parseAgentDefinition parses the shared declarative fields", () => {
  expect(() => parseAgentDefinition(`---
name: reviewer
description: Review the current change.
tools: [read, read, bash]
skills: [testing]
phases:
  entry: verify
  select: [verify, verify]
extensions: [quality]
contexts: [project_context]
model: openai/gpt-5
---
Review the change and report concrete findings.
`));
  expect(() => assertAgentDefinition({
    name: "programmatic-unknown-key",
    description: "Unknown keys are outside the Agent Definition type.",
    prompt: "Loaded.",
    extensions: ["quality"],
  })).not.toThrow();

  const definition = parseAgentDefinition(`---
name: reviewer
description: Review the current change.
tools: [read, read, bash]
skills: [testing]
phases:
  entry: verify
  select: [verify, verify]
contexts: [project_context]
model: openai/gpt-5
---
Review the change and report concrete findings.
`);
  expect(definition).toEqual({
    name: "reviewer",
    description: "Review the current change.",
    prompt: "Review the change and report concrete findings.",
    tools: ["read", "bash"],
    skills: ["testing"],
    phases: { entry: "verify", select: ["verify"] },
    contexts: ["project_context"],
    model: { provider: "openai", id: "gpt-5" },
  });
});

test("parseAgentDefinition distinguishes inherited and explicitly empty selections", () => {
  expect(parseAgentDefinition(`---
name: inherited
description: Inherit candidates.
---
Use inherited candidates.
`)).toEqual({
    name: "inherited",
    description: "Inherit candidates.",
    prompt: "Use inherited candidates.",
  });

  expect(parseAgentDefinition(`---
name: empty
description: Select no candidates.
tools: []
skills: []
phases:
  entry: null
  select: []
contexts: []
---
Use no candidates.
`)).toEqual({
    name: "empty",
    description: "Select no candidates.",
    prompt: "Use no candidates.",
    tools: [],
    skills: [],
    phases: { entry: null, select: [] },
    contexts: [],
  });
});

test("parseAgentDefinition rejects malformed common fields", () => {
  expect(() => parseAgentDefinition(`---
name: invalid-list
description: Invalid list.
tools: read
---
Content.
`)).toThrow(/tools must be an array of strings/i);
  expect(() => parseAgentDefinition(`---
name: invalid-model
description: Invalid model.
model: /
---
Content.
`)).toThrow(/valid model reference/i);
  expect(() => parseAgentDefinition(`---
name: legacy-phases
description: Legacy Phase selection keys are rejected.
phases:
  entryPhaseId: verify
---
Content.
`)).toThrow(/unknown key "entryPhaseId"/i);
  expect(() => parseAgentDefinition(`---
name: empty-phases
description: Empty Phase selection objects are rejected.
phases: {}
---
Content.
`)).toThrow(/must not be empty/i);
  expect(() => parseAgentDefinition(`---
description: Missing name.
---
Content.
`)).toThrow(/name is required/i);
  expect(() => parseAgentDefinition(`---
name: missing-content
description: Missing content.
---
  `)).toThrow(/prompt is required/i);
  expect(() => parseAgentDefinition(`---
name: invalid-yaml
description: [
---
Content.
`)).toThrow();
});

test("optionalPhaseSelection normalizes shorthand lists and object selections", () => {
  expect(optionalPhaseSelection(["review", "-default"], "phases")).toEqual({ select: ["review", "-default"] });
  expect(optionalPhaseSelection([], "phases")).toEqual({ select: [] });
  expect(optionalPhaseSelection({ entry: "review" }, "phases")).toEqual({ entry: "review" });
  expect(optionalPhaseSelection({ entry: "review", select: ["review"] }, "phases"))
    .toEqual({ entry: "review", select: ["review"] });
  expect(optionalPhaseSelection({ entry: null }, "phases")).toEqual({ entry: null });
  expect(optionalPhaseSelection(undefined, "phases")).toBeUndefined();

  expect(() => optionalPhaseSelection({}, "phases")).toThrow(/must not be empty/);
  expect(() => optionalPhaseSelection({ entryPhaseId: "review" }, "phases"))
    .toThrow(/unknown key "entryPhaseId"/);
  expect(() => optionalPhaseSelection({ phaseIds: ["review"] }, "phases"))
    .toThrow(/unknown key "phaseIds"/);
  expect(() => optionalPhaseSelection("review", "phases"))
    .toThrow(/must be an array or an object/);
});

test("normalizeAgentDefinition defaults an omitted description to the name", () => {
  expect(normalizeAgentDefinition({ name: "reviewer" }, "Review the change."))
    .toEqual({ name: "reviewer", description: "reviewer", prompt: "Review the change." });
  expect(parseAgentDefinition(`---
name: reviewer
---
Review the change.
`)).toEqual({ name: "reviewer", description: "reviewer", prompt: "Review the change." });
  expect(() => normalizeAgentDefinition({ name: "reviewer", description: "" }, "Prompt."))
    .toThrow(/description/);
  expect(() => normalizeAgentDefinition({ name: "reviewer", description: "   " }, "Prompt."))
    .toThrow(/description/);
});
