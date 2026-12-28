export type Layer = Record<string, unknown>;
export type Contract = {
  schema_version: string;
  layers: Layer[];
  forward_workflow: {
    pair_reciprocity_exceptions: string[];
    pair_reciprocity_exception_contracts: Layer[];
  };
};

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import YAML from "yaml";
import { dualRootDirs } from "../../src/shared/dual-root-docs.ts";
import { logicalName } from "../../src/shared/logical-scan.ts";
import { headSnapshotRoot } from "./workspace-roots.ts";

export const movedDocPath = (path: string): string => dualRootDirs(path)[1];
export const logicalDocPath = (path: string): string => logicalName(path);

// production-r2 表で test-design 5件が移る先 (L6 §2 step 3 の測定値)。G11/G13 evidence 2件は据置。
export const R2_MOVES: Record<string, string> = {
  L8: movedDocPath("docs/test-design/harness/L9-integration/L9-integration-test-design.md"),
  L9: movedDocPath("docs/test-design/harness/L10-system/L10-system-test-design.md"),
  L10: movedDocPath("docs/test-design/harness/L11-ux/L11-ux-validation-test-design.md"),
  L12: movedDocPath("docs/test-design/harness/L12-acceptance/L12-acceptance-test-design.md"),
  L14: movedDocPath(
    "docs/test-design/harness/L14-operational/L14-vmodel-engine-swap-operational-test-design.md",
  ),
};

export function v1(): Contract {
  const root = headSnapshotRoot();
  const [oldFixture, movedFixture] = dualRootDirs("dev/tests/fixtures/vmodel-contract-v1.yaml");
  const oldPath = join(root, oldFixture);
  const movedPath = join(root, movedFixture);
  const oldExists = existsSync(oldPath);
  const movedExists = existsSync(movedPath);
  if (oldExists === movedExists)
    throw new Error("expected exactly one frozen v1 fixture placement in the HEAD snapshot");
  const path = movedExists ? movedPath : oldPath;
  const contract: unknown = YAML.parse(readFileSync(path, "utf8"));
  if (!contract || typeof contract !== "object") throw new Error("v1 source contract unavailable");
  return contract as Contract;
}

export function layer(contract: Contract, id: string): Layer {
  const found = contract.layers.find((entry) => entry.layer === id);
  if (!found) throw new Error(`fixture layer ${id} missing`);
  return found;
}

/** H_move の契約を表の r2 行だけで path 変換し、marker だけ v2 にした一時 copy。 */
export function pathOnlyV2(): Contract {
  const contract = v1();
  contract.schema_version = VMODEL_CONTRACT_SCHEMA_V2;
  for (const [id, to] of Object.entries(R2_MOVES)) layer(contract, id).governance_artifact = to;
  return contract;
}

export const RIGHT_ARM_FIELDS = [
  "role",
  "pair_layers",
  "required_artifacts",
  "evidence_families",
  "exit_criteria",
  "defect_routing",
  "approval_role",
  "verification_issue",
  "governance_artifact",
  "case_id_prefix",
  "evidence_manifest",
] as const;

export function moveFields(from: Layer, to: Layer): void {
  for (const key of RIGHT_ARM_FIELDS) to[key] = from[key];
}

/** FR-066 の mapping 後の最終 v2 topology (L6 §3)。 */
export function finalV2(): Contract {
  const old = pathOnlyV2();
  const contract = pathOnlyV2();
  moveFields(layer(old, "L8"), layer(contract, "L9"));
  moveFields(layer(old, "L9"), layer(contract, "L10"));
  moveFields(layer(old, "L10"), layer(contract, "L11"));
  Object.assign(layer(contract, "L8"), {
    role: "l8_discrepancy_gate",
    pair_layers: ["L4", "L5", "L6"],
    required_artifacts: ["discrepancy_register"],
    evidence_families: ["DISCREPANCY"],
    exit_criteria: "l8_discrepancy_register_ok",
    defect_routing: "fix_implementation_or_backfill_design_or_escalate_design_decision",
    approval_role: "TL/reviewer",
    verification_issue: "https://github.com/unison-ai-product/UT-TDD_AGENT-HARNESS/issues/2481",
    governance_artifact: movedDocPath(
      "docs/test-design/harness/L7-unit/L7-l8-discrepancy-register-test-design.md",
    ),
    case_id_prefix: "DSR-",
    evidence_manifest: ".ut-tdd/evidence/l8-discrepancy/engine-swap.json",
  });
  const g11 = layer(old, "L11");
  layer(contract, "L12").legacy_obligations = [
    {
      source_gate: "G11",
      source_layer: "L11",
      verification_issue: g11.verification_issue,
      governance_artifact: g11.governance_artifact,
      evidence_manifest: g11.evidence_manifest,
      case_id_prefix: g11.case_id_prefix,
      required_artifacts: g11.required_artifacts,
      evidence_families: g11.evidence_families,
      approval_role: g11.approval_role,
      defect_routing: g11.defect_routing,
    },
  ];
  const [l11Exception, l13Exception] = old.forward_workflow.pair_reciprocity_exception_contracts;
  contract.forward_workflow.pair_reciprocity_exceptions = ["L12", "L13"];
  contract.forward_workflow.pair_reciprocity_exception_contracts = [
    { ...l11Exception, layer: "L12" },
    l13Exception as Layer,
  ];
  return contract;
}

export function g11Of(contract: Contract): Layer {
  return (layer(contract, "L12").legacy_obligations as Layer[])[0] as Layer;
}

import { VMODEL_CONTRACT_SCHEMA_V2 } from "../../src/vmodel-contract/application/contract-compiler.ts";
