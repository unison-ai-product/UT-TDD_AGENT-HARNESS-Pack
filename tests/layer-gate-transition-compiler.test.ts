import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import YAML from "yaml";
import { dualRootDirs } from "../src/shared/dual-root-docs.ts";
import { loadCompiledRightArmRegistry } from "../src/vmodel-contract/adapters/yaml-contract-loader.ts";
import {
  compileRightArmContract,
  RIGHT_ARM_LAYERS,
  VMODEL_CONTRACT_SCHEMA_V2,
} from "../src/vmodel-contract/application/contract-compiler.ts";

// layer-gate-transition L7 の CANDIDATE-U-LGTRANS 候補のうち、compiler v2 の version dispatch 部分を検査する。
// fixture は正本 v1 契約のコピーからメモリ上で作り、repository の契約は書き換えない。

import {
  type Contract,
  finalV2,
  g11Of,
  type Layer,
  layer,
  logicalDocPath,
  movedDocPath,
  moveFields,
  pathOnlyV2,
  R2_MOVES,
  v1,
} from "./support/layer-gate-transition-fixtures.ts";
import { headSnapshotRoot } from "./support/workspace-roots.ts";

const SNAPSHOT_ROOT = headSnapshotRoot();

function movedTestLayout(): boolean {
  const [oldContract, movedContract] = dualRootDirs("dev/docs/process/vmodel-contract.yaml");
  const oldPath = existsSync(join(SNAPSHOT_ROOT, oldContract));
  const movedPath = existsSync(join(SNAPSHOT_ROOT, movedContract));
  if (oldPath === movedPath)
    throw new Error("expected exactly one live vmodel contract placement in the HEAD snapshot");
  return movedPath;
}

