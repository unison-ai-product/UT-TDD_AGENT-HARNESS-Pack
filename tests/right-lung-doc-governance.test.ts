import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import YAML from "yaml";
import {
  analyzeRightLungDocGovernance,
  loadRightLungDocGovernanceInput,
} from "../src/lint/right-lung-doc-governance.ts";
import { hMoveContractSourceText } from "../src/restructure/hmove-contract-input.ts";
import { resolveGateAssetOverride } from "../src/shared/dual-root-docs.ts";
import { loadCompiledRightArmRegistry } from "../src/vmodel-contract/adapters/yaml-contract-loader.ts";
import { VMODEL_CONTRACT_SCHEMA_V1 } from "../src/vmodel-contract/application/contract-compiler.ts";
import { VMODEL_CONTRACT_SCHEMA_V2 } from "../src/vmodel-contract/application/contract-compiler-v2.ts";
import {
  createHMoveStaticRouteFixture,
  preMoveContractBytes,
} from "./support/hmove-static-route-fixture.ts";

const completeDoc = `
## §6 G12-WORKFLOW

test_strategy: risk-based acceptance verification.
test_plan: select AT coverage.
test_conditions: each AT row has acceptance evidence.
coverage_items: AT-* coverage is mapped to FR/AC/NFR.
test_procedures: run mapped checks.
execution_evidence: acceptance evidence manifest records results.
exit_criteria: mandatory acceptance rows pass.
defect_routing: failed AT rows route to L12 correction or Reverse.
verification_design: environment, data reality, measurement, evaluation, and procedure are explicit.

| AT-ID | Condition |
|---|---|
| AT-FR-01-01 | Example |
`;

describe("right-lung doc governance lint", () => {
  it("keeps ordinary contract loading on v1 and creates only an in-memory v2 copy for H_move", () => {
    const sourceRoot = mkdtempSync(join(tmpdir(), "ut-tdd-rlg-source-"));
    const contractPath = "docs/process/vmodel-contract.yaml";
    const tablePath =
      "docs/governance/candidates/v4-roadmap/migration/issue2234-move-table-production-r2.json";
    const sourceTable = JSON.parse(
      readFileSync(resolve(process.cwd(), tablePath), "utf8"),
    ) as Parameters<typeof preMoveContractBytes>[0];
    const bytes = preMoveContractBytes(sourceTable);
    const stagedContract = join(sourceRoot, contractPath);
    mkdirSync(dirname(stagedContract), { recursive: true });
    writeFileSync(stagedContract, bytes);
    const stagedTable = join(sourceRoot, tablePath);
    mkdirSync(dirname(stagedTable), { recursive: true });
    copyFileSync(resolve(process.cwd(), tablePath), stagedTable);
    const ordinary = hMoveContractSourceText();
    const fixture = createHMoveStaticRouteFixture({ repoRoot: sourceRoot });
    try {
      const transitional = hMoveContractSourceText(fixture.hMoveCheck);
      expect(ordinary).toBeUndefined();
      expect(YAML.parse(transitional as string)).toMatchObject({
        schema_version: VMODEL_CONTRACT_SCHEMA_V2,
      });
      expect(
        loadCompiledRightArmRegistry(process.cwd(), transitional).obligations.length,
      ).toBeGreaterThan(0);
      expect(new TextDecoder().decode(bytes)).toContain(
        `schema_version: ${VMODEL_CONTRACT_SCHEMA_V1}`,
      );
    } finally {
      fixture.cleanup();
      rmSync(sourceRoot, { recursive: true, force: true });
    }
    for (const schema of ["1", VMODEL_CONTRACT_SCHEMA_V2]) {
      const wrongSchema = createHMoveStaticRouteFixture({
        repoRoot: process.cwd(),
        contractSource: Buffer.from(
          `schema_version: ${schema}\ngovernance_artifact: docs/route-contract-reference.md\n`,
          "utf8",
        ),
      });
      try {
        expect(() => hMoveContractSourceText(wrongSchema.hMoveCheck)).toThrow(
          "h_move_contract_schema_not_v1",
        );
      } finally {
        wrongSchema.cleanup();
      }
    }
  });

  it("U-RLG-001: accepts all right-lung workflow markers and test-case ID family", () => {
    const result = analyzeRightLungDocGovernance({
      docs: [{ layer: "L12", gate: "G12", idPrefix: "AT-", path: "x.md", content: completeDoc }],
    });

    expect(result.ok).toBe(true);
  });

  it("U-RLG-002: fails closed when a right-lung doc lacks the workflow marker set", () => {
    const result = analyzeRightLungDocGovernance({
      docs: [
        { layer: "L12", gate: "G12", idPrefix: "AT-", path: "x.md", content: "test_strategy only" },
      ],
    });

    expect(result.ok).toBe(false);
    expect(result.violations[0]?.missing).toContain("G12-WORKFLOW");
    expect(result.violations[0]?.missing).toContain("defect_routing");
  });

  it("U-RLG-002: fails closed when a right-lung doc lacks its layer test-case id family", () => {
    const result = analyzeRightLungDocGovernance({
      docs: [
        {
          layer: "L12",
          gate: "G12",
          idPrefix: "AT-",
          path: "x.md",
          content: completeDoc.replaceAll("AT-", "BT-"),
        },
      ],
    });

    expect(result.ok).toBe(false);
    expect(result.violations[0]?.missing).toContain("test_case_id_family:AT-");
  });

  it("U-RLG-003: keeps the live repository right-lung docs green", () => {
    const contractPath =
      resolveGateAssetOverride(process.cwd(), "dev/docs/process/vmodel-contract.yaml") ??
      "dev/docs/process/vmodel-contract.yaml";
    const contract = YAML.parse(readFileSync(contractPath, "utf8")) as {
      schema_version?: string;
      layers?: Array<{ layer?: string; legacy_obligations?: unknown }>;
    };
    const finalV2 =
      contract.schema_version === VMODEL_CONTRACT_SCHEMA_V2 &&
      contract.layers?.some(
        (layer) =>
          layer.layer === "L12" &&
          Array.isArray(layer.legacy_obligations) &&
          layer.legacy_obligations.length > 0,
      );
    const input = loadRightLungDocGovernanceInput(process.cwd());
    const result = analyzeRightLungDocGovernance(input);
    const expectedLayers = finalV2
      ? ["L9", "L10", "L11", "L12", "L13", "L14", "L11"]
      : ["L8", "L9", "L10", "L11", "L12", "L13", "L14"];

    expect(result.ok).toBe(true);
    expect(result.checked).toBe(7);
    expect(input.docs.map((doc) => doc.layer)).toEqual(expectedLayers);
  });

  it("U-RLG-004: rejects marker words that appear only in prose or a code sample", () => {
    const proseOnly = `G11-WORKFLOW test_strategy test_plan test_conditions coverage_items
test_procedures execution_evidence exit_criteria defect_routing verification_design UAT-X`;
    const result = analyzeRightLungDocGovernance({
      docs: [{ layer: "L11", gate: "G11", idPrefix: "UAT-", path: "x.md", content: proseOnly }],
    });

    expect(result.ok).toBe(false);
    expect(result.violations[0]?.missing).toContain("G11-WORKFLOW");
    expect(result.violations[0]?.missing).toContain("test_strategy");
    expect(result.violations[0]?.missing).toContain("test_case_id_family:UAT-");
  });
});
