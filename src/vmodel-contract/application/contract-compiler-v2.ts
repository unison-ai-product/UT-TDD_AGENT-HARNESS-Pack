// schema v2 の契約 compiler (layer-gate-transition.md §2-§3)。
// path-only 旧 topology (H_move の検査4の一時 copy) と、層番号切替後の最終 topology を別段階として検査する。
import {
  assertExceptionLayers,
  assertLayerTopology,
  assertRepoPath,
  assertUniqueReferences,
  type CompiledLegacyObligation,
  type CompiledRightArmRegistry,
  type CompiledVerificationObligation,
  compilePairExceptions,
  compileRightArmObligations,
  contractLayers,
  exceptionContractValues,
  finalizeRegistry,
  findLayer,
  type PairExceptionCheck,
  RIGHT_ARM_LAYERS,
  record,
  requiredCaseIdPrefix,
  requiredIssueUrl,
  requiredString,
  strictPairException,
  stringArray,
  type UnknownRecord,
} from "./contract-compiler-core.ts";

export const VMODEL_CONTRACT_SCHEMA_V2 = "ut-tdd.vmodel-contract/v2";

type V2Stage = "path_only" | "final";

const STAGE_EXCEPTION_LAYERS: Record<V2Stage, readonly string[]> = {
  path_only: ["L11", "L13"],
  final: ["L12", "L13"],
};

// 各 stage の右腕 role。path-only は v3.1 の層をそのまま保ち、最終は FR-066 の v31_layers bridge に従う。
const STAGE_ROLES: Record<V2Stage, Record<(typeof RIGHT_ARM_LAYERS)[number], string>> = {
  path_only: {
    L8: "integration_verification",
    L9: "system_verification",
    L10: "ux_validation",
    L11: "trace_and_uat_review",
    L12: "deploy_and_acceptance",
    L13: "production_observation",
    L14: "operational_and_value_verification",
  },
  final: {
    L8: "l8_discrepancy_gate",
    L9: "integration_verification",
    L10: "system_verification",
    L11: "ux_validation",
    L12: "deploy_and_acceptance",
    L13: "production_observation",
    L14: "operational_and_value_verification",
  },
};

const NEW_L8_PAIR_LAYERS = ["L4", "L5", "L6"];
const L12_PAIR_LAYERS = ["L3"];
/** 旧 G11 由来の cross-layer exception の範囲。L12 の formal pair_layers とは別の概念。 */
const LEGACY_G11_PAIR_LAYERS = ["L1", "L3", "L4", "L5", "L6", "L7"];
const G11_REQUIRED_ARTIFACTS = ["end_to_end_trace_review", "po_uat_decision"];
const G11_EVIDENCE_FAMILIES = ["TRACE", "UAT"];
const G12_REQUIRED_ARTIFACTS = ["deploy_receipt", "acceptance_results", "rollback_readiness"];
const G12_EVIDENCE_FAMILIES = ["AT", "DEPLOY"];
const L9_REQUIRED_ARTIFACTS = ["integration_manifest", "integration_results"];
const L9_EVIDENCE_FAMILIES = ["IT"];
const ISSUE_URL = "https://github.com/unison-ai-product/UT-TDD_AGENT-HARNESS/issues/";

// 層切替で欠落も上書きも許さない旧 gate の単一値 field (§3)。
// governance_artifact は move table の行で変わるため path 検査だけに留め、ここには置かない。
const G11_PRESERVED: Record<string, string> = {
  approval_role: "PO/TL",
  defect_routing: "reverse_to_owning_layer",
  verification_issue: `${ISSUE_URL}1582`,
  case_id_prefix: "UAT-",
  evidence_manifest: ".ut-tdd/evidence/g11-uat/engine-swap.json",
};
const G12_PRESERVED: Record<string, string> = {
  exit_criteria: "deployment_verified_and_all_mandatory_acceptance_cases_green",
  defect_routing: "rollback_or_reverse_to_L3_L7",
  approval_role: "PO/TL",
  verification_issue: `${ISSUE_URL}1583`,
  case_id_prefix: "AT-",
  evidence_manifest: ".ut-tdd/evidence/g12-acceptance/engine-swap.json",
};
/** 旧 L8/G8 integration の移し先である新 L9 (§3)。 */
const L9_PRESERVED: Record<string, string> = {
  exit_criteria: "mandatory_integration_cases_green_and_defects_routed",
  defect_routing: "reverse_to_L5_or_L6",
  approval_role: "QA/TL",
  verification_issue: `${ISSUE_URL}1579`,
  case_id_prefix: "IT-",
  evidence_manifest: ".ut-tdd/evidence/g8-integration/engine-swap.json",
};

