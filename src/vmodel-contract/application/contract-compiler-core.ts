import { createHash } from "node:crypto";
import { parseIssueUrl } from "../../shared/issue-ref.ts";

export const RIGHT_ARM_LAYERS = ["L8", "L9", "L10", "L11", "L12", "L13", "L14"] as const;
export const VMODEL_LAYERS = [
  "L0",
  "L1",
  "L2",
  "L3",
  "L4",
  "L5",
  "L6",
  "L7",
  ...RIGHT_ARM_LAYERS,
] as const;

/** 旧 G11 を新 L12 に合流するとき、L12 entry に入れ子で残す証跡 (layer-gate-transition.md §3)。 */
export interface CompiledLegacyObligation {
  sourceGate: string;
  sourceLayer: string;
  issueUrl: string;
  requiredArtifacts: string[];
  evidenceFamilies: string[];
  approvalRole: string;
  defectRouting: string;
  governanceArtifact: string;
  caseIdPrefix: string;
  evidenceManifest: string;
}

export interface CompiledVerificationObligation {
  ruleId: string;
  issueUrl: string;
  layer: string;
  gate: string;
  pairLayers: string[];
  requiredArtifacts: string[];
  evidenceFamilies: string[];
  approvalRole: string;
  governanceArtifact: string;
  caseIdPrefix: string;
  evidenceManifest: string;
  /** schema v2 の最終 topology の L12 (G12 rollback routing) にだけ付く。v1 の出力にはこの key 自体を出さない。 */
  defectRouting?: string;
  /** schema v2 の最終 topology の L12 にだけ付く。v1 の出力にはこの key 自体を出さない。 */
  legacyObligations?: CompiledLegacyObligation[];
}

export interface CompiledRightArmRegistry {
  contractRevision: string;
  sourceHash: string;
  generatedHash: string;
  obligations: CompiledVerificationObligation[];
  pairExceptions: CompiledPairException[];
}

export interface CompiledPairException {
  layer: string;
  reason: string;
  allowedPairLayers: string[];
}

export type UnknownRecord = Record<string, unknown>;
export type PathCheck = (value: string, label: string) => void;
export type PairExceptionCheck = (
  exception: CompiledPairException,
  declaredPairs: string[],
) => void;

export function record(value: unknown, label: string): UnknownRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as UnknownRecord;
}

