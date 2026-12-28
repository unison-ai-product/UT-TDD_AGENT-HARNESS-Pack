import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkRoadmap } from "../src/doctor/roadmap-verification.ts";
import { matchesZone } from "../src/document-disposition/domain/repository-docs-snapshot.ts";
import { analyzeBranchKind } from "../src/lint/branch-kind.ts";
import { classifyTrackedSurface } from "../src/lint/bun-final-retirement.ts";
import { loadNodeBanDocuments } from "../src/lint/bun-permanent-ban.ts";
import { loadDesignDocOwnerBaseline } from "../src/lint/design-doc-owner-inputs.ts";
import { loadDocConsistencyDocs } from "../src/lint/doc-consistency.ts";
import { loadDriveModelPassageDocs } from "../src/lint/drive-model-passage.ts";
import { loadBusiness } from "../src/lint/entity-coverage.ts";
import { loadFrDocs } from "../src/lint/fr-registry-audit.ts";
import { loadFrontendDesignCoverageInput } from "../src/lint/frontend-design-coverage.ts";
import { loadG8IntegrationWorkflowInput } from "../src/lint/g8-integration-workflow.ts";
import { loadG9SystemWorkflowInput } from "../src/lint/g9-system-workflow.ts";
import { loadG10UxWorkflowInput } from "../src/lint/g10-ux-workflow.ts";
import { loadL6CompletionInputs } from "../src/lint/l6-completion.ts";
import { loadL6FrCoverageDocs } from "../src/lint/l6-fr-coverage.ts";
import { loadModelIdDocDriftTexts } from "../src/lint/model-id-doc-drift.ts";
import { loadModuleDocs } from "../src/lint/module-drift.ts";
import { checkRaciTableRepo } from "../src/lint/raci-table-inputs.ts";
import { loadRuleAutomationClosureDocs } from "../src/lint/rule-automation-closure.ts";
import { loadSubDocCatalogDriftInput } from "../src/lint/sub-doc-catalog-drift.ts";
import { loadSubDocSchemaIntegrityInput } from "../src/lint/sub-doc-schema-integrity.ts";
import { loadTrackedCanonicalInput } from "../src/lint/tracked-canonical.ts";
import { placedDocId } from "../src/shared/dual-root-docs.ts";
import { logicalDocFile, logicalName } from "../src/shared/logical-scan.ts";
import {
  analyzeForwardFreezeContracts,
  loadRefactorQaReleaseContractInput,
} from "../src/vmodel/lint.ts";
import { loadDiscrepancyRegister } from "../src/vmodel-contract/adapters/discrepancy-register-loader.ts";
import { loadLayerRegistryInputs } from "../src/vmodel-contract/adapters/layer-registry-loader.ts";
import { removeTestTree } from "./support/temp-tree.ts";

// Issue #2868 logical-path-roots.md §3・§4。文書を読む検査が、移動前の本体、移動後の本体、導入先の
// 3 つで同じ文書を読むことと、定数が再編の変換で書き換わっても同じ結果になることを確かめる。
// path は区切りを分けて組み立てる (変換が文字列を書き換えても、旧・新の両配置を表せるようにする)。
const at = (...segments: string[]): string => segments.join("/");
const DEV = at("dev", "");
const doc = (...segments: string[]): string => at("docs", ...segments);
const design = (...segments: string[]): string => doc("design", "harness", ...segments);
const testDesign = (name: string): string => doc("test-design", "harness", name);
const governance = (name: string): string => doc("governance", name);
const process_ = (...segments: string[]): string => doc("process", ...segments);

const P = {
  structure: governance("repository-structure.md"),
  schedule: governance("vmodel-upgrade-schedule.md"),
  architecture: design("L4-basic-design", "architecture.md"),
  map: governance("document-system-map.md"),
  requirements: governance("ut-tdd-agent-harness-requirements_v1.2.md"),
  gateDesign: governance("gate-design.md"),
  owner: governance("design-doc-owner-baseline.json"),
  raci: governance("raci.md"),
  debt: governance("bun-migration-debt.yaml"),
  refactorSource: governance("vmodel-refactor-qa-release-gates.md"),
  refactorProcess: process_("modes", "refactor.md"),
  gates: process_("gates.md"),
  discrepancy: process_("l8-discrepancy-register.yaml"),
  registry: process_("vmodel-layer-registry.yaml"),
  contract: process_("vmodel-contract.yaml"),
  l8: testDesign("L8-integration-test-design.md"), // v3.1 の配置の path
  l9: testDesign("L9-system-test-design.md"), // v3.1 の配置の path
  l10: testDesign("L10-ux-validation-test-design.md"), // v3.1 の配置の path
  business: design("L1-requirements", "business-requirements.md"),
  l1Functional: design("L1-requirements", "functional-requirements.md"),
  screen: design("L1-requirements", "screen-requirements.md"),
  nfr: design("L1-requirements", "nfr.md"),
  l3Functional: design("L3-functional", "functional-requirements.md"),
  upstream: design("L3-functional", "upstream-schedule-reconciliation.md"),
  functionSpec: design("L6-function-design", "function-spec.md"),
  coverage: design("L6-function-design", "fr-unit-coverage.md"),
};