/** 各 field が存在し、旧 gate の値のまま保たれていることを検査する。置換も欠落も拒否する。 */
function assertPreserved(
  source: UnknownRecord,
  expected: Record<string, string>,
  label: string,
): void {
  for (const [key, value] of Object.entries(expected)) {
    const actual = requiredString(source, key, label);
    if (actual !== value) {
      throw new Error(`${label}.${key} must stay ${value} actual=${actual}`);
    }
  }
}

/** v2 の path は正規 `docs/` と `dev/docs/` だけを許す。traversal・backslash・他 root は拒否する。 */
export function assertV2GovernancePath(value: string, label: string): void {
  const segments = value.split("/");
  const underAllowedRoot = value.startsWith("docs/") || value.startsWith("dev/docs/");
  if (
    !underAllowedRoot ||
    value.includes("\\") ||
    segments.some((segment) => segment === "" || segment === "." || segment === "..")
  ) {
    throw new Error(`${label} must be a normalized repository path under docs/ or dev/docs/`);
  }
}

function sameList(actual: readonly string[], expected: readonly string[]): boolean {
  return JSON.stringify(actual) === JSON.stringify(expected);
}

function assertIncludesAll(actual: string[], expected: string[], label: string): void {
  const missing = expected.filter((entry) => !actual.includes(entry));
  if (missing.length > 0) throw new Error(`${label} missing ${missing.join(",")}`);
}

/** stage は例外 contract の層集合から一意に決める。例外は各層ちょうど1件で、宣言一覧と一致させる。 */
function detectStage(contract: UnknownRecord): V2Stage {
  const exceptionLayers = exceptionContractValues(contract).map((value) =>
    requiredString(record(value, "pair exception"), "layer", "pair exception"),
  );
  const workflow = record(contract.forward_workflow, "V-model contract.forward_workflow");
  const declared = stringArray(workflow, "pair_reciprocity_exceptions", "forward_workflow");
  if (!sameList(declared, exceptionLayers)) {
    throw new Error(
      `forward_workflow.pair_reciprocity_exceptions must match exception contracts: ${declared.join(",")} != ${exceptionLayers.join(",")}`,
    );
  }
  const stage = (Object.keys(STAGE_EXCEPTION_LAYERS) as V2Stage[]).find((candidate) =>
    sameList(exceptionLayers, STAGE_EXCEPTION_LAYERS[candidate]),
  );
  if (!stage) {
    throw new Error(
      `V-model contract v2 pair exceptions must be L11,L13 (path-only) or L12,L13 (final): ${exceptionLayers.join(",")}`,
    );
  }
  return stage;
}

/** 右腕の全層 role を stage の topology と照合し、legacy_obligations を最終 L12 以外に置かせない。 */
function assertStageTopology(layers: unknown[], stage: V2Stage): void {
  for (const layerId of RIGHT_ARM_LAYERS) {
    const layer = record(findLayer(layers, layerId), layerId);
    const expected = STAGE_ROLES[stage][layerId];
    const actual = requiredString(layer, "role", layerId);
    if (actual !== expected) {
      throw new Error(`${layerId}.role expected=${expected} actual=${actual} (v2 ${stage})`);
    }
  }
  for (const value of layers) {
    const layer = record(value, "contract layer");
    if (!("legacy_obligations" in layer)) continue;
    if (stage !== "final" || layer.layer !== "L12") {
      throw new Error(`${String(layer.layer)}.legacy_obligations is allowed only on final L12`);
    }
  }
}

function compileLegacyG11(value: unknown): CompiledLegacyObligation {
  const label = "L12.legacy_obligations[G11]";
  const source = record(value, label);
  const sourceGate = requiredString(source, "source_gate", label);
  const sourceLayer = requiredString(source, "source_layer", label);
  if (sourceGate !== "G11" || sourceLayer !== "L11") {
    throw new Error(`${label} must be source_gate=G11 source_layer=L11`);
  }
  const requiredArtifacts = stringArray(source, "required_artifacts", label);
  const evidenceFamilies = stringArray(source, "evidence_families", label);
  assertIncludesAll(requiredArtifacts, G11_REQUIRED_ARTIFACTS, `${label}.required_artifacts`);
  assertIncludesAll(evidenceFamilies, G11_EVIDENCE_FAMILIES, `${label}.evidence_families`);
  assertPreserved(source, G11_PRESERVED, label);
  const governanceArtifact = requiredString(source, "governance_artifact", label);
  const evidenceManifest = requiredString(source, "evidence_manifest", label);
  assertV2GovernancePath(governanceArtifact, `${label}.governance_artifact`);
  assertRepoPath(evidenceManifest, `${label}.evidence_manifest`, ".ut-tdd/evidence/");
  return {
    sourceGate,
    sourceLayer,
    issueUrl: requiredIssueUrl(source, label),
    requiredArtifacts,
    evidenceFamilies,
    approvalRole: requiredString(source, "approval_role", label),
    defectRouting: requiredString(source, "defect_routing", label),
    governanceArtifact,
    caseIdPrefix: requiredCaseIdPrefix(source, label),
    evidenceManifest,
  };
}

