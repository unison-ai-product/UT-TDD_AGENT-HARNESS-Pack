import { describe, expect, it } from "vitest";
import { importRepoModule } from "./support/repo-layout.ts";

type TrackedFile = { path: string; content: string };
type Ac082Scan = {
  vmodelTemplatePaths: string[];
  l6TemplatePaths: string[];
  findings: { code: string; actual?: number }[];
};

async function analyze(files: TrackedFile[]): Promise<Ac082Scan> {
  const module = (await importRepoModule("src/lint/ac082-transition.ts")) as {
    analyzeAc082: (input: { trackedFiles: readonly TrackedFile[] }) => Ac082Scan;
  };
  expect(typeof module.analyzeAc082).toBe("function");
  return module.analyzeAc082({ trackedFiles: files });
}

describe("AC-082 committed-tree template inventory", () => {
  it("U-A082-001: reports every tracked file still under docs/templates/vmodel", async () => {
    const result = await analyze([
      { path: "docs/templates/vmodel/L6-function-spec.md", content: "template" },
      { path: "docs/templates/vmodel/optional/guide.md", content: "guide" },
      { path: "docs/templates/design/L6-function-spec-template.md", content: "template" },
      { path: "docs/templates/vmodel-unrelated/keep.md", content: "keep" },
    ]);

    expect(result.vmodelTemplatePaths).toEqual([
      "docs/templates/vmodel/L6-function-spec.md",
      "docs/templates/vmodel/optional/guide.md",
    ]);
    expect(
      result.findings.some((finding) => finding.code === "ac082.vmodel_templates_remaining"),
    ).toBe(true);
  });

  it("U-A082-002: has no vmodel paths when the tracked tree has none", async () => {
    const result = await analyze([
      { path: "product/parts/templates/design/L6-function-spec.md", content: "template" },
      { path: "dev/docs/governance/README.md", content: "docs" },
    ]);

    expect(result.vmodelTemplatePaths).toEqual([]);
    expect(
      result.findings.some((finding) => finding.code === "ac082.vmodel_templates_remaining"),
    ).toBe(false);
  });

  it("U-A082-003: counts both known L6 source candidates before preprocessing", async () => {
    const result = await analyze([
      { path: "docs/templates/design/L6-function-spec-template.md", content: "design" },
      { path: "product/parts/templates/design/L6-function-spec.md", content: "vmodel" },
    ]);

    expect(result.l6TemplatePaths).toEqual([
      "docs/templates/design/L6-function-spec-template.md",
      "product/parts/templates/design/L6-function-spec.md",
    ]);
    expect(result.l6TemplatePaths).toHaveLength(2);
    expect(result.findings).toContainEqual({ code: "ac082.l6_template_count", actual: 2 });
  });

  it("U-A082-004: accepts either known L6 candidate as the single retained target and reports zero candidates", async () => {
    for (const name of ["L6-function-spec-template.md", "L6-function-spec.md"]) {
      const path = `product/parts/templates/design/${name}`;
      const result = await analyze([{ path, content: "retained template" }]);
      expect(result.l6TemplatePaths).toEqual([path]);
      expect(result.l6TemplatePaths).toHaveLength(1);
      expect(result.findings.some((finding) => finding.code === "ac082.l6_template_count")).toBe(
        false,
      );
    }
    const result = await analyze([
      { path: "product/parts/templates/design/L5-example.md", content: "" },
    ]);

    expect(result.l6TemplatePaths).toEqual([]);
    expect(result.l6TemplatePaths).toHaveLength(0);
    expect(result.findings).toContainEqual({ code: "ac082.l6_template_count", actual: 0 });
  });
});
