import { describe, expect, it } from "vitest";
import { PRODUCTION_ROW_IDS, TARGET_PLACEMENT_ROWS } from "../src/schema/file-placement.ts";
import {
  buildCleanDistributionPlan,
  cleanDistributionSourceResolver,
} from "../src/setup/distribution.ts";
import { COMMON_FILES } from "../src/setup/templates.ts";

describe("legacy Pack path preservation", () => {
  it("keeps legacy Pack artifact paths for old and target-placement source trees", () => {
    const sourcePaths = [
      "README.md",
      "LICENSE",
      "NOTICE",
      "package.json",
      ".node-version",
      "docs/governance/oracle-test-trace-baseline.json",
      "docs/governance/bun-debt-allowlist.json",
      "docs/governance/README.md",
      "docs/governance/runtime-parity-l0-l3-design-audit-2026-06-02.md",
      "src/cli.ts",
      "src/setup/index.ts",
      ...COMMON_FILES.filter((entry) => entry.template.startsWith("adapter/")).map(
        (entry) => `docs/templates/${entry.template}`,
      ),
      "docs/templates/state/vmodel.json",
      "docs/templates/prompts/effort-classify.md",
      "docs/templates/vmodel/L6-function-spec.md",
      "skills/SKILL_MAP.md",
      "scripts/run-vitest-snapshot.ts",
      "tests/setup.test.ts",
      "docs/plans/source-only.md",
    ];
    const selected = new Set(PRODUCTION_ROW_IDS);
    const targetPath = (sourcePath: string): string => {
      const matches = TARGET_PLACEMENT_ROWS.flatMap((row) => {
        if (!selected.has(row.id)) return [];
        if (row.form === "path") {
          if (row.source === null || row.source === row.target) return [];
          const sourceRoot = row.source.replace(/\/$/, "");
          if (row.source.endsWith("/")) {
            return sourcePath === sourceRoot || sourcePath.startsWith(`${row.source}`)
              ? [`${row.target}${sourcePath.slice(row.source.length)}`]
              : [];
          }
          return sourcePath === sourceRoot ? [row.target] : [];
        }
        if (!sourcePath.startsWith(row.sourceDir)) return [];
        const name = sourcePath.slice(row.sourceDir.length);
        if (name.includes("/") || !name.startsWith(`L${row.fromLayer}-`)) return [];
        return [`${row.target}L${row.toLayer}-${name.slice(`L${row.fromLayer}-`.length)}`];
      });
      expect(
        matches.length,
        `no overlapping registry placements for ${sourcePath}`,
      ).toBeLessThanOrEqual(1);
      return matches[0] ?? sourcePath;
    };
    const targetPaths = sourcePaths.map(targetPath);
    const targetPathSet = new Set(targetPaths);
    expect(targetPathSet.size).toBe(targetPaths.length);
    expect(targetPaths).toContain("dev/docs/governance/README.md");
    expect(targetPaths).toContain("product/parts/templates/state/vmodel.json");
    expect(targetPaths).toContain("product/parts/templates/prompts/effort-classify.md");
    expect(targetPaths).toContain("product/parts/templates/design/L6-function-spec.md");
    expect(targetPaths).toContain("product/parts/skills/SKILL_MAP.md");
    expect(targetPaths).toContain("dev/scripts/run-vitest-snapshot.ts");
    expect(targetPaths).toContain("dev/tests/setup.test.ts");

    const before = buildCleanDistributionPlan({ paths: sourcePaths, sourceTag: "v0.0.0-test" });
    const after = buildCleanDistributionPlan({ paths: targetPaths, sourceTag: "v0.0.0-test" });
    expect(before.ok).toBe(true);
    expect(after.ok).toBe(true);
    expect(after.missingRequired).toEqual([]);
    expect(after.denylistViolations).toEqual([]);
    expect(after.artifactPaths).toEqual(before.artifactPaths);
    expect(
      after.artifactPaths.some((path) => path.startsWith("dev/") || path.startsWith("product/")),
    ).toBe(false);

    const beforeResolver = cleanDistributionSourceResolver(sourcePaths);
    const afterResolver = cleanDistributionSourceResolver(targetPaths);
    for (const artifactPath of after.artifactPaths) {
      expect(sourcePaths, `${artifactPath} old source`).toContain(beforeResolver(artifactPath));
      const resolvedSource = afterResolver(artifactPath);
      expect(targetPathSet.has(resolvedSource), `${artifactPath} <- ${resolvedSource}`).toBe(true);
    }

    expect(afterResolver("docs/templates/design/L6-function-spec-template.md")).toBe(
      "product/parts/templates/design/L6-function-spec.md",
    );
    expect(after.artifactPaths).not.toContain(
      "docs/governance/runtime-parity-l0-l3-design-audit-2026-06-02.md",
    );
    expect(after.artifactPaths).not.toContain("docs/plans/source-only.md");
  });
});
