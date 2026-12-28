import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  AUTHORING_TEMPLATE_ARTIFACT_PATHS,
  AUTHORING_TEMPLATE_INVENTORY,
  authoringArtifactPath,
  authoringSourcePath,
  buildCleanDistributionPlan,
  inspectPackAuthoringEntries,
  materializeReleaseArtifacts,
  type ReleaseSourceEntry,
  validateAuthoringArtifactSet,
  validateAuthoringTemplateInventory,
} from "../src/setup/index.ts";
import { VMODEL_TEMPLATE_C1_NAMES } from "../src/setup/vmodel-template-assets.ts";
import { placedRepoPath } from "./support/placed-repo-path.ts";

// team 定義の projection は #1119 群4 で退役した。旧 path は inventory のどの面にも現れてはならない。
const retiredTeamSource = ".ut-tdd/teams/example-review-team.yaml";
const retiredTeamArtifact = "docs/templates/team/example-review-team.yaml";

const authoringEntries = AUTHORING_TEMPLATE_ARTIFACT_PATHS.map((path) => ({
  path,
  mode: "100644" as const,
  // 配布名の path は移動の前後で変わらないので、実 file は置き場を引いて読む。
  content: readFileSync(
    join(process.cwd(), placedRepoPath(process.cwd(), authoringSourcePath(path) ?? path)),
  ),
}));

function trackedSourcePaths(): string[] {
  return execFileSync("git", ["ls-files", "-z"]).toString("utf8").split("\0").filter(Boolean);
}

const TEMPLATE_ROOTS = ["docs/templates", "product/parts/templates"] as const;

