import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import YAML from "yaml";
import {
  type HMoveContractCheckInput,
  hMoveContractSourceText,
} from "../restructure/hmove-contract-input.ts";
import { resolveGateAssetOverride } from "../shared/dual-root-docs.ts";
import { LAYER_REGISTRY_PATH } from "../vmodel-contract/adapters/layer-registry-loader.ts";
import {
  loadCompiledRightArmRegistry,
  VMODEL_CONTRACT_PATH,
} from "../vmodel-contract/adapters/yaml-contract-loader.ts";
import type { CompiledVerificationObligation } from "../vmodel-contract/application/contract-compiler.ts";

export interface RightLungDocGovernanceDoc {
  layer: string;
  gate: string;
  idPrefix: string;
  path: string;
  content: string;
  /** 再編の直後だけ節に残る旧 gate の番号 (v2 の最終構成)。 */
  previousGate?: string;
}

export interface RightLungDocGovernanceInput {
  docs: RightLungDocGovernanceDoc[];
}

export interface RightLungDocGovernanceViolation {
  file: string;
  layer: string;
  gate: string;
  missing: string[];
}

export interface RightLungDocGovernanceResult {
  ok: boolean;
  checked: number;
  violations: RightLungDocGovernanceViolation[];
}

const REQUIRED_WORKFLOW_MARKERS = [
  "test_strategy",
  "test_plan",
  "test_conditions",
  "coverage_items",
  "test_procedures",
  "execution_evidence",
  "exit_criteria",
  "defect_routing",
  "verification_design",
] as const;

type RegistryRow = { layer: string; v31_layers: string[] };

function isRegistryRow(row: unknown): row is RegistryRow {
  const { layer, v31_layers } = (row ?? {}) as Partial<Record<keyof RegistryRow, unknown>>;
  return (
    typeof layer === "string" &&
    Array.isArray(v31_layers) &&
    v31_layers.every((value) => typeof value === "string")
  );
}

/** 形の崩れた registry は、旧番号を黙って外さずに読込失敗にする。 */
function registryRows(registry: unknown): RegistryRow[] {
  const layers = (registry as { layers?: unknown } | null)?.layers;
  if (!Array.isArray(layers) || layers.length === 0 || !layers.every(isRegistryRow))
    throw new Error("right_lung_layer_registry_invalid");
  return layers;
}

/** registry の `v31_layers` が 1 件で layer と違う行だけ、旧 gate の番号を返す。 */
function previousGates(repoRoot: string): Map<string, string> {
  const registry: unknown = YAML.parse(
    readFileSync(resolve(repoRoot, LAYER_REGISTRY_PATH), "utf8"),
  );
  return new Map(
    registryRows(registry).flatMap(({ layer, v31_layers }) => {
      const [previous, ...rest] = v31_layers;
      if (!previous || rest.length > 0 || previous === layer) return [];
      return [[layer, `G${previous.slice(1)}`] as const];
    }),
  );
}

function isDiscrepancyGate(entry: CompiledVerificationObligation): boolean {
  return (
    entry.requiredArtifacts.every((artifact) => artifact === "discrepancy_register") &&
    entry.evidenceFamilies.every((family) => family === "DISCREPANCY")
  );
}

function loadRightLungDocDefinitions(
  repoRoot: string,
  hMoveCheck?: HMoveContractCheckInput,
): Omit<RightLungDocGovernanceDoc, "content">[] {
  const { obligations } = loadCompiledRightArmRegistry(
    repoRoot,
    hMoveContractSourceText(hMoveCheck),
  );
  // legacy_obligations は v2 の最終構成だけに現れる (compiler が必須にする)。
  const legacy = obligations.flatMap((entry) => entry.legacyObligations ?? []);
  const final = legacy.length > 0;
  const previous = final ? previousGates(repoRoot) : new Map<string, string>();
  return [
    ...obligations
      .filter((entry) => !(final && isDiscrepancyGate(entry)))
      .map((entry) => ({
        layer: entry.layer,
        gate: entry.gate,
        previousGate: previous.get(entry.layer),
        idPrefix: entry.caseIdPrefix,
        path: entry.governanceArtifact,
      })),
    ...legacy.map((entry) => ({
      layer: entry.sourceLayer,
      gate: entry.sourceGate,
      idPrefix: entry.caseIdPrefix,
      path: entry.governanceArtifact,
    })),
  ];
}

export function canLoadRightLungDocGovernanceInput(
  repoRoot = process.cwd(),
  hMoveCheck?: HMoveContractCheckInput,
): boolean {
  const contractPath =
    hMoveCheck?.contractPath ?? resolveGateAssetOverride(repoRoot, VMODEL_CONTRACT_PATH);
  if (contractPath === null || !existsSync(resolve(repoRoot, contractPath))) return false;
  try {
    return loadRightLungDocDefinitions(repoRoot, hMoveCheck).every((doc) =>
      existsSync(resolve(repoRoot, doc.path)),
    );
  } catch {
    return false;
  }
}

export function loadRightLungDocGovernanceInput(
  repoRoot = process.cwd(),
  hMoveCheck?: HMoveContractCheckInput,
): RightLungDocGovernanceInput {
  const definitions = loadRightLungDocDefinitions(repoRoot, hMoveCheck);
  return {
    docs: definitions.map((doc) => ({
      ...doc,
      content: readFileSync(resolve(repoRoot, doc.path), "utf8"),
    })),
  };
}

function hasWorkflowHeading(content: string, gate: string): boolean {
  const marker = `${gate}-WORKFLOW`.replace("-", "\\-");
  return new RegExp(`^#{1,6}\\s+.*\\b${marker}\\b.*$`, "m").test(content);
}

function missingMarkers(doc: RightLungDocGovernanceDoc): string[] {
  const gates = doc.previousGate ? [doc.gate, doc.previousGate] : [doc.gate];
  const markerMissing = gates.some((gate) => hasWorkflowHeading(doc.content, gate))
    ? []
    : [`${doc.gate}-WORKFLOW`];
  for (const marker of REQUIRED_WORKFLOW_MARKERS) {
    const fieldPattern = new RegExp(
      `^(?:${marker}:\\s*\\S|\\|\\s*\`?${marker}\`?\\s*\\|\\s*\\S)`,
      "m",
    );
    if (!fieldPattern.test(doc.content)) markerMissing.push(marker);
  }
  const idPattern = new RegExp(`^\\|[^\\n]*\\b${doc.idPrefix.replace("-", "\\-")}[A-Z0-9]`, "m");
  if (!idPattern.test(doc.content)) {
    markerMissing.push(`test_case_id_family:${doc.idPrefix}`);
  }
  return markerMissing;
}

export function analyzeRightLungDocGovernance(
  input: RightLungDocGovernanceInput,
): RightLungDocGovernanceResult {
  const violations = input.docs
    .map((doc) => ({
      file: doc.path,
      layer: doc.layer,
      gate: doc.gate,
      missing: missingMarkers(doc),
    }))
    .filter((violation) => violation.missing.length > 0);

  return {
    ok: violations.length === 0,
    checked: input.docs.length,
    violations,
  };
}

export function rightLungDocGovernanceMessages(result: RightLungDocGovernanceResult): string[] {
  if (result.ok) {
    return [`right-lung-doc-governance - OK (checked=${result.checked}, workflow markers=10)`];
  }
  return [
    `right-lung-doc-governance - violation: ${result.violations
      .map((v) => `${v.file}:${v.gate}:missing=${v.missing.join("|")}`)
      .join("; ")}`,
  ];
}
