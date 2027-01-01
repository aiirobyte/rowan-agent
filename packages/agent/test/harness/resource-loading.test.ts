import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadSkill, loadSkills } from "../../src/harness/skills";
import { loadPhase, loadPhases } from "../../src/harness/phases";
import { loadAgent, loadAgents } from "../../src/harness/definitions";
import { requireSingleResource } from "../../src/harness/resource-validation";

async function createResourceDir(prefix: string, resource: string, id: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const dir = join(root, id);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, resource), "");
  return root;
}

test("Skill metadata follows Pi fallback and warning-compatible loading", async () => {
  const root = await createResourceDir("rowan-skill-metadata-", "SKILL.md", "valid-skill");
  try {
    const skillPath = join(root, "valid-skill", "SKILL.md");
    await writeFile(skillPath, `---
name: valid-skill
description: A valid description.
disable-model-invocation: true
---

Skill body.
`);

    const result = await loadSkill(skillPath);
    expect(result.skipped).toEqual([]);
    expect(result.warnings).toEqual([]);
    const skill = requireSingleResource(result);
    expect(skill.name).toBe("valid-skill");
    expect("id" in skill).toBe(false);
    expect(skill.description).toBe("A valid description.");
    expect(skill.disableModelInvocation).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Skills with missing descriptions are skipped with a diagnostic", async () => {
  const root = await createResourceDir("rowan-skill-description-", "SKILL.md", "missing-description");
  try {
    const skillPath = join(root, "missing-description", "SKILL.md");
    await writeFile(skillPath, "---\nname: missing-description\n---\nSkill body.");

    const single = await loadSkill(skillPath);
    expect(single.values).toEqual([]);
    expect(single.skipped[0]).toMatchObject({
      kind: "invalid",
      code: "invalid_metadata",
      resourceKind: "skill",
      path: "SKILL.md",
      message: expect.stringContaining("description is required"),
    });

    const batch = await loadSkills(root);
    expect(batch.values).toEqual([]);
    expect(batch.skipped).toHaveLength(1);
    expect(batch.skipped[0]).toMatchObject({
      path: "missing-description/SKILL.md",
      code: "invalid_metadata",
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Invalid Skill IDs and long descriptions warn but still load", async () => {
  const root = await createResourceDir("rowan-skill-invalid-id-", "SKILL.md", "Bad_ID");
  try {
    const skillPath = join(root, "Bad_ID", "SKILL.md");
    await writeFile(skillPath, `---
name: Bad_ID
description: ${"x".repeat(1025)}
---
Skill body.
`);

    const result = await loadSkill(skillPath);
    const skill = requireSingleResource(result);
    expect(skill.name).toBe("Bad_ID");
    expect(skill.description.length).toBe(1025);
    expect(result.skipped).toEqual([]);
    expect(result.warnings.map((warning) => warning.code)).toEqual([
      "invalid_resource_name",
      "invalid_metadata",
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Skill names are trimmed and compared case-sensitively", async () => {
  const root = await createResourceDir("rowan-skill-trim-", "SKILL.md", "trimmed-skill");
  try {
    const skillPath = join(root, "trimmed-skill", "SKILL.md");
    await writeFile(skillPath, `---
name: "  trimmed-skill  "
description: Trimmed.
---
Body.
`);
    const result = await loadSkill(skillPath);
    expect(requireSingleResource(result).name).toBe("trimmed-skill");
    expect(result.warnings).toEqual([]);

    await writeFile(skillPath, `---
name: Trimmed-Skill
description: Case differs.
---
Body.
`);
    const mismatched = await loadSkill(skillPath);
    expect(requireSingleResource(mismatched).name).toBe("Trimmed-Skill");
    expect(mismatched.warnings.map((warning) => warning.code)).toContain("invalid_resource_name");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Phase metadata falls back to its directory name and preserves explicit names", async () => {
  const root = await createResourceDir("rowan-phase-metadata-", "PHASE.md", "review-phase");
  try {
    const phasePath = join(root, "review-phase", "PHASE.md");
    await writeFile(phasePath, `---
description: A valid phase description.
---

Phase body.
`);

    const phase = requireSingleResource(await loadPhase(phasePath));
    expect(phase.name).toBe("review-phase");
    expect("id" in phase).toBe(false);

    await writeFile(phasePath, `---
name: "  Legacy-Phase  "
description: A valid phase description.
---

Phase body.
`);
    const namedPhase = requireSingleResource(await loadPhase(phasePath));
    expect(namedPhase.name).toBe("Legacy-Phase");
    expect("id" in namedPhase).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Phase descriptions default to the Phase name", async () => {
  const root = await createResourceDir("rowan-phase-description-", "PHASE.md", "missing-description");
  try {
    const phasePath = join(root, "missing-description", "PHASE.md");
    await writeFile(phasePath, "---\nname: missing-description\n---\nPhase body.");

    expect(requireSingleResource(await loadPhase(phasePath)).description).toBe("missing-description");
    const phases = await loadPhases(root);
    expect(phases.values.map((phase) => phase.description)).toEqual(["missing-description"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Phase loading reuses declarative list and model normalization", async () => {
  const root = await createResourceDir("rowan-phase-definition-", "PHASE.md", "review-phase");
  try {
    const phasePath = join(root, "review-phase", "PHASE.md");
    await writeFile(phasePath, `---
name: review-phase
description: Review the current change.
tools: [read, read, bash]
skills: ordinary metadata
model: openai/gpt-5
---
Review the change.
`);

    const phase = requireSingleResource(await loadPhase(phasePath));
    expect(phase.tools).toEqual(["read", "bash"]);
    expect(phase.bundledSkills).toBeUndefined();
    expect(phase.metadata).toEqual({ skills: "ordinary metadata" });
    expect(phase.model).toEqual({ provider: "openai", id: "gpt-5" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Phase loading accepts previous targets and parses prompt-guidelines", async () => {
  const root = await createResourceDir("rowan-phase-guidelines-", "PHASE.md", "review-phase");
  try {
    const phasePath = join(root, "review-phase", "PHASE.md");
    await writeFile(phasePath, `---
name: review-phase
description: Review the current change.
target: previous
prompt-guidelines:
  - Preserve existing behavior.
  - Report only verified findings.
---
Review the change.
`);

    const phase = requireSingleResource(await loadPhase(phasePath));
    expect(phase.target).toBe("previous");
    expect(phase.promptGuidelines).toEqual([
      "Preserve existing behavior.",
      "Report only verified findings.",
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Phase prompt-guidelines reject empty or non-string entries", async () => {
  const root = await createResourceDir("rowan-phase-invalid-guidelines-", "PHASE.md", "review-phase");
  try {
    const phasePath = join(root, "review-phase", "PHASE.md");
    await writeFile(phasePath, `---
name: review-phase
description: Review the current change.
prompt-guidelines:
  - Preserve existing behavior.
  - " "
---
Review the change.
`);

    const result = await loadPhase(phasePath);
    expect(result.values).toEqual([]);
    expect(result.skipped[0]).toMatchObject({
      kind: "invalid",
      code: "invalid_metadata",
      path: "PHASE.md",
      message: expect.stringContaining("prompt-guidelines[1] must be a non-empty string"),
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Reserved Phase names are skipped", async () => {
  const root = await createResourceDir("rowan-phase-reserved-", "PHASE.md", "previous");
  try {
    const phasePath = join(root, "previous", "PHASE.md");
    await writeFile(phasePath, `---
name: previous
description: Reserved.
---
Body.
`);
    const result = await loadPhase(phasePath);
    expect(result.values).toEqual([]);
    expect(result.skipped[0]).toMatchObject({
      kind: "invalid",
      code: "reserved_name",
      resourceKind: "phase",
      path: "PHASE.md",
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Phase loading bundles Skills from skills/<id>/SKILL.md sorted by name", async () => {
  const root = await createResourceDir("rowan-phase-skills-", "PHASE.md", "review-phase");
  try {
    const phaseDir = join(root, "review-phase");
    await writeFile(join(phaseDir, "PHASE.md"), `---
name: review-phase
description: Review the current change.
---
Review the change.
`);
    await mkdir(join(phaseDir, "skills", "z-code"), { recursive: true });
    await writeFile(join(phaseDir, "skills", "z-code", "SKILL.md"), `---
name: code-review
description: Review code for correctness.
---
Review code.
`);
    await mkdir(join(phaseDir, "skills", "a-docs"), { recursive: true });
    await writeFile(join(phaseDir, "skills", "a-docs", "SKILL.md"), `---
name: docs-review
description: Review docs.
---
Review docs.
`);

    const result = await loadPhase(phaseDir);
    const phase = requireSingleResource(result);
    expect(result.skipped).toEqual([]);
    expect((phase.bundledSkills ?? []).map((skill) => skill.name)).toEqual([
      "code-review",
      "docs-review",
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Flat direct-child Skills are rejected as illegal nesting without invalidating the Phase", async () => {
  const root = await createResourceDir("rowan-phase-flat-skill-", "PHASE.md", "review-phase");
  try {
    const phaseDir = join(root, "review-phase");
    await writeFile(join(phaseDir, "PHASE.md"), `---
name: review-phase
description: Review the current change.
---
Review the change.
`);
    await mkdir(join(phaseDir, "code-review"), { recursive: true });
    await writeFile(join(phaseDir, "code-review", "SKILL.md"), `---
name: code-review
description: Review code.
---
Review code.
`);

    const result = await loadPhase(phaseDir);
    const phase = requireSingleResource(result);
    expect(phase.bundledSkills).toBeUndefined();
    expect(result.skipped[0]).toMatchObject({
      kind: "invalid",
      code: "illegal_nesting",
      resourceKind: "skill",
      path: "code-review/SKILL.md",
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Phase Settings direct exports are not treated as a Phase contract", async () => {
  const root = await createResourceDir("rowan-phase-settings-export-", "PHASE.md", "configured-phase");
  try {
    const phaseDir = join(root, "configured-phase");
    await writeFile(join(phaseDir, "PHASE.md"), `---
name: configured-phase
description: A configurable phase.
---
Configure the phase.
`);
    await writeFile(join(phaseDir, "index.ts"), `
export function settings() {
  return { sections: [] };
}
`);

    const result = await loadPhase(phaseDir);
    expect(result.skipped).toEqual([]);
    const phase = requireSingleResource(result);
    expect(phase.name).toBe("configured-phase");
    expect("run" in phase).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("A malformed child Skill loses only its own subtree", async () => {
  const root = await createResourceDir("rowan-phase-invalid-bundle-", "PHASE.md", "review-phase");
  try {
    const phaseDir = join(root, "review-phase");
    await writeFile(join(phaseDir, "PHASE.md"), `---
name: review-phase
description: Review the current change.
---
Review the change.
`);
    await mkdir(join(phaseDir, "skills", "broken"), { recursive: true });
    await writeFile(
      join(phaseDir, "skills", "broken", "SKILL.md"),
      "---\nname: broken\n---\nNo description.\n",
    );
    await mkdir(join(phaseDir, "skills", "good"), { recursive: true });
    await writeFile(
      join(phaseDir, "skills", "good", "SKILL.md"),
      "---\nname: good\ndescription: Good skill.\n---\nGood.\n",
    );

    const result = await loadPhase(phaseDir);
    const phase = requireSingleResource(result);
    expect((phase.bundledSkills ?? []).map((skill) => skill.name)).toEqual(["good"]);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]).toMatchObject({
      kind: "invalid",
      code: "invalid_metadata",
      resourceKind: "skill",
      path: "skills/broken/SKILL.md",
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Deeper nested Skills report illegal nesting and are never promoted", async () => {
  const root = await createResourceDir("rowan-phase-nested-skill-", "PHASE.md", "review-phase");
  try {
    const phaseDir = join(root, "review-phase");
    await writeFile(join(phaseDir, "PHASE.md"), `---
name: review-phase
description: Review the current change.
---
Review the change.
`);
    await mkdir(join(phaseDir, "attachment", "nested"), { recursive: true });
    await writeFile(join(phaseDir, "attachment", "nested", "SKILL.md"), `---
name: nested
description: Nested Skill.
---
Nested.
`);

    const result = await loadPhase(phaseDir);
    const phase = requireSingleResource(result);
    expect(phase.bundledSkills).toBeUndefined();
    expect(result.skipped).toContainEqual(expect.objectContaining({
      kind: "invalid",
      code: "illegal_nesting",
      resourceKind: "skill",
      path: "attachment/nested/SKILL.md",
    }));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("loaders accept an exact marker or its directory", async () => {
  const root = await createResourceDir("rowan-phase-marker-or-dir-", "PHASE.md", "review-phase");
  try {
    const phaseDir = join(root, "review-phase");
    await writeFile(join(phaseDir, "PHASE.md"), `---
name: review-phase
description: Review.
---
Body.
`);
    const byDir = await loadPhase(phaseDir);
    const byMarker = await loadPhase(join(phaseDir, "PHASE.md"));
    expect(byDir.values.map((phase) => phase.name)).toEqual(["review-phase"]);
    expect(byMarker.values.map((phase) => phase.name)).toEqual(["review-phase"]);
    expect(byDir.skipped).toEqual([]);
    expect(byMarker.skipped).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Singular missing marker returns zero with a diagnostic", async () => {
  const root = await mkdtemp(join(tmpdir(), "rowan-missing-marker-"));
  try {
    const empty = join(root, "empty");
    await mkdir(empty);
    const result = await loadSkill(empty);
    expect(result.values).toEqual([]);
    expect(result.skipped[0]).toMatchObject({
      kind: "missing",
      code: "path_missing",
      resourceKind: "skill",
      path: "SKILL.md",
    });

    const missingRoot = await loadSkill(join(root, "does-not-exist"));
    expect(missingRoot.values).toEqual([]);
    expect(missingRoot.skipped[0]).toMatchObject({
      kind: "missing",
      code: "path_missing",
      path: join(root, "does-not-exist"),
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Plural loaders prefer a root marker even when malformed", async () => {
  const root = await createResourceDir("rowan-plural-root-marker-", "SKILL.md", "root-skill");
  try {
    const rootDir = join(root, "root-skill");
    await writeFile(join(rootDir, "SKILL.md"), "---\nname: root-skill\n---\nMissing description.\n");
    await mkdir(join(rootDir, "child-skill"), { recursive: true });
    await writeFile(
      join(rootDir, "child-skill", "SKILL.md"),
      "---\nname: child-skill\ndescription: Child.\n---\nChild.\n",
    );

    const result = await loadSkills(rootDir);
    expect(result.values).toEqual([]);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]).toMatchObject({
      kind: "invalid",
      code: "invalid_metadata",
      path: "SKILL.md",
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Plural loaders ignore unrelated directories and sort by relative path", async () => {
  const root = await mkdtemp(join(tmpdir(), "rowan-plural-sort-"));
  try {
    for (const [dir, name] of [["b-dir", "zeta"], ["a-dir", "alpha"]] as const) {
      await mkdir(join(root, dir), { recursive: true });
      await writeFile(
        join(root, dir, "SKILL.md"),
        `---\nname: ${name}\ndescription: ${name}.\n---\n${name}.\n`,
      );
    }
    await mkdir(join(root, "node_modules", "opaque"), { recursive: true });
    await writeFile(
      join(root, "node_modules", "opaque", "SKILL.md"),
      "---\nname: opaque\ndescription: Opaque.\n---\nOpaque.\n",
    );
    await mkdir(join(root, "empty"), { recursive: true });

    const result = await loadSkills(root);
    expect(result.values.map((skill) => skill.name)).toEqual(["alpha", "zeta"]);
    expect(result.skipped).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Duplicate sibling names keep the first valid sibling and report the collision", async () => {
  const root = await mkdtemp(join(tmpdir(), "rowan-duplicate-skill-"));
  try {
    await mkdir(join(root, "a-dir"), { recursive: true });
    await writeFile(
      join(root, "a-dir", "SKILL.md"),
      "---\nname: dup\ndescription: First.\n---\nFirst.\n",
    );
    await mkdir(join(root, "b-dir"), { recursive: true });
    await writeFile(
      join(root, "b-dir", "SKILL.md"),
      "---\nname: dup\ndescription: Second.\n---\nSecond.\n",
    );

    const result = await loadSkills(root);
    expect(result.values.map((skill) => skill.description)).toEqual(["First."]);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]).toMatchObject({
      kind: "collision",
      code: "duplicate_name",
      resourceKind: "skill",
      path: "b-dir/SKILL.md",
      relatedPath: "a-dir/SKILL.md",
      name: "dup",
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Standalone results include sourceId only when supplied", async () => {
  const root = await createResourceDir("rowan-skill-source-", "SKILL.md", "bad-name");
  try {
    const skillPath = join(root, "bad-name", "SKILL.md");
    await writeFile(skillPath, "---\nname: Bad Name\ndescription: Bad.\n---\nBad.\n");

    const standalone = await loadSkill(skillPath);
    expect(standalone.skipped[0]?.sourceId).toBeUndefined();
    expect("sourceId" in (standalone.skipped[0] ?? {})).toBe(false);

    const sourced = await loadSkill(skillPath, { sourceId: "my-source" });
    expect(sourced.skipped[0]?.sourceId).toBe("my-source");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("A file occupying a container reports expected_directory", async () => {
  const root = await createResourceDir("rowan-agent-skills-file-", "AGENT.md", "my-agent");
  try {
    const agentDir = join(root, "my-agent");
    await writeFile(join(agentDir, "AGENT.md"), `---
name: my-agent
description: Agent.
---
Prompt.
`);
    await writeFile(join(agentDir, "skills"), "not a directory");

    const result = await loadAgent(agentDir);
    const agent = requireSingleResource(result);
    expect(agent.bundledSkills).toBeUndefined();
    expect(result.skipped).toContainEqual(expect.objectContaining({
      kind: "invalid",
      code: "expected_directory",
      path: "skills",
    }));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Agent and Phase use the same skills/<id>/SKILL.md container layout", async () => {
  const root = await mkdtemp(join(tmpdir(), "rowan-agent-skills-"));
  try {
    const agentDir = join(root, "writer");
    await mkdir(join(agentDir, "skills", "tone"), { recursive: true });
    await writeFile(join(agentDir, "AGENT.md"), `---
name: writer
description: Writer agent.
---
Write.
`);
    await writeFile(join(agentDir, "skills", "tone", "SKILL.md"), `---
name: tone
description: Tone guidance.
---
Be clear.
`);

    const single = await loadAgent(agentDir);
    const agent = requireSingleResource(single);
    expect((agent.bundledSkills ?? []).map((skill) => skill.name)).toEqual(["tone"]);
    expect(single.skipped).toEqual([]);

    const plural = await loadAgents(root);
    expect(plural.values.map((loaded) => loaded.name)).toEqual(["writer"]);
    expect((plural.values[0]?.bundledSkills ?? []).map((skill) => skill.name)).toEqual(["tone"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("loaders never write to console", async () => {
  const root = await createResourceDir("rowan-console-silence-", "PHASE.md", "quiet-phase");
  const warnings: unknown[] = [];
  const errors: unknown[] = [];
  const originalWarn = console.warn;
  const originalError = console.error;
  console.warn = (...args: unknown[]) => { warnings.push(args); };
  console.error = (...args: unknown[]) => { errors.push(args); };
  try {
    const phaseDir = join(root, "quiet-phase");
    await writeFile(join(phaseDir, "PHASE.md"), `---
name: Bad Name
description: ${"x".repeat(1025)}
---
Body.
`);
    await mkdir(join(phaseDir, "skills", "broken"), { recursive: true });
    await writeFile(join(phaseDir, "skills", "broken", "SKILL.md"), "---\nname: broken\n---\nNo description.");
    await loadPhase(phaseDir);
    await loadPhases(root);
    expect(warnings).toEqual([]);
    expect(errors).toEqual([]);
  } finally {
    console.warn = originalWarn;
    console.error = originalError;
    await rm(root, { recursive: true, force: true });
  }
});