const planRetirementInputs = (() => {
  const root = process.cwd();
  const walkFiles = (directory: string): string[] =>
    readdirSync(join(root, directory), { withFileTypes: true }).flatMap((entry) => {
      const path = `${directory}/${entry.name}`;
      return entry.isDirectory() ? walkFiles(path) : entry.isFile() ? [path] : [];
    });
  // 旧配置 (`docs/templates`) と移動先 (`product/parts/templates`) の両方を読む。§6 の slot は旧配置の名前から
  // 既存の目標構造の写しで実在する方を引く (#2876)。
  const templatePaths = TEMPLATE_ROOTS.filter((dir) => existsSync(join(root, dir))).flatMap(
    walkFiles,
  );
  const placed = (legacyPath: string) => placedRepoPath(root, legacyPath);
  const vmodelReadme = placed("docs/templates/vmodel/README.md");
  const templateBytes = templatePaths.map((path) => ({
    path,
    bytes: readFileSync(join(root, path), "utf8"),
  }));
  const vmodelIndex = templateBytes.find(({ path }) => path === vmodelReadme)?.bytes ?? "";
  // slot の表の file 名は本 repo の実 file 名 (README §1)。配置の行の入力は配布名 (C1 名) なので、
  // 実 file 名は渡さず、配布名を写した先のうち file 名が一致する 1 件を引く (vmodel-template-writer.ts と同じ対応)。
  const distributed = VMODEL_TEMPLATE_C1_NAMES.map(placed);
  const slotPaths = [...vmodelIndex.matchAll(/^\|\s*`DOC-[^`]+`\s*\|\s*`([^`]+\.md)`/gm)].map(
    ([, file]) => {
      const found = distributed.filter((path) => path.endsWith(`/${file}`));
      return found.length === 1 ? (found[0] as string) : `unresolved:${file}`;
    },
  );
  const optionalPaths = [
    ...vmodelIndex.matchAll(/^\|\s*\d{3}\s*\|.*`optional\/([^`]+\.md)`\s*\|/gm),
  ].map(([, path]) => placed(`docs/templates/vmodel/optional/${path}`));
  const section6Paths = [vmodelReadme, ...slotPaths, ...optionalPaths];
  const frontmatter = new Map<string, string | null>(
    templateBytes
      .filter(({ path }) => path.endsWith(".md"))
      .map(({ path, bytes }): [string, string | null] => [
        path,
        /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(bytes)?.[1] ?? null,
      ]),
  );
  const mirror = readFileSync(join(root, "src", "setup", "templates.ts"), "utf8");
  return {
    frontmatter,
    section6Paths,
    slotPaths,
    optionalPaths,
    templateBytes,
    trackedPaths: trackedSourcePaths(),
    templateAndMirrorBytes: [...templateBytes, { path: "src/setup/templates.ts", bytes: mirror }],
    mirror,
    inventory: readFileSync(join(root, "src", "setup", "authoring-template-inventory.ts"), "utf8"),
    canary: readFileSync(join(root, "dev/scripts/pack-canary-acceptance.mjs"), "utf8"),
    vmodelReadme,
    vmodelState: readFileSync(join(root, placed("docs/templates/state/vmodel.json")), "utf8"),
  };
})();

const retiredPlanTemplatePaths = [
  "docs/templates/plan/design/template.md",
  "docs/templates/plan/impl/template.md",
];

describe("Issue #482 canonical Pack authoring inventory", () => {
  it("U-PACKTPL-001: has three required artifacts and one canonical family inventory", () => {
    expect([...AUTHORING_TEMPLATE_ARTIFACT_PATHS].sort()).toEqual(
      [
        "docs/templates/design/L6-function-spec-template.md",
        "docs/templates/state/vmodel.json",
        "docs/templates/prompts/effort-classify.md",
      ].sort(),
    );
    expect(validateAuthoringTemplateInventory()).toMatchObject({
      ok: true,
      missingFamilies: [],
      duplicateFamilies: [],
      unknownFamilies: [],
    });
    expect(authoringArtifactPath(retiredTeamSource)).toBeNull();
    expect(authoringSourcePath(retiredTeamArtifact)).toBeNull();
  });

  it.each([
    ["missing family", AUTHORING_TEMPLATE_INVENTORY.slice(0, -1), "missingFamilies"],
    [
      "duplicate family",
      [...AUTHORING_TEMPLATE_INVENTORY, AUTHORING_TEMPLATE_INVENTORY[0]],
      "duplicateFamilies",
    ],
    [
      "unknown family",
      [...AUTHORING_TEMPLATE_INVENTORY, { ...AUTHORING_TEMPLATE_INVENTORY[0], family: "unknown" }],
      "unknownFamilies",
    ],
  ])("U-PACKTPL-005 %s: inventory mutation is Red", (_name, inventory, field) => {
    const result = validateAuthoringTemplateInventory(inventory as never);
    expect(result.ok).toBe(false);
    expect(result[field as keyof typeof result]).not.toEqual([]);
  });

  it("U-PACKTPL-002: resolves the explicit projection before the output deny fence", () => {
    const sourcePaths = [...trackedSourcePaths(), retiredTeamSource, ".ut-tdd/harness.db"];
    const plan = buildCleanDistributionPlan({ paths: sourcePaths });
    expect(plan.ok).toBe(true);
    expect(plan.artifactPaths).toEqual(
      expect.arrayContaining([...AUTHORING_TEMPLATE_ARTIFACT_PATHS]),
    );
    expect(plan.artifactPaths).not.toContain(retiredTeamSource);
    expect(plan.artifactPaths).not.toContain(retiredTeamArtifact);
    expect(plan.artifactPaths).not.toContain(".ut-tdd/harness.db");
    expect(plan.authoringInventory.ok).toBe(true);
    expect(plan.excludedPaths).toContain(".ut-tdd/harness.db");
  });

  it("U-PACKTPL-003: materializer preserves explicit projection bytes and rejects a retired team source", () => {
    const materializerPlan = {
      ok: true,
      channel: "clean-repo-plus-tarball" as const,
      sourceTag: "test",
      cleanRepo: "test",
      artifactPaths: [...AUTHORING_TEMPLATE_ARTIFACT_PATHS],
      excludedPaths: [],
      missingRequired: [],
      denylistViolations: [],
      authoringInventory: {
        ok: true,
        missingFamilies: [],
        duplicateFamilies: [],
        unknownFamilies: [],
        duplicateArtifactPaths: [],
        missingArtifactPaths: [],
      },
      releaseIntegrity: { required: true, artifacts: [] },
    };
    const sourceEntries: ReleaseSourceEntry[] = AUTHORING_TEMPLATE_ARTIFACT_PATHS.map((path) => ({
      path: authoringSourcePath(path) ?? path,
      mode: "100644",
      content: readFileSync(
        join(process.cwd(), placedRepoPath(process.cwd(), authoringSourcePath(path) ?? path)),
      ),
    }));
    const result = materializeReleaseArtifacts(
      { materializerVersion: "1", entries: sourceEntries },
      {
        buildPlan: () => materializerPlan,
        sourcePath: (artifactPath) => authoringSourcePath(artifactPath) ?? artifactPath,
      },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.entries.map((entry) => entry.path)).not.toContain(retiredTeamSource);
    expect(result.entries.map((entry) => entry.path)).not.toContain(retiredTeamArtifact);

    // 旧 path を 1 面 (materializer の plan) だけが要求する変異は fail-close (CANDIDATE-U-TEAMRET-005)。
    expect(
      materializeReleaseArtifacts(
        { materializerVersion: "1", entries: sourceEntries },
        {
          buildPlan: () => ({
            ...materializerPlan,
            artifactPaths: [...materializerPlan.artifactPaths, retiredTeamArtifact],
          }),
          sourcePath: (artifactPath) =>
            artifactPath === retiredTeamArtifact
              ? retiredTeamSource
              : (authoringSourcePath(artifactPath) ?? artifactPath),
        },
      ),
    ).toEqual({ ok: false, error: "invalid_distribution_plan" });
  });

  it("U-PACKTPL-004: Pack-only smoke parses all authoring files", () => {
    const entries = authoringEntries;
    expect(inspectPackAuthoringEntries(entries)).toEqual({
      ok: true,
      checked: AUTHORING_TEMPLATE_ARTIFACT_PATHS,
      errors: [],
    });
    for (const entry of entries) {
      const missing = inspectPackAuthoringEntries(
        entries.filter((candidate) => candidate.path !== entry.path),
      );
      expect(missing.ok, `missing ${entry.path}`).toBe(false);
      expect(missing.errors).toContain(`missing:${entry.path}`);

      const duplicate = inspectPackAuthoringEntries([...entries, entry]);
      expect(duplicate.ok, `duplicate ${entry.path}`).toBe(false);
      expect(duplicate.errors).toContain(`duplicate:${entry.path}`);
    }
    expect(
      inspectPackAuthoringEntries([...entries, { ...entries[0], path: retiredTeamArtifact }]).ok,
    ).toBe(false);
  });

  it.each(
    retiredPlanTemplatePaths,
  )("U-PACKTPL-004: retired PLAN template entry is fail-close (%s)", (path) => {
    expect(
      inspectPackAuthoringEntries([...authoringEntries, { ...authoringEntries[0], path }]),
    ).toMatchObject({
      ok: false,
      errors: [`unknown:${path}`],
    });
  });

  it("U-PACKTPL-004: generic artifact sets remain valid but a retired-only set is denied", () => {
    expect(validateAuthoringArtifactSet(["docs/design/consumer-note.md"])).toMatchObject({
      ok: true,
      missingArtifactPaths: [],
      unknownArtifactPaths: [],
    });

    const retiredPath = retiredPlanTemplatePaths[0];
    expect(validateAuthoringArtifactSet([retiredPath])).toMatchObject({
      ok: false,
      unknownArtifactPaths: [retiredPath],
    });
    expect(inspectPackAuthoringEntries([{ ...authoringEntries[0], path: retiredPath }]).ok).toBe(
      false,
    );
  });

  it("CANDIDATE-U-TEAMRET-005: every distribution surface passes without a team projection and denies a stale one", () => {
    // team projection の無い tree で inventory / smoke / plan は合格し、inventory 欠落は出ない。
    expect(validateAuthoringTemplateInventory()).toMatchObject({
      ok: true,
      missingFamilies: [],
      missingArtifactPaths: [],
    });
    expect(inspectPackAuthoringEntries(authoringEntries).ok).toBe(true);
    expect(validateAuthoringArtifactSet(authoringEntries.map((entry) => entry.path)).ok).toBe(true);
    // 旧 path を 1 面だけ要求・混入させる変異は、その面が失敗する。
    expect(
      inspectPackAuthoringEntries([
        ...authoringEntries,
        { ...authoringEntries[0], path: retiredTeamArtifact },
      ]).errors,
    ).toContain(`unknown:${retiredTeamArtifact}`);
    expect(validateAuthoringArtifactSet([retiredTeamSource])).toMatchObject({
      ok: true,
      unknownArtifactPaths: [],
    });
    const staleInventory = [
      ...AUTHORING_TEMPLATE_INVENTORY,
      {
        family: "team projection (explicit)",
        sourcePath: retiredTeamSource,
        artifactPath: retiredTeamArtifact,
        requiredArtifactPaths: [retiredTeamArtifact],
      },
    ];
    expect(validateAuthoringTemplateInventory(staleInventory as never).ok).toBe(false);
  });

  it("U-PACKTPL-006: broad docs/templates and .ut-tdd wildcard mutations are denied", () => {
    const broadDocs = AUTHORING_TEMPLATE_INVENTORY.map((entry, index) =>
      index === 0 && "sourcePrefix" in entry && "artifactPrefix" in entry
        ? { ...entry, sourcePrefix: "docs/templates/", artifactPrefix: "docs/templates/" }
        : entry,
    );
    const broadRuntime = AUTHORING_TEMPLATE_INVENTORY.map((entry) =>
      "sourcePath" in entry
        ? { ...entry, sourcePath: ".ut-tdd/", artifactPath: "docs/templates/" }
        : entry,
    );
    expect(validateAuthoringTemplateInventory(broadDocs as never).ok).toBe(false);
    expect(validateAuthoringTemplateInventory(broadRuntime as never).ok).toBe(false);
  });

  it("U-PACKTPL-007: personal, Bun, and legacy artifact injections are denied", () => {
    const entries = authoringEntries;
    const legacyTemplateName = "he" + "lix";
    for (const path of [
      "docs/templates/design/personal.md",
      "docs/templates/design/run-bun.md",
      `docs/templates/design/${legacyTemplateName}.md`,
    ]) {
      expect(inspectPackAuthoringEntries([...entries, { ...entries[0], path }]).ok).toBe(false);
    }
  });

  it("U-PLANRET-017 fixture: §6 template set exists after #1512", () => {
    const { section6Paths, slotPaths, optionalPaths, frontmatter, templateBytes } =
      planRetirementInputs;
    expect(slotPaths).toHaveLength(21);
    expect(optionalPaths).toHaveLength(27);
    expect(section6Paths).toHaveLength(49);
    expect(new Set(section6Paths).size).toBe(49);
    expect(section6Paths[0]).toBe(planRetirementInputs.vmodelReadme);
    const availablePaths = new Set(templateBytes.map(({ path }) => path));
    expect(section6Paths.filter((path) => !availablePaths.has(path))).toEqual([]);
    expect(section6Paths.filter((path) => !frontmatter.get(path)?.trim())).toEqual([]);
    expect(retiredPlanTemplatePaths).toHaveLength(2);
    expect(new Set(retiredPlanTemplatePaths).size).toBe(2);
    expect(planRetirementInputs.trackedPaths).toContain(
      "product/parts/templates/state/vmodel.json",
    );
    expect(planRetirementInputs.vmodelState.trim().length).toBeGreaterThan(0);
    expect(JSON.parse(planRetirementInputs.vmodelState)).toMatchObject({
      schema_version: expect.any(Number),
    });
    expect(planRetirementInputs.inventory.trim().length).toBeGreaterThan(0);
    expect(planRetirementInputs.canary.trim().length).toBeGreaterThan(0);
    expect(planRetirementInputs.mirror.trim().length).toBeGreaterThan(0);
  });

  it("U-PLANRET-017: no Pack template has plan frontmatter", () => {
    const violations = [...planRetirementInputs.frontmatter]
      .filter(([, bytes]) => bytes?.match(/^\s*plan\s*:/m))
      .map(([path]) => path);
    expect(violations).toEqual([]);
  });

  it("U-PLANRET-017: all §6 templates use issue frontmatter", () => {
    const violations = planRetirementInputs.section6Paths.filter(
      (path) => !planRetirementInputs.frontmatter.get(path)?.match(/^\s*issue\s*:\s*\S+/m),
    );
    expect(violations).toEqual([]);
  });

  it("U-PLANRET-017: authoring inventory has no PLAN template family", () => {
    const inventoryPaths = AUTHORING_TEMPLATE_INVENTORY.flatMap((entry) =>
      "sourcePath" in entry
        ? [entry.sourcePath, entry.artifactPath]
        : [entry.sourcePrefix, entry.artifactPrefix],
    );
    expect(
      inventoryPaths.some((path) => path.toLowerCase().startsWith("docs/templates/plan/")),
    ).toBe(false);
  });

  it("U-PLANRET-017: retired PLAN templates are not tracked", () => {
    const stillTracked = retiredPlanTemplatePaths.filter((path) =>
      planRetirementInputs.trackedPaths.includes(path),
    );
    expect(stillTracked).toEqual([]);
  });

  it("U-PLANRET-017: state vmodel template has no plan_id field", () => {
    const state = JSON.parse(planRetirementInputs.vmodelState) as Record<string, unknown>;
    expect(Object.hasOwn(state, "plan_id")).toBe(false);
  });

  it("U-PLANRET-017: canary does not invoke plan draft or plan lint", () => {
    expect(planRetirementInputs.canary).not.toMatch(
      /\[\s*["']plan["']\s*,\s*["'](?:draft|lint)["']/i,
    );
  });

  it("U-PLANRET-017: templates and mirror do not point to docs/plans", () => {
    const violations = planRetirementInputs.templateAndMirrorBytes
      .filter(({ bytes }) => /docs[\\/]plans/i.test(bytes))
      .map(({ path }) => path);
    expect(violations).toEqual([]);
  });

  it("U-PLANRET-017: templates and mirror have no ut-tdd plan command", () => {
    const planCommand =
      /(?:[`"'|]|(?:^|\r?\n)\s*(?:[$>]\s*)?|\b(?:run|use|invoke|execute)\s+)(?:\.\/)?ut-tdd(?:\.cmd)?\s+plan\b/i;
    const violations = planRetirementInputs.templateAndMirrorBytes
      .filter(({ bytes }) => planCommand.test(bytes))
      .map(({ path }) => path);
    expect(violations).toEqual([]);
  });

  it("U-PLANRET-017: templates and mirror have no PLAN-prefixed required values", () => {
    const violations = planRetirementInputs.templateAndMirrorBytes.flatMap(({ path, bytes }) =>
      bytes
        .split(/\r?\n/)
        .flatMap((line, index) =>
          /["'`]?[\w-]+["'`]?:\s*["'`]?\s*PLAN-/i.test(line) ? [`${path}:${index + 1}`] : [],
        ),
    );
    expect(violations).toEqual([]);
  });
});
