import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  analyzeCycleP4Verification,
  cycleP4VerificationMessages,
} from "../src/lint/cycle-p4-verification.ts";
import { placedAuthoringSourcePath } from "../src/shared/design-root.ts";
import { citedPathsOf, OLD_TESTS, withCitedTree } from "./support/cited-evidence-tree.ts";
import { removeTestTree } from "./support/temp-tree.ts";

const legacyRuntimeName = ["HE", "LIX"].join("");

const roadmapFiles = [
  "docs/design/harness/L3-functional/roadmap.md",
  "src/doctor/roadmap-verification.ts",
];
const testEvidencePath = "tests/cycle-p4-verification.test.ts";
const sourceIsolationEvidence = [
  ...roadmapFiles,
  testEvidencePath,
  "plans-archive-20261102:src/lint/roadmap-registry.ts",
]
  .map((path) => `\`${path}\``)
  .join(", ");
const sourceIsolationRow = `| Source isolation current vocabulary | current docs | UT-TDD wording | ${sourceIsolationEvidence} | roadmap + doctor + verification lint | \`closed\` |`;

const compliant = `# A-TEST

## Cycle P4 Verification Closure Matrix

| Requirement | Scope | Required evidence | Current evidence | Automation owner | Status |
|---|---|---|---|---|---|
| Cycle P4 L7 DB integration | L7-DB | db rows | \`tests/cycle-p4-verification.test.ts\` | DB projection + doctor | \`closed\` |
| L8-L14 local verification band | local band | workflow rows | \`tests/cycle-p4-verification.test.ts\` | DB projection + verification tests | \`closed\` |
| UT-TDD Run P4 L9-L11 boundary | run layer | naming separation | \`tests/cycle-p4-verification.test.ts\` | roadmap + doctor | \`closed\` |
| Production and PO signoff boundary | external | human required | \`tests/cycle-p4-verification.test.ts\` | DB projection + verification tests | \`human_required\` |
| Handover current action | handover | current pointer | \`tests/cycle-p4-verification.test.ts\` | handover + doctor | \`closed\` |
${sourceIsolationRow}
| Telemetry and self-improvement closure | telemetry | feedback loop | \`tests/cycle-p4-verification.test.ts\` | telemetry closure + doctor | \`closed\` |
| Feature residual closure | feature residual | closure evidence | \`tests/cycle-p4-verification.test.ts\` | fr-roadmap coverage + doctor | \`closed\` |
| Placeholder-deps carry boundary | carry | explicit boundary | \`tests/cycle-p4-verification.test.ts\` | test-design + doctor | \`closed\` |
| Skill assignment closure | skill metadata | layer and drive-model assignment | \`tests/cycle-p4-verification.test.ts\` | skill + DB projection + doctor | \`closed\` |
| Source migration coverage | source audit | reference-only source audit | \`tests/cycle-p4-verification.test.ts\` | source-isolation + migration audit + doctor | \`closed\` |

## Next
`;