type Layout = "old" | "moved" | "consumer";
const LAYOUTS: Layout[] = ["old", "moved", "consumer"];
const place = (layout: Layout, path: string): string => {
  if (layout !== "moved") return path;
  if (path.startsWith(at("tests", "")) || path.startsWith(at("scripts", "")))
    return `${DEV}${path}`;
  return placedDocId(path);
};

/** 中身に論理名を入れ、どの文書を読んだかを結果から確かめる。 */
function body(path: string): string {
  if (path === P.owner) return JSON.stringify({ grandfathered: [path] });
  if (path === P.requirements) return `##### G.1\n\n\`\`\`text\nL1: ["${path}"]\n\`\`\`\n`;
  // L6 の文書は frontmatter を要する。
  if (path.startsWith(design("L6-function-design", ""))) return `---\nlayer: L6\n---\n${path}\n`;
  if (path === P.architecture) return `## 3.1 modules\n\n| **arch-marker** | x |\n`;
  if (path.endsWith(".yaml")) return `marker: "${path}"\n`;
  return `${path}\n`;
}

function fixture(layout: Layout): Record<string, string> {
  const logical = [
    ...Object.values(P),
    at("tests", "a.test.ts"),
    at("scripts", "tool.ts"),
    at("src", "a.ts"),
  ];
  const files = Object.fromEntries(logical.map((path) => [place(layout, path), body(path)]));
  const mark = layout === "consumer" ? {} : { utTdd: { artifactProfile: "source" } };
  return { ...files, "package.json": JSON.stringify(mark) };
}

let scratch = "";
beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "logpath-docs-"));
});
// 3 配置の tree を検査ごとに作るので、後始末は hook の既定の 10 秒を超えうる。
afterAll(() => removeTestTree(scratch), 120_000);

function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(scratch, "tree-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text, "utf8");
  }
  return root;
}

const loaders: [string, (root: string) => unknown, string[]][] = [
  ["frontend-design-coverage", (root) => loadFrontendDesignCoverageInput(root).mapDocText, [P.map]],
  ["sub-doc-schema-integrity", (root) => loadSubDocSchemaIntegrityInput(root).mapDocText, [P.map]],
  [
    "sub-doc-catalog-drift",
    (root) => loadSubDocCatalogDriftInput(root).requirement,
    [P.requirements],
  ],
  ["l6-completion", (root) => loadL6CompletionInputs(root).gateText, [P.gateDesign]],
  ["g8", (root) => loadG8IntegrationWorkflowInput(root), [P.l8, P.gates]],
  ["g9", (root) => loadG9SystemWorkflowInput(root), [P.l9, P.gates]],
  ["g10", (root) => loadG10UxWorkflowInput(root), [P.l10, P.gates]],
  ["drive-model-passage", loadDriveModelPassageDocs, [P.upstream]],
  ["rule-automation-closure", loadRuleAutomationClosureDocs, [P.upstream]],
  ["design-doc-owner", loadDesignDocOwnerBaseline, [P.owner]],
  ["model-id-doc-drift", loadModelIdDocDriftTexts, [P.functionSpec]],
  ["doc-consistency", loadDocConsistencyDocs, [P.l1Functional, P.l3Functional, P.screen, P.nfr]],
  ["entity-coverage", loadBusiness, [P.business]],
  ["fr-registry-audit", loadFrDocs, [P.l1Functional, P.l3Functional, P.screen]],
  ["l6-fr-coverage", (root) => loadL6FrCoverageDocs(root).coverageText, [P.coverage]],
  ["layer-registry", loadLayerRegistryInputs, [P.registry, P.contract]],
  ["discrepancy-register", loadDiscrepancyRegister, [P.discrepancy]],
  ["refactor-qa", loadRefactorQaReleaseContractInput, [P.refactorSource, P.refactorProcess]],
  ["tracked-canonical", (root) => loadTrackedCanonicalInput(root).canonicalText, [P.structure]],
  ["module-drift", (root) => loadModuleDocs(root).listed, ["arch-marker"]],
  ["bun-debt-baseline", (root) => loadNodeBanDocuments(root).debtBaseline, [P.debt]],
];

