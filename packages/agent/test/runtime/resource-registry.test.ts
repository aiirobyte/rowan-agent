import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  ResourceRegistry,
  type ResourceView,
} from "../../src/runtime/resource-registry";
import type { TestPhase as Phase } from "../fixtures/configuration";
import { assertAgentDefinition } from "../../src/harness/definitions";

const emptyView = (tools: readonly string[] = []): ResourceView => ({
  agents: [],
  tools,
  skills: [],
  phases: [],
});

const tool = (name: string) => ({
  name,
  description: `${name} tool`,
  version: "1",
  parameters: { type: "object", properties: {} },
  execute: async () => ({ ok: true as const, content: null }),
});

test("source transaction rejects duplicates without changing the previous revision", async () => {
  const registry = new ResourceRegistry();
  await registry.load({ kind: "tool", sourceId: "project-a", values: [tool("keep")] });

  await expect(registry.load({
    kind: "tool",
    sourceId: "project-a",
    values: [tool("keep"), tool("keep")],
  })).rejects.toMatchObject({ code: "resource_collision" });

  const resolved = registry.resolveView(emptyView(["project-a"]));
  expect(resolved.tools.map(({ definition }) => definition.name)).toEqual(["keep"]);
});

test("Phase resource name previous is reserved for routing", async () => {
  const registry = new ResourceRegistry();
  const phase: Phase = {
    name: "previous",
    description: "Reserved",
    filePath: "<inline>",
    baseDir: "<inline>",
    content: "Reserved",
  };

  await expect(registry.load({
    kind: "phase",
    sourceId: "project-a",
    values: [phase],
  })).rejects.toMatchObject({ code: "resource_collision" });
});

test("Agent source transactions treat old key names as ordinary data", async () => {
  const registry = new ResourceRegistry();
  await registry.load({
    kind: "agent",
    sourceId: "project-a",
    values: [{ name: "keep", description: "Keep", prompt: "Keep" }],
  });

  const definition: unknown = {
    name: "ordinary",
    description: "Ordinary",
    prompt: "Current",
    content: "Old",
    context: [],
    extensions: ["quality"],
    entryPhase: "verify",
  };
  assertAgentDefinition(definition);
  await registry.load({
    kind: "agent",
    sourceId: "project-a",
    values: [definition],
  });

  expect(
    registry.resolveView({ agents: ["project-a"], tools: [], skills: [], phases: [] })
      .agents.map(({ name }) => name),
  ).toEqual(["ordinary"]);
});

test("replacing one source atomically removes stale resources", async () => {
  const registry = new ResourceRegistry();
  await registry.load({ kind: "tool", sourceId: "project-a", values: [tool("old"), tool("keep")] });
  const result = await registry.load({ kind: "tool", sourceId: "project-a", values: [tool("new")] });

  expect(result.registered.map(({ name }) => name)).toEqual(["new"]);
  expect(registry.resolveView(emptyView(["project-a"])).tools.map(({ definition }) => definition.name)).toEqual(["new"]);
});

test("same-kind names may coexist in separate sources and resolve first-source-wins", async () => {
  const registry = new ResourceRegistry();
  await registry.load({ kind: "tool", sourceId: "project-a", values: [tool("review")] });
  await registry.load({ kind: "tool", sourceId: "project-b", values: [tool("review")] });

  expect(registry.resolveView(emptyView(["project-a"])).tools.map(({ definition }) => definition.name)).toEqual(["review"]);
  expect(registry.resolveView(emptyView(["project-b"])).tools.map(({ definition }) => definition.name)).toEqual(["review"]);
  const resolved = registry.resolveView(emptyView(["project-a", "project-b"]));
  expect(resolved.tools.map(({ definition }) => definition.name)).toEqual(["review"]);
  expect(resolved.refs.tool).toEqual([{ kind: "tool", sourceId: "project-a", name: "review" }]);
});

test("unload removes one complete source and leaves unrelated sources intact", async () => {
  const registry = new ResourceRegistry();
  await registry.load({ kind: "tool", sourceId: "project-a", values: [tool("a")] });
  await registry.load({ kind: "tool", sourceId: "project-b", values: [tool("b")] });

  await registry.unload({ kind: "tool", sourceId: "project-a" });

  expect(registry.resolveView(emptyView(["project-a"])).tools.map(({ definition }) => definition.name)).toEqual([]);
  expect(registry.resolveView(emptyView(["project-b"])).tools.map(({ definition }) => definition.name)).toEqual(["b"]);
});