describe("cycle-p4-verification lint", () => {
  it("U-CP4-001: accepts all required Cycle P4 closure rows with evidence paths", () => {
    const r = analyzeCycleP4Verification([{ file: "A.md", content: compliant }], process.cwd());

    expect(r.ok).toBe(true);
    expect(r.rows).toHaveLength(11);
    expect(cycleP4VerificationMessages(r)[0]).toContain("OK");
  });

  it("U-CP4-002: fails missing source isolation row", () => {
    const content = compliant.replace(`${sourceIsolationRow}\n`, "");
    const r = analyzeCycleP4Verification([{ file: "A.md", content }], process.cwd());

    expect(r.ok).toBe(false);
    expect(r.violations).toContainEqual({
      file: "A.md",
      requirement: "Source isolation current vocabulary",
      reason: "missing_expected_requirement",
    });
  });

  it("U-CP4-003: fails closure rows without real evidence paths", () => {
    const content = compliant.replace("`tests/cycle-p4-verification.test.ts`", "`docs/missing.md`");
    const r = analyzeCycleP4Verification([{ file: "A.md", content }], process.cwd());

    expect(r.ok).toBe(false);
    expect(r.violations).toContainEqual({
      file: "A.md",
      requirement: "Cycle P4 L7 DB integration",
      reason: "missing_evidence_path",
    });
  });

  it("U-CP4-005: fails current operational files that reintroduce legacy source cutover terms", () => {
    const repo = mkdtempSync(join(tmpdir(), "ut-tdd-cp4-"));
    try {
      mkdirSync(join(repo, "tests"), { recursive: true });
      writeFileSync(join(repo, testEvidencePath), "");
      for (const file of roadmapFiles) {
        const path = join(repo, file);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, `${legacyRuntimeName} to UT cutover`);
      }

      const r = analyzeCycleP4Verification([{ file: "A.md", content: compliant }], repo);

      expect(r.ok).toBe(false);
      expect(r.violations).toEqual(
        roadmapFiles.map((file) => ({ file, reason: "forbidden_legacy_source_term" })),
      );
    } finally {
      removeTestTree(repo);
    }
  });

  const requirement = "Cycle P4 L7 DB integration";
  /** 先頭の行の証跡を `evidence` に替えた記録を、引用先を `placement` に置いた tree で検査する。 */
  const analyzeCited = (
    placement: "old" | "new",
    { omit = [], extra = [], evidence }: { omit?: string[]; extra?: string[]; evidence?: string },
  ) => {
    const head = `| ${requirement} | L7-DB | db rows | `;
    const content = evidence ? compliant.replace(head, `${head}${evidence}, `) : compliant;
    const cited = [...citedPathsOf(compliant), ...extra];
    return withCitedTree({ cited, placement, omit }, (root) =>
      analyzeCycleP4Verification([{ file: "A.md", content }], root),
    );
  };
  const missingFirstRow = [{ file: "A.md", requirement, reason: "missing_evidence_path" }];

  it("CANDIDATE-U-LGTRANS-011: a record citing old paths passes in both placements", () => {
    const old = analyzeCited("old", {});
    expect(old.violations).toEqual([]);
    expect(analyzeCited("new", {})).toEqual(old);
  });

  it("CANDIDATE-U-LGTRANS-011: a citation missing from both placements is reported", () => {
    const { violations } = analyzeCited("new", {
      omit: ["docs/design/harness/L3-functional/roadmap.md"],
    });
    expect(violations).toEqual([
      {
        file: "A.md",
        requirement: "Source isolation current vocabulary",
        reason: "missing_evidence_path",
      },
    ]);
  });

  describe.each(["old", "new"] as const)("in the %s placement", (placement) => {
    const db = ".ut-tdd/harness.db";
    const evidence = `\`${db}\``;
    const stateDir = ".ut-tdd/audit/A.md";
    const writer = "src/state-db/projection-writer.ts";

    it("CANDIDATE-U-LGTRANS-012: an old citation is never dropped", () => {
      const missing = `${OLD_TESTS}not-there.test.ts`;
      const cell = `\`src/doctor/roadmap-verification.ts\`, \`${missing}\``;
      const { violations, rows } = analyzeCited(placement, { evidence: cell });
      expect(violations).toEqual(missingFirstRow);
      expect(rows[0]?.evidencePaths).toContain(missing);
    });

    it("CANDIDATE-U-LGTRANS-013: a rebuildable harness.db counts as existing", () => {
      const result = analyzeCited(placement, { evidence, extra: [stateDir, writer] });
      expect(result.violations).toEqual([]);
      expect(result.rows[0]?.evidencePaths).toContain(db);
    });

    it.each([
      ["the projection writer", [stateDir], evidence],
      ["the state directory", [writer], evidence],
      ["another state file", [stateDir, writer], "`.ut-tdd/other.db`"],
    ])("CANDIDATE-U-LGTRANS-013: missing %s is reported", (_label, extra, cell) => {
      const { violations } = analyzeCited(placement, { evidence: cell, extra });
      expect(violations).toEqual(missingFirstRow);
    });
  });

  it.each([
    "old",
    "new",
  ] as const)("CANDIDATE-U-LGTRANS-011: a legacy term in the roadmap is reported in the %s placement", (placement) => {
    const roadmap = "docs/design/harness/L3-functional/roadmap.md";
    const actual = placement === "new" ? placedAuthoringSourcePath(roadmap) : roadmap;
    const repo = mkdtempSync(join(tmpdir(), "ut-tdd-cp4-placement-"));
    try {
      // 本体の checkout は移動の前後を読む。
      writeFileSync(
        join(repo, "package.json"),
        JSON.stringify({ utTdd: { artifactProfile: "source" } }),
      );
      const path = join(repo, actual ?? roadmap);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, `${legacyRuntimeName} to UT cutover`);

      const result = analyzeCycleP4Verification([{ file: "A.md", content: compliant }], repo);

      expect(result.violations).toContainEqual({
        file: roadmap,
        reason: "forbidden_legacy_source_term",
      });
    } finally {
      removeTestTree(repo);
    }
  });

  it("CANDIDATE-U-LGTRANS-012: a missing moved citation is not dropped", () => {
    const { violations } = analyzeCited("new", { evidence: "`dev/tests/not-there.test.ts`" });
    expect(violations).toEqual(missingFirstRow);
  });

  const firstRow = (reason: string) => [{ file: "A.md", requirement, reason }];

  it.each([
    "./tests/not-there.test.ts",
    "./dev/tests/not-there.test.ts",
    "skills/not-there.yaml",
  ])("CANDIDATE-U-LGTRANS-012: a missing citation written as %s is not dropped", (cited) => {
    const { violations } = analyzeCited("new", { evidence: `\`${cited}\`` });
    expect(violations).toEqual(firstRow("missing_evidence_path"));
  });

  it.each([
    "../outside/x.ts",
    "/abs/x.ts",
    "C:/abs/x.ts",
    "vendor/x.ts",
  ])("CANDIDATE-U-LGTRANS-012: an uninterpretable citation %s is a violation", (cited) => {
    const { violations } = analyzeCited("new", { evidence: `\`${cited}\`` });
    expect(violations).toEqual(firstRow("unresolvable_evidence_path"));
  });

  it("CANDIDATE-U-LGTRANS-012: a skills citation is found at the moved place", () => {
    const head = `| ${requirement} | L7-DB | db rows | `;
    const content = compliant.replace(head, `${head}\`skills/moved.yaml\`, `);
    withCitedTree({ cited: citedPathsOf(compliant), placement: "new" }, (root) => {
      const moved = join(root, "product", "parts", "skills", "moved.yaml");
      mkdirSync(dirname(moved), { recursive: true });
      writeFileSync(moved, "fixture\n");
      expect(analyzeCycleP4Verification([{ file: "A.md", content }], root).violations).toEqual([]);
    });
  });
});