/** 新 L8 は既存 discrepancy register gate を参照する。旧 integration を L8 に置かせない。 */
function assertFinalL8(layers: unknown[], l8: CompiledVerificationObligation): void {
  const source = record(findLayer(layers, "L8"), "L8");
  if (!sameList(l8.pairLayers, NEW_L8_PAIR_LAYERS)) {
    throw new Error(`L8.pair_layers must be ${NEW_L8_PAIR_LAYERS.join(",")}`);
  }
  assertIncludesAll(l8.requiredArtifacts, ["discrepancy_register"], "L8.required_artifacts");
  assertIncludesAll(l8.evidenceFamilies, ["DISCREPANCY"], "L8.evidence_families");
  if (requiredString(source, "exit_criteria", "L8") !== "l8_discrepancy_register_ok") {
    throw new Error("L8.exit_criteria must be l8_discrepancy_register_ok");
  }
  requiredString(source, "defect_routing", "L8");
  if (l8.approvalRole !== "TL/reviewer") throw new Error("L8.approval_role must be TL/reviewer");
}

/** 新 L12 は G12 top-level を保ったまま、旧 G11 をちょうど1件入れ子で持つ。 */
function compileFinalL12(
  layers: unknown[],
  l12: CompiledVerificationObligation,
): CompiledVerificationObligation {
  const source = record(findLayer(layers, "L12"), "L12");
  if (!sameList(l12.pairLayers, L12_PAIR_LAYERS)) {
    throw new Error(`L12.pair_layers must stay ${L12_PAIR_LAYERS.join(",")}`);
  }
  const l3Pairs = stringArray(record(findLayer(layers, "L3"), "L3"), "pair_layers", "L3");
  if (!l3Pairs.includes("L12")) throw new Error("L3.pair_layers must keep reciprocal L12");
  assertIncludesAll(l12.requiredArtifacts, G12_REQUIRED_ARTIFACTS, "L12.required_artifacts");
  assertIncludesAll(l12.evidenceFamilies, G12_EVIDENCE_FAMILIES, "L12.evidence_families");
  assertPreserved(source, G12_PRESERVED, "L12");
  const legacy = source.legacy_obligations;
  if (!Array.isArray(legacy) || legacy.length !== 1) {
    throw new Error("L12.legacy_obligations must hold exactly one G11 object");
  }
  const defectRouting = requiredString(source, "defect_routing", "L12");
  return { ...l12, defectRouting, legacyObligations: [compileLegacyG11(legacy[0])] };
}

/** 新 L9 は旧 L8/G8 integration の artifact・approval・provenance をそのまま持つ。 */
function assertFinalL9(layers: unknown[], l9: CompiledVerificationObligation): void {
  assertIncludesAll(l9.requiredArtifacts, L9_REQUIRED_ARTIFACTS, "L9.required_artifacts");
  assertIncludesAll(l9.evidenceFamilies, L9_EVIDENCE_FAMILIES, "L9.evidence_families");
  assertPreserved(record(findLayer(layers, "L9"), "L9"), L9_PRESERVED, "L9");
}

const finalPairException: PairExceptionCheck = (exception, declaredPairs) => {
  if (exception.layer !== "L12") return strictPairException(exception, declaredPairs);
  // L12 だけは旧 G11 由来の allowed set が L12 formal pair_layers と異なることを認める (§3)。
  if (!sameList(exception.allowedPairLayers, LEGACY_G11_PAIR_LAYERS)) {
    throw new Error("pair exception L12 allowed_pair_layers must be the legacy G11 set");
  }
};

export function compileRightArmContractV2(contract: UnknownRecord): CompiledRightArmRegistry {
  const layers = contractLayers(contract);
  assertLayerTopology(layers);
  const stage = detectStage(contract);
  assertStageTopology(layers, stage);
  let obligations = compileRightArmObligations(layers, assertV2GovernancePath);
  if (stage === "final") {
    assertFinalL8(layers, obligations[0] as CompiledVerificationObligation);
    assertFinalL9(layers, obligations[1] as CompiledVerificationObligation);
    obligations = obligations.map((entry) =>
      entry.layer === "L12" ? compileFinalL12(layers, entry) : entry,
    );
  }
  assertUniqueReferences(
    obligations.flatMap((entry) => [entry, ...(entry.legacyObligations ?? [])]),
  );
  const pairExceptions = compilePairExceptions(
    contract,
    layers,
    stage === "final" ? finalPairException : strictPairException,
  );
  assertExceptionLayers(pairExceptions, STAGE_EXCEPTION_LAYERS[stage]);
  return finalizeRegistry(contract, obligations, pairExceptions);
}
