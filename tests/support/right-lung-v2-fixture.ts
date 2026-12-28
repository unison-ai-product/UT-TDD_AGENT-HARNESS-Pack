import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import YAML from "yaml";
import { logicalName } from "../../src/shared/logical-scan.ts";

type Entry = Record<string, unknown>;
export type RightLungContract = {
  schema_version: string;
  layers: Entry[];
  forward_workflow: {
    pair_reciprocity_exceptions: string[];
    pair_reciprocity_exception_contracts: Entry[];
  };
};

const CONTRACT_PATH = "dev/docs/process/vmodel-contract.yaml";
export const REGISTRY_PATH = "dev/docs/process/vmodel-layer-registry.yaml";
// 切替後の正本は v2 になるので、v1 の入力は写しから読む。
const V1_CONTRACT_PATH = "dev/tests/fixtures/vmodel-contract-v1.yaml";
const MOVED_FIELDS = [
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

export const DSR_PATH =
  "dev/docs/test-design/harness/L7-unit/L7-l8-discrepancy-register-test-design.md";

export function layerOf(contract: RightLungContract, id: string): Entry {
  const found = contract.layers.find((entry) => entry.layer === id);
  if (!found) throw new Error(`fixture layer ${id} missing`);
  return found;
}

export function v1Contract(): RightLungContract {
  const contract: RightLungContract = YAML.parse(
    readFileSync(resolve(process.cwd(), V1_CONTRACT_PATH), "utf8"),
  );
  // v1 の契約は論理名の docs/ だけを受ける。移動後の名前で書かれていても戻す。
  for (const layer of contract.layers) {
    if (layer.governance_artifact)
      layer.governance_artifact = logicalName(String(layer.governance_artifact));
  }
  return contract;
}

/** 正本の v1 契約を、v2 の最終構成 (layer-gate-transition.md §3) にメモリ上で組み替える。 */
export function finalV2Contract(): RightLungContract {
  const old = v1Contract();
  const contract = v1Contract();
  contract.schema_version = "ut-tdd.vmodel-contract/v2";
  for (const [from, to] of [
    ["L8", "L9"],
    ["L9", "L10"],
    ["L10", "L11"],
  ] as const) {
    for (const key of MOVED_FIELDS) layerOf(contract, to)[key] = layerOf(old, from)[key];
  }
  Object.assign(layerOf(contract, "L8"), {
    role: "l8_discrepancy_gate",
    pair_layers: ["L4", "L5", "L6"],
    required_artifacts: ["discrepancy_register"],
    evidence_families: ["DISCREPANCY"],
    exit_criteria: "l8_discrepancy_register_ok",
    defect_routing: "fix_implementation_or_backfill_design_or_escalate_design_decision",
    approval_role: "TL/reviewer",
    verification_issue: "https://github.com/unison-ai-product/UT-TDD_AGENT-HARNESS/issues/2481",
    governance_artifact: DSR_PATH,
    case_id_prefix: "DSR-",
    evidence_manifest: ".ut-tdd/evidence/l8-discrepancy/engine-swap.json",
  });
  const g11 = layerOf(old, "L11");
  layerOf(contract, "L12").legacy_obligations = [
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
  const [first, second] = old.forward_workflow.pair_reciprocity_exception_contracts;
  contract.forward_workflow.pair_reciprocity_exceptions = ["L12", "L13"];
  contract.forward_workflow.pair_reciprocity_exception_contracts = [
    { ...first, layer: "L12" },
    second as Entry,
  ];
  return contract;
}

function governanceDocs(contract: RightLungContract): { gate: string; entry: Entry }[] {
  return contract.layers.flatMap((layer) => {
    const own = layer.governance_artifact ? [{ gate: String(layer.gate), entry: layer }] : [];
    const legacy = (layer.legacy_obligations ?? []) as Entry[];
    return [...own, ...legacy.map((entry) => ({ gate: String(entry.source_gate), entry }))];
  });
}

function docBody(gate: string, prefix: string): string {
  const markers = [
    "test_strategy",
    "test_plan",
    "test_conditions",
    "coverage_items",
    "test_procedures",
    "execution_evidence",
    "exit_criteria",
    "defect_routing",
    "verification_design",
  ].map((marker) => `${marker}: fixture`);
  return [`## ${gate}-WORKFLOW`, "", ...markers, "", `| ${prefix}X | fixture |`, ""].join("\n");
}

/**
 * 契約の全 governance 文書が現在の gate の節を持つ一時 repo を作る。
 * `gates` は文書の path ごとに節の gate 番号を差し替え、`omit` は文書を置かない。
 */
export function createRightLungRepo(
  contract: RightLungContract,
  options: { gates?: Record<string, string>; omit?: string } = {},
): { root: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "ut-tdd-rlg-v2-"));
  const write = (path: string, content: string): void => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content, "utf8");
  };
  // 本体の契約を模すので本体の印を置く (印が無いと導入先として扱われ、移動後の配置を読まない)。
  write("package.json", JSON.stringify({ utTdd: { artifactProfile: "source" } }));
  write(CONTRACT_PATH, YAML.stringify(contract));
  write(REGISTRY_PATH, readFileSync(resolve(process.cwd(), REGISTRY_PATH), "utf8"));
  for (const { gate, entry } of governanceDocs(contract)) {
    const path = String(entry.governance_artifact);
    if (path === options.omit) continue;
    write(path, docBody(options.gates?.[path] ?? gate, String(entry.case_id_prefix)));
  }
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}