describe("文書を読む検査", () => {
  it.each(loaders)("%s は 3 つの配置で同じ文書を読む", (_name, load, expected) => {
    for (const layout of LAYOUTS) {
      const found = JSON.stringify(load(tree(fixture(layout))));
      for (const path of expected) expect(found, layout).toContain(path);
    }
  });

  it("raci は 3 つの配置で表を読む", () => {
    for (const layout of LAYOUTS) {
      const messages = checkRaciTableRepo(tree(fixture(layout))).messages.join("\n");
      expect(messages, layout).not.toContain("could not be read");
    }
  });

  it("roadmap は 3 つの配置で upgrade schedule を読む", () => {
    for (const layout of LAYOUTS) {
      const messages = checkRoadmap(tree(fixture(layout))).messages.join("\n");
      expect(messages, layout).not.toContain("authoring source is missing");
    }
  });

  it("変換前後のどちらの定数でも、同じ文書を選ぶ", () => {
    for (const layout of LAYOUTS) {
      const root = tree(fixture(layout));
      for (const path of Object.values(P)) {
        const converted = placedDocId(path);
        expect(logicalName(converted), path).toBe(path);
        expect(logicalDocFile(root, converted), `${layout} ${path}`).toBe(place(layout, path));
        expect(logicalDocFile(root, path), `${layout} ${path}`).toBe(place(layout, path));
      }
    }
  });

  it("本体は文書の不在と重複で失敗する", () => {
    const empty = tree({ "package.json": fixture("old")["package.json"] as string });
    const duplicated = tree({
      ...fixture("old"),
      [placedDocId(P.upstream)]: "x\n",
      [placedDocId(P.business)]: "x\n",
    });
    for (const root of [empty, duplicated]) {
      expect(() => loadDriveModelPassageDocs(root)).toThrow();
      expect(() => loadRuleAutomationClosureDocs(root)).toThrow();
      expect(() => loadBusiness(root)).toThrow();
    }
  });

  it("導入先は移動後の配置の文書を読まない", () => {
    const moved = tree({ ...fixture("moved"), "package.json": "{}" });
    expect(loadDriveModelPassageDocs(moved)).toEqual([]);
    expect(() => loadBusiness(moved)).toThrow();
  });

  it("forward freeze は 3 つの配置の path を同じ文書として照合する", () => {
    const results = LAYOUTS.map((layout) =>
      analyzeForwardFreezeContracts([
        {
          path: place(layout, P.l8),
          status: "confirmed",
          pairArtifact: place(layout, design("L5-detailed-design", "")),
          content: "",
        } as never,
      ]).violations.map((violation) => violation.reason),
    );
    expect(results[1]).toEqual(results[0]);
    expect(results[0]).not.toContain("l8-test-design-missing");
    expect(results[0]).not.toContain("l8-pair-mismatch");
  });

  it("結合テスト設計の実施層は、文書の実際の配置で判定する", () => {
    const mismatched = (layout: Layout, layer: string): boolean =>
      analyzeForwardFreezeContracts([
        {
          path: place(layout, P.l8),
          status: "confirmed",
          pairArtifact: place(layout, design("L5-detailed-design", "")),
          content: `---\nexecuted_at_layer: ${layer}\n---\n`,
        } as never,
      ]).violations.some((violation) => violation.reason === "l8-execution-layer-mismatch");
    for (const layout of LAYOUTS) {
      expect(mismatched(layout, "L8"), layout).toBe(false);
      expect(mismatched(layout, "L10"), layout).toBe(true);
      // L9 は移動後の配置 (L9-*) だけが許す。
      expect(mismatched(layout, "L9"), layout).toBe(layout !== "moved");
    }
  });

  it("path の分類は移動の前後で同じになる", () => {
    const skill = at("skills", "a.md");
    const moved = at("product", "parts", skill);
    for (const path of [skill, moved]) {
      expect(matchesZone(path, "skills"), path).toBe(true);
      const result = analyzeBranchKind({ branch: "docs/x", changedPaths: [path], plans: [] });
      expect(result.findings.map((finding) => finding.code)).toContain("skill_doc_plan_missing");
    }
    for (const path of [
      at("tests", "a.test.ts"),
      at("tests", "support", "a.ts"),
      at("scripts", "a.mjs"),
      skill,
      doc("process", "a.md"),
      doc("governance", "a.md"),
    ]) {
      const placed = path === skill ? moved : place("moved", path);
      for (const line of ['expect("bun run x")', "bun run x"]) {
        expect(classifyTrackedSurface(placed, line), placed).toBe(
          classifyTrackedSurface(path, line),
        );
      }
    }
  });
});