describe("layer-gate-transition compiler v2", () => {
  it("CANDIDATE-U-LGTRANS-016: rejects missing, empty, null, and unknown schema markers", () => {
    for (const marker of [undefined, "", null, "ut-tdd.vmodel-contract/v999"] as const) {
      const contract = v1() as Omit<Contract, "schema_version"> & { schema_version: unknown };
      contract.schema_version = marker;
      expect(() => compileRightArmContract(contract), String(marker)).toThrow(
        /schema_version must be ut-tdd\.vmodel-contract\/v1 or ut-tdd\.vmodel-contract\/v2/,
      );
    }
    expect(compileRightArmContract(v1()).contractRevision).toBe("ut-tdd.vmodel-contract/v1");
    expect(compileRightArmContract(pathOnlyV2()).contractRevision).toBe(VMODEL_CONTRACT_SCHEMA_V2);
  });

  it("CANDIDATE-U-LGTRANS-021: rejects unknown v2 role and mismatched gate role", () => {
    const invalidRoles: Array<[string, string]> = [
      ["L9", "unknown_role"],
      ["L10", "integration_verification"],
    ];
    for (const [layerId, role] of invalidRoles) {
      const contract = finalV2();
      layer(contract, layerId).role = role;
      expect(() => compileRightArmContract(contract), `${layerId}=${role}`).toThrow(
        new RegExp(`${layerId}\\.role expected=`),
      );
    }
  });

  it("CANDIDATE-U-LGTRANS-008/014–021: resolves consumer governance artifacts through placement rows", () => {
    const root = mkdtempSync(join(tmpdir(), "ut-tdd-v2-consumer-paths-"));
    try {
      writeFileSync(
        join(root, "package.json"),
        JSON.stringify({ utTdd: { artifactProfile: "consumer" } }),
      );
      const contract = finalV2();
      const legacy = g11Of(contract);
      legacy.governance_artifact = movedDocPath(
        "dev/docs/process/evidence/g11-uat-review-design.md",
      );
      layer(contract, "L13").governance_artifact = movedDocPath(
        "docs/test-design/harness/L13-post-deploy/L13-post-deploy-verification-test-design.md",
      );
      const expected = {
        L8: logicalDocPath(
          "dev/docs/test-design/harness/L7-unit/L7-l8-discrepancy-register-test-design.md",
        ),
        L9: logicalDocPath(
          "dev/docs/test-design/harness/L9-integration/L9-integration-test-design.md",
        ),
        L10: logicalDocPath("dev/docs/test-design/harness/L10-system/L10-system-test-design.md"),
        L11: logicalDocPath("dev/docs/test-design/harness/L11-ux/L11-ux-validation-test-design.md"),
        L12: logicalDocPath(
          "dev/docs/test-design/harness/L12-acceptance/L12-acceptance-test-design.md",
        ),
        L13: logicalDocPath("docs/test-design/harness/L13-post-deploy-verification-test-design.md"),
        L14: logicalDocPath(
          "dev/docs/test-design/harness/L14-operational/L14-vmodel-engine-swap-operational-test-design.md",
        ),
      };
      for (const artifact of [
        ...Object.values(expected),
        logicalDocPath("dev/docs/process/evidence/g11-uat-review-design.md"),
      ]) {
        const path = join(root, artifact);
        mkdirSync(join(path, ".."), { recursive: true });
        writeFileSync(path, `logical fixture ${artifact}`);
      }
      const compiled = loadCompiledRightArmRegistry(root, YAML.stringify(contract));
      for (const [layerId, path] of Object.entries(expected)) {
        const artifact = compiled.obligations.find(
          (entry) => entry.layer === layerId,
        )?.governanceArtifact;
        expect(artifact, layerId).toBe(path);
        expect(existsSync(join(root, artifact ?? "")), layerId).toBe(true);
      }
      expect(
        compiled.obligations.find((entry) => entry.layer === "L12")?.legacyObligations?.[0]
          ?.governanceArtifact,
      ).toBe(logicalDocPath("dev/docs/process/evidence/g11-uat-review-design.md"));

      const sourceRoot = mkdtempSync(join(tmpdir(), "ut-tdd-v2-source-paths-"));
      try {
        writeFileSync(
          join(sourceRoot, "package.json"),
          JSON.stringify({ utTdd: { artifactProfile: "source" } }),
        );
        const sourceCompiled = loadCompiledRightArmRegistry(sourceRoot, YAML.stringify(contract));
        expect(
          sourceCompiled.obligations.find((entry) => entry.layer === "L9")?.governanceArtifact,
        ).toBe(
          movedDocPath("docs/test-design/harness/L9-integration/L9-integration-test-design.md"),
        );
      } finally {
        rmSync(sourceRoot, { recursive: true, force: true });
      }

      rmSync(join(root, expected.L10), { force: true });
      const missing = loadCompiledRightArmRegistry(root, YAML.stringify(contract));
      const missingArtifact = missing.obligations.find(
        (entry) => entry.layer === "L10",
      )?.governanceArtifact;
      expect(missingArtifact).toBe(expected.L10);
      expect(existsSync(join(root, missingArtifact ?? ""))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("CANDIDATE-U-LGTRANS-002: compiles the final L0-L14 v2 topology with the new L8 discrepancy gate", () => {
    const result = compileRightArmContract(finalV2());
    expect(result.contractRevision).toBe(VMODEL_CONTRACT_SCHEMA_V2);
    expect(result.obligations.map((entry) => entry.gate)).toEqual(
      RIGHT_ARM_LAYERS.map((id) => `G${id.slice(1)}`),
    );
    const [l8, l9] = result.obligations;
    expect(l8).toMatchObject({
      layer: "L8",
      gate: "G8",
      pairLayers: ["L4", "L5", "L6"],
      requiredArtifacts: ["discrepancy_register"],
      evidenceFamilies: ["DISCREPANCY"],
      approvalRole: "TL/reviewer",
      issueUrl: "https://github.com/unison-ai-product/UT-TDD_AGENT-HARNESS/issues/2481",
      governanceArtifact: movedDocPath(
        "docs/test-design/harness/L7-unit/L7-l8-discrepancy-register-test-design.md",
      ),
      caseIdPrefix: "DSR-",
      evidenceManifest: ".ut-tdd/evidence/l8-discrepancy/engine-swap.json",
    });
    expect(l9).toMatchObject({
      layer: "L9",
      gate: "G9",
      approvalRole: "QA/TL",
      issueUrl: "https://github.com/unison-ai-product/UT-TDD_AGENT-HARNESS/issues/1579",
      caseIdPrefix: "IT-",
      requiredArtifacts: ["integration_manifest", "integration_results"],
      evidenceManifest: ".ut-tdd/evidence/g8-integration/engine-swap.json",
    });
  });

  it("CANDIDATE-U-LGTRANS-002: rejects a missing L8 field or old integration placed on L8", () => {
    for (const key of [
      "exit_criteria",
      "defect_routing",
      "governance_artifact",
      "case_id_prefix",
    ]) {
      const contract = finalV2();
      delete layer(contract, "L8")[key];
      expect(() => compileRightArmContract(contract), key).toThrow(/L8/);
    }
    const misplaced = finalV2();
    moveFields(layer(pathOnlyV2(), "L8"), layer(misplaced, "L8"));
    expect(() => compileRightArmContract(misplaced)).toThrow(
      /L8\.role expected=l8_discrepancy_gate/,
    );
    const wrongApproval = finalV2();
    layer(wrongApproval, "L8").approval_role = "QA/TL";
    expect(() => compileRightArmContract(wrongApproval)).toThrow(/L8\.approval_role/);
  });

  it("CANDIDATE-U-LGTRANS-003: rejects a missing new L8, a duplicated layer, or a missing L0-L14 layer", () => {
    const noL8 = finalV2();
    noL8.layers = noL8.layers.filter((entry) => entry.layer !== "L8");
    expect(() => compileRightArmContract(noL8)).toThrow(/L0-L14 exactly once/);
    const duplicated = finalV2();
    duplicated.layers = duplicated.layers.map((entry) =>
      entry.layer === "L14" ? { ...layer(duplicated, "L12") } : entry,
    );
    expect(() => compileRightArmContract(duplicated)).toThrow(/L0-L14 exactly once/);
    const noL0 = finalV2();
    noL0.layers = noL0.layers.filter((entry) => entry.layer !== "L0");
    expect(() => compileRightArmContract(noL0)).toThrow(/L0-L14 exactly once/);
  });

  it("CANDIDATE-U-LGTRANS-004: keeps G12 top-level and one nested G11 object with both evidences", () => {
    const l12 = compileRightArmContract(finalV2()).obligations.find(
      (entry) => entry.layer === "L12",
    );
    expect(l12).toMatchObject({
      gate: "G12",
      issueUrl: "https://github.com/unison-ai-product/UT-TDD_AGENT-HARNESS/issues/1583",
      caseIdPrefix: "AT-",
      requiredArtifacts: ["deploy_receipt", "acceptance_results", "rollback_readiness"],
      evidenceFamilies: ["AT", "DEPLOY"],
      approvalRole: "PO/TL",
      defectRouting: "rollback_or_reverse_to_L3_L7",
    });
    expect(l12?.legacyObligations).toEqual([
      {
        sourceGate: "G11",
        sourceLayer: "L11",
        issueUrl: "https://github.com/unison-ai-product/UT-TDD_AGENT-HARNESS/issues/1582",
        requiredArtifacts: ["end_to_end_trace_review", "po_uat_decision"],
        evidenceFamilies: ["TRACE", "UAT"],
        approvalRole: "PO/TL",
        defectRouting: "reverse_to_owning_layer",
        governanceArtifact: logicalDocPath("dev/docs/process/evidence/g11-uat-review-design.md"),
        caseIdPrefix: "UAT-",
        evidenceManifest: ".ut-tdd/evidence/g11-uat/engine-swap.json",
      },
    ]);
  });

  it("CANDIDATE-U-LGTRANS-004: rejects each missing G11 field, a partial G11/G12 evidence set, or a duplicate", () => {
    const g11Keys = Object.keys(g11Of(finalV2()));
    expect(g11Keys).toHaveLength(10);
    for (const key of g11Keys) {
      const contract = finalV2();
      delete g11Of(contract)[key];
      expect(() => compileRightArmContract(contract), key).toThrow(/legacy_obligations/);
    }
    const partials: Array<[string, (contract: Contract) => void]> = [
      ["G11 artifact", (c) => Object.assign(g11Of(c), { required_artifacts: ["po_uat_decision"] })],
      ["G11 family", (c) => Object.assign(g11Of(c), { evidence_families: ["TRACE"] })],
      [
        "G12 artifact",
        (c) => Object.assign(layer(c, "L12"), { required_artifacts: ["deploy_receipt"] }),
      ],
      ["G12 family", (c) => Object.assign(layer(c, "L12"), { evidence_families: ["DEPLOY"] })],
      [
        "no G11",
        (c) => {
          delete layer(c, "L12").legacy_obligations;
        },
      ],
      [
        "two G11",
        (c) => Object.assign(layer(c, "L12"), { legacy_obligations: [g11Of(c), g11Of(c)] }),
      ],
      ["G11 as G12", (c) => Object.assign(g11Of(c), { source_gate: "G12" })],
      [
        "same issue",
        (c) => Object.assign(g11Of(c), { verification_issue: layer(c, "L12").verification_issue }),
      ],
      ["same prefix", (c) => Object.assign(g11Of(c), { case_id_prefix: "AT-" })],
    ];
    for (const [label, mutate] of partials) {
      const contract = finalV2();
      mutate(contract);
      expect(() => compileRightArmContract(contract), label).toThrow();
    }
  });

  it("CANDIDATE-U-LGTRANS-004: rejects a replaced G11 value and a missing or replaced G12 top-level field", () => {
    const g11Replacements: Record<string, unknown> = {
      approval_role: "worker",
      defect_routing: "ignore",
      verification_issue: "https://github.com/unison-ai-product/UT-TDD_AGENT-HARNESS/issues/9999",
      case_id_prefix: "XX-",
      evidence_manifest: ".ut-tdd/evidence/other/engine-swap.json",
    };
    for (const [key, value] of Object.entries(g11Replacements)) {
      const contract = finalV2();
      g11Of(contract)[key] = value;
      expect(() => compileRightArmContract(contract), `G11 ${key}`).toThrow(
        new RegExp(`legacy_obligations\\[G11\\]\\.${key}`),
      );
    }
    const g12Replacements: Record<string, unknown> = {
      exit_criteria: "anything",
      defect_routing: "ignore",
      approval_role: "worker",
      verification_issue: "https://github.com/unison-ai-product/UT-TDD_AGENT-HARNESS/issues/9999",
      case_id_prefix: "XX-",
      evidence_manifest: ".ut-tdd/evidence/other/engine-swap.json",
    };
    for (const [key, value] of Object.entries(g12Replacements)) {
      const missing = finalV2();
      delete layer(missing, "L12")[key];
      expect(() => compileRightArmContract(missing), `G12 missing ${key}`).toThrow(
        new RegExp(`L12\\.${key}`),
      );
      const replaced = finalV2();
      layer(replaced, "L12")[key] = value;
      expect(() => compileRightArmContract(replaced), `G12 replaced ${key}`).toThrow(
        new RegExp(`L12\\.${key}`),
      );
    }
  });

  it("CANDIDATE-U-LGTRANS-002: rejects a missing or replaced old integration field on the new L9", () => {
    const replacements: Record<string, unknown> = {
      required_artifacts: ["unrelated"],
      evidence_families: ["ST"],
      exit_criteria: "anything",
      defect_routing: "ignore",
      approval_role: "worker",
      verification_issue: "https://github.com/unison-ai-product/UT-TDD_AGENT-HARNESS/issues/9999",
      case_id_prefix: "XX-",
      evidence_manifest: ".ut-tdd/evidence/other/engine-swap.json",
    };
    for (const [key, value] of Object.entries(replacements)) {
      const missing = finalV2();
      delete layer(missing, "L9")[key];
      expect(() => compileRightArmContract(missing), `L9 missing ${key}`).toThrow(
        new RegExp(`L9\\.${key}`),
      );
      const replaced = finalV2();
      layer(replaced, "L9")[key] = value;
      expect(() => compileRightArmContract(replaced), `L9 replaced ${key}`).toThrow(
        new RegExp(`L9\\.${key}`),
      );
    }
  });

  it("CANDIDATE-U-LGTRANS-006: keeps L3-L12 pair and accepts the legacy G11 L12 exception once", () => {
    const result = compileRightArmContract(finalV2());
    expect(result.obligations.find((entry) => entry.layer === "L12")?.pairLayers).toEqual(["L3"]);
    expect(result.pairExceptions.map((entry) => [entry.layer, entry.allowedPairLayers])).toEqual([
      ["L12", ["L1", "L3", "L4", "L5", "L6", "L7"]],
      ["L13", ["L12"]],
    ]);
    const v1Result = compileRightArmContract(v1());
    expect(v1Result.pairExceptions.map((entry) => entry.layer)).toEqual(["L11", "L13"]);
    expect(v1Result.obligations.every((entry) => !("legacyObligations" in entry))).toBe(true);
    expect(v1Result.obligations.every((entry) => !("defectRouting" in entry))).toBe(true);
  });

  it("CANDIDATE-U-LGTRANS-006: rejects a dropped L3-L12 pair, a narrowed exception, or a leftover L11 exception", () => {
    const cases: Array<[string, (contract: Contract) => void]> = [
      [
        "L12 pair",
        (c) =>
          Object.assign(layer(c, "L12"), { pair_layers: ["L1", "L3", "L4", "L5", "L6", "L7"] }),
      ],
      ["L3 reciprocal", (c) => Object.assign(layer(c, "L3"), { pair_layers: ["L4"] })],
      [
        "L12 exception",
        (c) => {
          const exception = c.forward_workflow.pair_reciprocity_exception_contracts[0] as Layer;
          exception.allowed_pair_layers = ["L3"];
        },
      ],
      [
        "L11 exception kept",
        (c) => {
          c.forward_workflow.pair_reciprocity_exceptions = ["L11", "L12", "L13"];
          c.forward_workflow.pair_reciprocity_exception_contracts.unshift(
            v1().forward_workflow.pair_reciprocity_exception_contracts[0] as Layer,
          );
        },
      ],
      [
        "declared list drift",
        (c) => Object.assign(c.forward_workflow, { pair_reciprocity_exceptions: ["L11", "L13"] }),
      ],
    ];
    for (const [label, mutate] of cases) {
      const contract = finalV2();
      mutate(contract);
      expect(() => compileRightArmContract(contract), label).toThrow();
    }
  });

  it("CANDIDATE-U-LGTRANS-007: v1 keeps docs/ only while v2 path-only accepts table-derived dev/docs/", () => {
    const frozenV1 = v1();
    const frozenResult = compileRightArmContract(frozenV1);
    expect(frozenResult.contractRevision).toBe("ut-tdd.vmodel-contract/v1");
    expect(
      frozenResult.obligations.every((entry) => entry.governanceArtifact.startsWith("docs/")),
    ).toBe(true);

    const moved = pathOnlyV2();
    const asV1 = pathOnlyV2();
    asV1.schema_version = "ut-tdd.vmodel-contract/v1";
    expect(() => compileRightArmContract(asV1)).toThrow(
      "L8.governance_artifact must be a normalized repository path under docs/",
    );
    const result = compileRightArmContract(moved);
    expect(result.contractRevision).toBe(VMODEL_CONTRACT_SCHEMA_V2);
    expect(
      Object.fromEntries(
        result.obligations.map((entry) => [entry.layer, entry.governanceArtifact]),
      ),
    ).toMatchObject({
      ...R2_MOVES,
      L11: logicalDocPath("dev/docs/process/evidence/g11-uat-review-design.md"),
      L13: logicalDocPath("dev/docs/process/evidence/g13-post-deploy-verification-design.md"),
    });
    expect(result.pairExceptions.map((entry) => entry.layer)).toEqual(["L11", "L13"]);
  });

  it("CANDIDATE-U-LGTRANS-007: v2 rejects traversal, backslash and unallowed roots", () => {
    for (const path of [
      "dev/docs/../src/x.md",
      "docs/./x.md",
      "dev\\docs\\x.md",
      "dev/src/x.md",
      "/docs/x.md",
      "dev/docs//x.md",
      "src/docs/x.md",
    ]) {
      for (const build of [pathOnlyV2, finalV2]) {
        const contract = build();
        layer(contract, "L10").governance_artifact = path;
        expect(() => compileRightArmContract(contract), `${build.name} ${path}`).toThrow(
          /under docs\/ or dev\/docs\//,
        );
      }
    }
  });

  it("CANDIDATE-U-LGTRANS-007: v2 does not mix path-only and final layer topologies", () => {
    const l8OnPathOnly = pathOnlyV2();
    layer(l8OnPathOnly, "L8").role = "l8_discrepancy_gate";
    expect(() => compileRightArmContract(l8OnPathOnly)).toThrow(
      /L8\.role expected=integration_verification/,
    );
    const legacyOnPathOnly = pathOnlyV2();
    layer(legacyOnPathOnly, "L12").legacy_obligations = [g11Of(finalV2())];
    expect(() => compileRightArmContract(legacyOnPathOnly)).toThrow(/only on final L12/);
    const oldL10OnFinal = finalV2();
    moveFields(layer(pathOnlyV2(), "L10"), layer(oldL10OnFinal, "L10"));
    expect(() => compileRightArmContract(oldL10OnFinal)).toThrow(
      /L10\.role expected=system_verification/,
    );
    const legacyOnL11 = finalV2();
    layer(legacyOnL11, "L11").legacy_obligations = [];
    expect(() => compileRightArmContract(legacyOnL11)).toThrow(/only on final L12/);
  });

  it("CANDIDATE-U-LGTRANS-007: the v2 memory copy reaches the compiler through the loader sourceText", () => {
    const moved = pathOnlyV2();
    const result = loadCompiledRightArmRegistry(SNAPSHOT_ROOT, YAML.stringify(moved));
    expect(result.contractRevision).toBe(VMODEL_CONTRACT_SCHEMA_V2);
    expect(result.obligations.find((entry) => entry.layer === "L8")?.governanceArtifact).toBe(
      R2_MOVES.L8,
    );
    expect(loadCompiledRightArmRegistry(SNAPSHOT_ROOT).contractRevision).toBe(
      movedTestLayout() ? VMODEL_CONTRACT_SCHEMA_V2 : "ut-tdd.vmodel-contract/v1",
    );
  });
});
