import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadSkill, loadSkills } from "../../src/harness/skills";
import { loadPhase, loadPhases } from "../../src/harness/phases";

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
name: Legacy Skill Name
description: A valid description.
disable-model-invocation: true
---

Skill body.
`);

    const skill = await loadSkill(skillPath);
    expect(skill.name).toBe("Legacy Skill Name");
    expect("id" in skill).toBe(false);
    expect(skill.description).toBe("A valid description.");
    expect(skill.disableModelInvocation).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Skills with missing descriptions are skipped by batch loading", async () => {
  const root = await createResourceDir("rowan-skill-description-", "SKILL.md", "missing-description");
  try {
    const skillPath = join(root, "missing-description", "SKILL.md");
    await writeFile(skillPath, "---\nname: missing-description\n---\nSkill body.");

    await expect(loadSkill(skillPath)).rejects.toThrow("description is required");
    expect(await loadSkills(root)).toEqual([]);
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

    const skill = await loadSkill(skillPath);
    expect(skill.name).toBe("Bad_ID");
    expect(skill.description.length).toBe(1025);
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

    const phase = await loadPhase(phasePath);
    expect(phase.name).toBe("review-phase");
    expect("id" in phase).toBe(false);

    await writeFile(phasePath, `---
name: Legacy Phase Name
description: A valid phase description.
---

Phase body.
`);
    const namedPhase = await loadPhase(phasePath);
    expect(namedPhase.name).toBe("Legacy Phase Name");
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

    expect((await loadPhase(phasePath)).description).toBe("missing-description");
    expect((await loadPhases(root)).phases.get("missing-description")?.description).toBe("missing-description");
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

    const phase = await loadPhase(phasePath);
    expect(phase.tools).toEqual(["read", "bash"]);
    expect(phase.skills).toEqual([]);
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

    const phase = await loadPhase(phasePath);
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

    await expect(loadPhase(phasePath)).rejects.toThrow("prompt-guidelines[1] must be a non-empty string");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Phase loading bundles direct child Skills", async () => {
  const root = await createResourceDir("rowan-phase-skills-", "PHASE.md", "review-phase");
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
description: Review code for correctness.
---
Review code.
`);

    const phase = await loadPhase(phaseDir);
    expect((phase.skills ?? []).map((skill) => skill.name)).toEqual(["code-review"]);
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

    await expect(loadPhase(phaseDir)).rejects.toThrow("must export a default function or a run() function");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Malformed or wrongly nested child resources invalidate the Phase bundle", async () => {
  const root = await createResourceDir("rowan-phase-invalid-bundle-", "PHASE.md", "review-phase");
  try {
    const phaseDir = join(root, "review-phase");
    await writeFile(join(phaseDir, "PHASE.md"), `---
name: review-phase
description: Review the current change.
---
Review the change.
`);
    await mkdir(join(phaseDir, "broken"), { recursive: true });
    await writeFile(join(phaseDir, "broken", "SKILL.md"), "---\nname: broken\n---\nNo description.\n");
    await expect(loadPhase(phaseDir)).rejects.toThrow("description is required");

    await rm(join(phaseDir, "broken"), { recursive: true, force: true });
    await mkdir(join(phaseDir, "attachment", "nested"), { recursive: true });
    await writeFile(join(phaseDir, "attachment", "nested", "SKILL.md"), `---
name: nested
description: Nested Skill.
---
Nested.
`);
    await expect(loadPhase(phaseDir)).rejects.toThrow("not a direct child Skill");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