export function requiredString(source: UnknownRecord, key: string, label: string): string {
  const value = source[key];
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${label}.${key} must be a non-empty string`);
  }
  return value;
}

function sha256(value: string): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

export function stringArray(source: UnknownRecord, key: string, label: string): string[] {
  const value = source[key];
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    !value.every((entry) => typeof entry === "string" && entry)
  ) {
    throw new Error(`${label}.${key} must be a non-empty string array`);
  }
  return [...value];
}

export function assertRepoPath(
  value: string,
  label: string,
  prefix: "docs/" | ".ut-tdd/evidence/",
): void {
  const normalized = value.replaceAll("\\", "/");
  if (normalized !== value || !normalized.startsWith(prefix) || normalized.includes("..")) {
    throw new Error(`${label} must be a normalized repository path under ${prefix}`);
  }
}

/** schema v1 の governance_artifact 検査。`docs/` だけを許す (変更しない)。 */
export const assertV1GovernancePath: PathCheck = (value, label) =>
  assertRepoPath(value, label, "docs/");

export function requiredIssueUrl(source: UnknownRecord, label: string): string {
  const issueUrl = requiredString(source, "verification_issue", label);
  if (!parseIssueUrl(issueUrl)) {
    throw new Error(`${label}.verification_issue must be a canonical GitHub Issue URL`);
  }
  return issueUrl;
}

export function requiredCaseIdPrefix(source: UnknownRecord, label: string): string {
  const caseIdPrefix = requiredString(source, "case_id_prefix", label);
  if (!/^[A-Z]+-$/.test(caseIdPrefix)) {
    throw new Error(`${label}.case_id_prefix must match ^[A-Z]+-$`);
  }
  return caseIdPrefix;
}

function compileLayer(value: unknown, governancePath: PathCheck): CompiledVerificationObligation {
  const layer = record(value, "contract layer");
  const layerId = requiredString(layer, "layer", "contract layer");
  if (!RIGHT_ARM_LAYERS.includes(layerId as (typeof RIGHT_ARM_LAYERS)[number])) {
    throw new Error(`unsupported right-arm layer=${layerId}`);
  }
  const expectedGate = `G${layerId.slice(1)}`;
  const gate = requiredString(layer, "gate", layerId);
  if (gate !== expectedGate)
    throw new Error(`${layerId}.gate expected=${expectedGate} actual=${gate}`);
  const pairLayers = stringArray(layer, "pair_layers", layerId);
  const requiredArtifacts = stringArray(layer, "required_artifacts", layerId);
  const evidenceFamilies = stringArray(layer, "evidence_families", layerId);
  const approvalRole = requiredString(layer, "approval_role", layerId);
  const issueUrl = requiredIssueUrl(layer, layerId);
  const governanceArtifact = requiredString(layer, "governance_artifact", layerId);
  const evidenceManifest = requiredString(layer, "evidence_manifest", layerId);
  const caseIdPrefix = requiredString(layer, "case_id_prefix", layerId);
  governancePath(governanceArtifact, `${layerId}.governance_artifact`);
  assertRepoPath(evidenceManifest, `${layerId}.evidence_manifest`, ".ut-tdd/evidence/");
  if (!/^[A-Z]+-$/.test(caseIdPrefix)) {
    throw new Error(`${layerId}.case_id_prefix must match ^[A-Z]+-$`);
  }
  return {
    ruleId: `right-arm:${layerId}:${gate}`,
    issueUrl,
    layer: layerId,
    gate,
    pairLayers,
    requiredArtifacts,
    evidenceFamilies,
    approvalRole,
    governanceArtifact,
    caseIdPrefix,
    evidenceManifest,
  };
}

export function contractLayers(contract: UnknownRecord): unknown[] {
  const layers = contract.layers;
  if (!Array.isArray(layers)) throw new Error("V-model contract.layers must be an array");
  return layers;
}

export function findLayer(layers: unknown[], layerId: string): UnknownRecord | undefined {
  const found = layers.find((value) => record(value, "contract layer").layer === layerId);
  return found === undefined ? undefined : record(found, layerId);
}

/** L0-L14 が各1件で、各層の gate が既定の ID であることを検査する。 */
export function assertLayerTopology(layers: unknown[]): void {
  const declaredLayers = layers.map((value) =>
    requiredString(record(value, "contract layer"), "layer", "contract layer"),
  );
  if (
    declaredLayers.length !== VMODEL_LAYERS.length ||
    VMODEL_LAYERS.some((layer) => declaredLayers.filter((value) => value === layer).length !== 1)
  ) {
    throw new Error(`V-model layers must define L0-L14 exactly once: ${declaredLayers.join(",")}`);
  }
  for (const layerId of VMODEL_LAYERS) {
    const layer = record(findLayer(layers, layerId), layerId);
    const expectedGate = layerId === "L0" ? "G0.5" : `G${layerId.slice(1)}`;
    const gate = requiredString(layer, "gate", layerId);
    if (gate !== expectedGate) {
      throw new Error(`${layerId}.gate expected=${expectedGate} actual=${gate}`);
    }
  }
}

export function compileRightArmObligations(
  layers: unknown[],
  governancePath: PathCheck,
): CompiledVerificationObligation[] {
  const rightArm = layers
    .filter((value) => {
      const candidate = record(value, "contract layer");
      return RIGHT_ARM_LAYERS.includes(
        String(candidate.layer ?? "") as (typeof RIGHT_ARM_LAYERS)[number],
      );
    })
    .map((value) => compileLayer(value, governancePath));
  const actualLayers = rightArm.map((entry) => entry.layer);
  if (
    actualLayers.length !== RIGHT_ARM_LAYERS.length ||
    RIGHT_ARM_LAYERS.some((layer) => actualLayers.filter((value) => value === layer).length !== 1)
  ) {
    throw new Error(`right-arm layers must be exactly once: ${actualLayers.join(",")}`);
  }
  return RIGHT_ARM_LAYERS.map(
    (layer) => rightArm.find((entry) => entry.layer === layer) as CompiledVerificationObligation,
  );
}

export function assertUniqueReferences(
  entries: Array<
    Pick<CompiledVerificationObligation, "issueUrl" | "governanceArtifact" | "evidenceManifest">
  >,
): void {
  for (const key of ["issueUrl", "governanceArtifact", "evidenceManifest"] as const) {
    const values = entries.map((entry) => entry[key]);
    if (new Set(values).size !== values.length) throw new Error(`duplicate right-arm ${key}`);
  }
}

export function exceptionContractValues(contract: UnknownRecord): unknown[] {
  const workflow = record(contract.forward_workflow, "V-model contract.forward_workflow");
  const exceptionValues = workflow.pair_reciprocity_exception_contracts;
  if (!Array.isArray(exceptionValues)) {
    throw new Error("pair_reciprocity_exception_contracts must be an array");
  }
  return exceptionValues;
}

export function compilePairExceptions(
  contract: UnknownRecord,
  layers: unknown[],
  check: PairExceptionCheck,
): CompiledPairException[] {
  return exceptionContractValues(contract).map((value) => {
    const exception = record(value, "pair exception");
    const layer = requiredString(exception, "layer", "pair exception");
    const reason = requiredString(exception, "reason", `pair exception ${layer}`);
    const allowedPairLayers = stringArray(
      exception,
      "allowed_pair_layers",
      `pair exception ${layer}`,
    );
    const layerSource = findLayer(layers, layer);
    if (!layerSource) throw new Error(`pair exception references unknown layer=${layer}`);
    const declaredPairs = stringArray(layerSource, "pair_layers", layer);
    const compiled = { layer, reason, allowedPairLayers };
    check(compiled, declaredPairs);
    return compiled;
  });
}

/** exception の allowed set が層の pair_layers と完全一致することを求める (v1 の厳密一致)。 */
export const strictPairException: PairExceptionCheck = (exception, declaredPairs) => {
  if (JSON.stringify(exception.allowedPairLayers) !== JSON.stringify(declaredPairs)) {
    throw new Error(`pair exception ${exception.layer} allowed_pair_layers drift`);
  }
};

export function assertExceptionLayers(
  pairExceptions: CompiledPairException[],
  expected: readonly string[],
): void {
  if (
    pairExceptions.length !== expected.length ||
    expected.some(
      (layer) => pairExceptions.filter((exception) => exception.layer === layer).length !== 1,
    )
  ) {
    throw new Error(`pair exception contracts must define ${expected.join(" and ")} exactly once`);
  }
}

export function finalizeRegistry(
  contract: UnknownRecord,
  obligations: CompiledVerificationObligation[],
  pairExceptions: CompiledPairException[],
): CompiledRightArmRegistry {
  const contractRevision = requiredString(contract, "schema_version", "V-model contract");
  const sourcePayload = JSON.stringify(contract);
  const generatedPayload = JSON.stringify({ contractRevision, obligations, pairExceptions });
  return {
    contractRevision,
    sourceHash: sha256(sourcePayload),
    generatedHash: sha256(generatedPayload),
    obligations,
    pairExceptions,
  };
}