test("directory and inline values commit as one source and skip only invalid siblings", async () => {
  const root = await mkdtemp(join(tmpdir(), "rowan-registry-"));
  try {
    await mkdir(join(root, "good"));
    await mkdir(join(root, "bad"));
    await writeFile(join(root, "good", "SKILL.md"), "---\nname: good\ndescription: Good\n---\nGood body.\n");
    await writeFile(join(root, "bad", "SKILL.md"), "---\nname: bad\n---\nMissing description.\n");

    const registry = new ResourceRegistry();
    const result = await registry.load({
      kind: "skill",
      sourceId: "project-a",
      directory: root,
      values: [{
        name: "inline",
        description: "Inline",
        filePath: "<inline>",
        baseDir: "<inline>",
        content: "Inline body.",
        disableModelInvocation: false,
      }],
    });

    expect(result.registered.map(({ name }) => name)).toEqual(["good", "inline"]);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]).toMatchObject({
      kind: "invalid",
      code: "invalid_metadata",
      sourceId: "project-a",
      path: "bad/SKILL.md",
    });
    expect(result.warnings).toEqual([]);
    expect(registry.resolveView(emptyView()).skills.map(({ name }) => name)).toEqual([]);
    expect(registry.resolveView({ agents: [], tools: [], skills: ["project-a"], phases: [] }).skills.map(({ name }) => name))
      .toEqual(["good", "inline"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("agent source directory auto-loads sibling skills sorted into bundledSkills and ignores other siblings", async () => {
  const root = await mkdtemp(join(tmpdir(), "rowan-agent-bundle-"));
  try {
    await writeFile(join(root, "AGENT.md"), "---\nname: bundle\ndescription: Bundle agent.\n---\nBundle prompt.\n");
    await mkdir(join(root, "skills", "zeta"), { recursive: true });
    await writeFile(
      join(root, "skills", "zeta", "SKILL.md"),
      "---\nname: zeta\ndescription: Zeta skill.\n---\nZeta body.\n",
    );
    await mkdir(join(root, "skills", "alpha"), { recursive: true });
    await writeFile(
      join(root, "skills", "alpha", "SKILL.md"),
      "---\nname: alpha\ndescription: Alpha skill.\n---\nAlpha body.\n",
    );
    for (const sibling of ["page", "phases", "assets"]) {
      await mkdir(join(root, sibling));
      await writeFile(join(root, sibling, "notes.txt"), "opaque host file\n");
    }
    await mkdir(join(root, "phases", "hidden"), { recursive: true });
    await writeFile(
      join(root, "phases", "hidden", "PHASE.md"),
      "---\nname: hidden\ndescription: Reserved for S2.\n---\nHidden.\n",
    );

    const registry = new ResourceRegistry();
    const result = await registry.load({ kind: "agent", sourceId: "bundle-source", directory: root });
    expect(result.skipped).toEqual([]);
    const agent = result.registered.length === 1
      ? registry.resolveView({ agents: ["bundle-source"], tools: [], skills: [], phases: [] }).agents[0]!
      : undefined;
    expect(agent?.bundledSkills?.map(({ name }) => name)).toEqual(["alpha", "zeta"]);
    expect(agent?.bundledSkills?.map(({ content }) => content.trim())).toEqual(["Alpha body.", "Zeta body."]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("agent source directory leaves bundledSkills unset when skills/ is missing or empty", async () => {
  const root = await mkdtemp(join(tmpdir(), "rowan-agent-no-skills-"));
  try {
    const missingDir = join(root, "missing-skills");
    const emptyDir = join(root, "empty-skills");
    await mkdir(missingDir);
    await writeFile(join(missingDir, "AGENT.md"), "---\nname: missing\n---\nPrompt without skills.\n");
    await mkdir(join(emptyDir, "skills"), { recursive: true });
    await writeFile(join(emptyDir, "AGENT.md"), "---\nname: empty\n---\nPrompt with empty skills.\n");

    const registry = new ResourceRegistry();
    const missingResult = await registry.load({ kind: "agent", sourceId: "missing", directory: missingDir });
    const emptyResult = await registry.load({ kind: "agent", sourceId: "empty", directory: emptyDir });
    expect(missingResult.skipped).toEqual([]);
    expect(emptyResult.skipped).toEqual([]);
    const view = registry.resolveView({ agents: ["missing", "empty"], tools: [], skills: [], phases: [] });
    expect(view.agents.map(({ name, description, bundledSkills }) => ({ name, description, bundledSkills }))).toEqual([
      { name: "missing", description: "missing", bundledSkills: undefined },
      { name: "empty", description: "empty", bundledSkills: undefined },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("agent source directory keeps the Agent when skills/ is a file or a bundled Skill is malformed or duplicate", async () => {
  const root = await mkdtemp(join(tmpdir(), "rowan-agent-skill-diag-"));
  try {
    const fileSkills = join(root, "file-skills");
    await mkdir(fileSkills);
    await writeFile(join(fileSkills, "AGENT.md"), "---\nname: file-skills\ndescription: File skills.\n---\nPrompt.\n");
    await writeFile(join(fileSkills, "skills"), "not a directory");

    const dupSkills = join(root, "dup-skills");
    await mkdir(join(dupSkills, "skills", "a-dir"), { recursive: true });
    await mkdir(join(dupSkills, "skills", "b-dir"), { recursive: true });
    await writeFile(
      join(dupSkills, "AGENT.md"),
      "---\nname: dup-skills\ndescription: Duplicate skills.\n---\nPrompt.\n",
    );
    await writeFile(
      join(dupSkills, "skills", "a-dir", "SKILL.md"),
      "---\nname: dup\ndescription: First dup.\n---\nDup body.\n",
    );
    await writeFile(
      join(dupSkills, "skills", "b-dir", "SKILL.md"),
      "---\nname: dup\ndescription: Second dup.\n---\nSecond dup body.\n",
    );

    const registry = new ResourceRegistry();
    const fileResult = await registry.load({ kind: "agent", sourceId: "file-skills", directory: fileSkills });
    expect(fileResult.skipped).toHaveLength(1);
    expect(fileResult.skipped[0]).toMatchObject({
      kind: "invalid",
      code: "expected_directory",
      sourceId: "file-skills",
      path: "skills",
    });
    expect(fileResult.skipped[0]!.message).toContain("must be a directory");
    const fileAgent = registry.resolveView({ agents: ["file-skills"], tools: [], skills: [], phases: [] }).agents[0];
    expect(fileAgent?.name).toBe("file-skills");
    expect(fileAgent?.bundledSkills).toBeUndefined();

    const dupResult = await registry.load({ kind: "agent", sourceId: "dup-skills", directory: dupSkills });
    expect(dupResult.skipped).toHaveLength(1);
    expect(dupResult.skipped[0]).toMatchObject({
      kind: "collision",
      code: "duplicate_name",
      sourceId: "dup-skills",
      path: "skills/b-dir/SKILL.md",
      relatedPath: "skills/a-dir/SKILL.md",
    });
    const dupAgent = registry.resolveView({ agents: ["dup-skills"], tools: [], skills: [], phases: [] }).agents[0];
    expect(dupAgent?.bundledSkills?.map(({ name, description }) => [name, description]))
      .toEqual([["dup", "First dup."]]);

    // A malformed child SKILL.md fails bundled loading for the Agent with an invalid diagnostic.
    const malformedSkills = join(root, "malformed-skills");
    await mkdir(join(malformedSkills, "skills", "no-desc"), { recursive: true });
    await writeFile(
      join(malformedSkills, "AGENT.md"),
      "---\nname: malformed-skills\ndescription: Malformed.\n---\nPrompt.\n",
    );
    await writeFile(
      join(malformedSkills, "skills", "no-desc", "SKILL.md"),
      "---\nname: no-desc\n---\nNo description.\n",
    );
    const malformedResult = await registry.load({
      kind: "agent",
      sourceId: "malformed-skills",
      directory: malformedSkills,
    });
    expect(malformedResult.skipped).toHaveLength(1);
    expect(malformedResult.skipped[0]).toMatchObject({
      kind: "invalid",
      code: "invalid_metadata",
      sourceId: "malformed-skills",
      path: "skills/no-desc/SKILL.md",
    });
    expect(malformedResult.skipped[0]!.message).toContain("description is required");
    const malformedAgent = registry.resolveView({ agents: ["malformed-skills"], tools: [], skills: [], phases: [] }).agents[0];
    expect(malformedAgent?.name).toBe("malformed-skills");
    expect(malformedAgent?.bundledSkills).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("AGENT.md without description defaults to name while an explicit empty description fails directory loading", async () => {
  const root = await mkdtemp(join(tmpdir(), "rowan-agent-description-"));
  try {
    const okDir = join(root, "ok");
    const badDir = join(root, "bad");
    await mkdir(okDir);
    await mkdir(badDir);
    await writeFile(join(okDir, "AGENT.md"), "---\nname: reviewer\n---\nReview body.\n");
    await writeFile(join(badDir, "AGENT.md"), "---\nname: broken\ndescription: ''\n---\nBroken body.\n");

    const registry = new ResourceRegistry();
    const ok = await registry.load({ kind: "agent", sourceId: "ok", directory: okDir });
    expect(ok.skipped).toEqual([]);
    expect(registry.resolveView({ agents: ["ok"], tools: [], skills: [], phases: [] }).agents[0])
      .toMatchObject({ name: "reviewer", description: "reviewer" });

    const bad = await registry.load({ kind: "agent", sourceId: "bad", directory: badDir });
    expect(bad.skipped).toHaveLength(1);
    expect(bad.skipped[0]).toMatchObject({ kind: "invalid", sourceId: "bad" });
    expect(bad.skipped[0]!.message).toMatch(/description/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("resolveView gives first Source precedence for values and refs while rowan.core stays last", async () => {
  const registry = new ResourceRegistry();
  await registry.load({
    kind: "skill",
    sourceId: "rowan.core",
    values: [{ name: "core-skill", description: "Core", filePath: "core", baseDir: ".", content: "core body" }],
  });
  await registry.load({
    kind: "skill",
    sourceId: "first-source",
    values: [
      { name: "shared", description: "First", filePath: "first", baseDir: ".", content: "first" },
      { name: "first-only", description: "FirstOnly", filePath: "first-only", baseDir: ".", content: "first-only" },
    ],
  });
  await registry.load({
    kind: "skill",
    sourceId: "second-source",
    values: [
      { name: "shared", description: "Second", filePath: "second", baseDir: ".", content: "second" },
      { name: "second-only", description: "SecondOnly", filePath: "second-only", baseDir: ".", content: "second-only" },
    ],
  });

  const view = (skills: string[]): ResourceView => ({ agents: [], tools: [], skills, phases: [] });
  const forward = registry.resolveView(view(["first-source", "second-source", "rowan.core"]));
  expect(forward.skills.map(({ name, description }) => [name, description])).toEqual([
    ["shared", "First"],
    ["first-only", "FirstOnly"],
    ["second-only", "SecondOnly"],
    ["core-skill", "Core"],
  ]);
  expect(forward.refs.skill.map(({ sourceId, name }) => [sourceId, name])).toEqual([
    ["first-source", "shared"],
    ["first-source", "first-only"],
    ["second-source", "second-only"],
    ["rowan.core", "core-skill"],
  ]);

  const reverse = registry.resolveView(view(["second-source", "first-source", "rowan.core"]));
  expect(reverse.skills.find(({ name }) => name === "shared")?.description).toBe("Second");
  expect(reverse.refs.skill.find(({ name }) => name === "shared")?.sourceId).toBe("second-source");

  // Same-source duplicate names are still rejected with resource_collision on load.
  await expect(registry.load({
    kind: "skill",
    sourceId: "first-source",
    values: [
      { name: "same", description: "A", filePath: "a", baseDir: ".", content: "a" },
      { name: "same", description: "B", filePath: "b", baseDir: ".", content: "b" },
    ],
  })).rejects.toMatchObject({ code: "resource_collision" });
});
test("phase directory loads through the discriminated ResourceRegistry API", async () => {
  const root = await mkdtemp(join(tmpdir(), "rowan-phase-registry-"));
  try {
    await mkdir(join(root, "review"));
    await writeFile(
      join(root, "review", "PHASE.md"),
      "---\nname: review\ndescription: Review phase\n---\nReview instructions.\n",
    );
    const registry = new ResourceRegistry();
    const result = await registry.load({
      kind: "phase",
      sourceId: "project-phases",
      directory: root,
    });

    expect(result.registered.map(({ name }) => name)).toEqual(["review"]);
    expect(registry.resolveView({
      agents: [],
      tools: [],
      skills: [],
      phases: ["project-phases"],
    }).phases.map(({ definition }) => definition.name)).toEqual(["review"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a missing directory commits an empty source with a diagnostic", async () => {
  const registry = new ResourceRegistry();
  const result = await registry.load({
    kind: "skill",
    sourceId: "missing",
    directory: join(tmpdir(), "rowan-registry-does-not-exist"),
  });

  expect(result.registered).toEqual([]);
  expect(result.skipped).toMatchObject([{ kind: "missing", sourceId: "missing" }]);
  expect(registry.resolveView({ agents: [], tools: [], skills: ["missing"], phases: [] }).skills).toEqual([]);
});

test("a duplicate between directory and inline values rejects the entire replacement", async () => {
  const root = await mkdtemp(join(tmpdir(), "rowan-registry-"));
  try {
    await mkdir(join(root, "review"));
    await writeFile(join(root, "review", "SKILL.md"), "---\nname: review\ndescription: Review\n---\nReview body.\n");
    const registry = new ResourceRegistry();
    await registry.load({
      kind: "skill",
      sourceId: "project-a",
      values: [{
        name: "keep",
        description: "Keep",
        filePath: "<inline>",
        baseDir: "<inline>",
        content: "Keep body.",
        disableModelInvocation: false,
      }],
    });

    await expect(registry.load({
      kind: "skill",
      sourceId: "project-a",
      directory: root,
      values: [{
        name: "review",
        description: "Duplicate",
        filePath: "<inline>",
        baseDir: "<inline>",
        content: "Duplicate body.",
        disableModelInvocation: false,
      }],
    })).rejects.toMatchObject({ code: "resource_collision" });

    expect(registry.resolveView({ agents: [], tools: [], skills: ["project-a"], phases: [] }).skills.map(({ name }) => name))
      .toEqual(["keep"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("phase names map without a directory is rejected", async () => {
  const registry = new ResourceRegistry();
  const phase: Phase = {
    name: "default",
    description: "Default phase",
    filePath: "<inline>",
    baseDir: "<inline>",
    content: "Default body",
  };
  await expect(registry.load({
    kind: "phase",
    sourceId: "cli-phases",
    values: [phase],
    names: { default: "workspace-default" },
  })).rejects.toMatchObject({ code: "resource_input_missing" });
});

test("renamed default phase keeps its executable handler and rejects conflicting workspace-default", async () => {
  const root = await mkdtemp(join(tmpdir(), "rowan-registry-rename-"));
  try {
    await mkdir(join(root, "default"));
    await writeFile(
      join(root, "default", "PHASE.md"),
      "---\nname: default\ndescription: Custom default\n---\nDefault instructions.\n",
    );
    await writeFile(
      join(root, "default", "index.ts"),
      "export async function run() { return { outcome: { kind: \"completed\" } }; }\n",
    );
    const registry = new ResourceRegistry();
    const renamed = await registry.load({
      kind: "phase",
      sourceId: "workspace",
      directory: root,
      names: { default: "workspace-default" },
      allowExecutablePhases: true,
    });
    expect(renamed.registered.map(({ name }) => name)).toEqual(["workspace-default"]);
    const [phase] = registry.phaseSnapshotsInSource("workspace");
    expect(phase?.definition.name).toBe("workspace-default");
    expect(phase?.binding?.kind).toBe("module");

    // Add a conflicting workspace-default sibling; the failed reload must not publish a partial source.
    await mkdir(join(root, "workspace-default"));
    await writeFile(
      join(root, "workspace-default", "PHASE.md"),
      "---\nname: workspace-default\ndescription: Conflicting\n---\nConflict.\n",
    );
    await expect(registry.load({
      kind: "phase",
      sourceId: "workspace",
      directory: root,
      names: { default: "workspace-default" },
      allowExecutablePhases: true,
    })).rejects.toMatchObject({ code: "resource_collision" });
    expect(registry.phaseSnapshotsInSource("workspace").map(({ definition }) => definition.name)).toEqual(["workspace-default"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("phase directory load skips malformed siblings and records missing directory once", async () => {
  const registry = new ResourceRegistry();
  const missing = await registry.load({
    kind: "phase",
    sourceId: "absent-phases",
    directory: join(tmpdir(), "rowan-phases-absent"),
    names: { default: "workspace-default" },
  });
  expect(missing.registered).toEqual([]);
  expect(missing.skipped).toMatchObject([{ kind: "missing", code: "path_missing", sourceId: "absent-phases" }]);

  const root = await mkdtemp(join(tmpdir(), "rowan-registry-malformed-"));
  try {
    await mkdir(join(root, "good"));
    await writeFile(join(root, "good", "PHASE.md"), "---\nname: good\ndescription: Valid\n---\nGood body.\n");
    await mkdir(join(root, "broken"));
    await writeFile(join(root, "broken", "PHASE.md"), "---\nname: [\n---\nBroken.\n");
    const result = await registry.load({
      kind: "phase",
      sourceId: "mixed-phases",
      directory: root,
    });
    expect(result.registered.map(({ name }) => name)).toEqual(["good"]);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]).toMatchObject({ code: "invalid_frontmatter", sourceId: "mixed-phases" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
