import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { analyzeL6FrCoverage, loadL6FrCoverageDocs } from "../src/lint/l6-fr-coverage.ts";
import { removeTestTree } from "./support/temp-tree.ts";

/**
 * 再編 (#2868) で docs/ が dev/docs/ へ移っても、L6 spec の検査が黙って飛ばされないことを固定する。
 * 契約: docs/design/harness/L6-function-design/fr-unit-coverage.md (oracle: U-FRCOV-002 / 003 / 004 / 012)。
 */
const L6_DIR = ["docs", "design", "harness", "L6-function-design"].join("/");
const SPEC = `${L6_DIR}/spec.md`;
const FUNCTION_SPEC = `${L6_DIR}/function-spec.md`;
const placed = (rel: string) => `dev/${rel}`;

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) removeTestTree(root);
});

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "ut-tdd-fr-placed-"));
  roots.push(root);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text, "utf8");
  }
  return root;
}

function analyze(l6Spec: string, files: Record<string, string>) {
  const coverageText = [
    "| FR | L6 spec | unit contract | unit oracle |",
    "|---|---|---|---|",
    `| FR-L1-05 | ${l6Spec} | \`placedContract\` validates input. | U-FR-L1-05 |`,
    "",
  ].join("\n");
  return analyzeL6FrCoverage({ frIds: ["FR-L1-05"], coverageText, repoRoot: fixture(files) });
}

describe("L6 FR coverage: 旧配置と新配置 (dev/docs/) の両方で spec を検査する (#2868)", () => {
  it("U-FRCOV-003: どちらの配置でも spec を読み、契約名の欠けを報告する", () => {
    for (const rel of [SPEC, placed(SPEC)]) {
      expect(analyze(rel, { [rel]: "`placedContract`\n" }).ok, rel).toBe(true);
      expect(analyze(rel, { [rel]: "# 契約名なし\n" }).weakContracts, rel).toEqual([
        {
          fr_id: "FR-L1-05",
          contract: "placedContract",
          reason: "contract_ref_missing_in_l6_spec",
        },
      ]);
    }
  });

  it("U-FRCOV-004: function-spec の型と pseudocode の検査も、どちらの配置でも働く", () => {
    for (const rel of [FUNCTION_SPEC, placed(FUNCTION_SPEC)])
      expect(analyze(rel, { [rel]: "`placedContract`\n" }).missingSubstance, rel).toHaveLength(1);
  });

  it("U-FRCOV-002: 読めない spec はどちらの配置でも missingSpecFiles に出し、path でない値の扱いは変えない", () => {
    for (const rel of [SPEC, placed(SPEC)]) {
      const result = analyze(rel, {});
      expect(result.missingSpecFiles, rel).toEqual([{ fr_id: "FR-L1-05", l6_spec: rel }]);
      expect(result.ok, rel).toBe(false);
    }
    // docs/ の path でない値 (n/a など) は、従来どおり spec の検査の対象外。
    expect(analyze("n/a", {}).missingSpecFiles).toEqual([]);
  });

  it("U-FRCOV-012: 退役根拠の設計文書参照は新配置の docs/design も解決し、他の root は拒否する", () => {
    const refFailures = (rel: string) => {
      const registry = "docs/design/harness/L1-requirements/functional-requirements.md";
      const row = `| **FR-L1-05** | f | s | i | o | P1 | - | retired | ${rel}#退役の根拠 |\n`;
      const result = analyze(SPEC, {
        [SPEC]: "`placedContract`\n",
        [registry]: row,
        [rel]: "## 退役の根拠\n",
      });
      return result.incomplete[0]?.missing.includes("retirement_ref");
    };
    const evidence = `${L6_DIR}/evidence.md`;
    expect(refFailures(evidence)).toBe(false);
    expect(refFailures(placed(evidence))).toBe(false);
    expect(refFailures("dev/docs/governance/evidence.md")).toBe(true);
    expect(refFailures(`dev/dev/${evidence}`)).toBe(true);
  });

  it("coverage matrix をどちらの配置からも読む", () => {
    for (const dir of [L6_DIR, placed(L6_DIR)]) {
      const root = fixture({ [`${dir}/fr-unit-coverage.md`]: `matrix ${dir}\n` });
      expect(loadL6FrCoverageDocs(root).coverageText).toBe(`matrix ${dir}\n`);
    }
  });
});
