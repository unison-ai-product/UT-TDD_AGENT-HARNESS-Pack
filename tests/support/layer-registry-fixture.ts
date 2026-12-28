import { importRepoModule } from "./repo-layout.ts";
// L7: dev/docs/test-design/harness/L7-unit/L7-vmodel-layer-registry-test-design.md (#2338) の fixture `lrg-ok`。
export interface RegistryLayer {
  layer: string;
  name: string;
  v31_layers: string[];
  pairs: string[];
}
export interface LayerRegistryDoc {
  schema_version: string;
  freeze_ref: string;
  layers: RegistryLayer[];
  left_arm_pairs: { layer: string; pairs: string[] }[];
  retired_layers: {
    v31_layer: string;
    name: string;
    split_into: { layer: string; review_gate: string }[];
  }[];
}
export interface ContractDoc {
  layers: { layer: string; gate: string; pair_layers: string[] }[];
}
export interface LrgInput {
  registry: LayerRegistryDoc;
  contract: ContractDoc;
}

const RIGHT: [string, string, string[], string[]][] = [
  ["L7", "単体テスト", ["L7"], []],
  ["L8", "仕様書作成 (as-built)", [], ["L4", "L5", "L6"]],
  ["L9", "結合テスト", ["L8"], ["L5"]],
  ["L10", "システムテスト", ["L9"], ["L4"]],
  ["L11", "UX 検証", ["L10"], []],
  ["L12", "受入 (UAT を含む)", ["L11", "L12"], []],
  ["L13", "デプロイ後検証", ["L13"], []],
  ["L14", "運用検証", ["L14"], []],
];
const SPLIT = ["L1", "L3", "L4", "L5", "L6", "L7"];

export function lrgOk(): LrgInput {
  const contractLayers = Array.from({ length: 15 }, (_, n) => ({
    layer: `L${n}`,
    gate: n === 0 ? "G0.5" : `G${n}`,
    pair_layers: n === 11 ? [...SPLIT] : [],
  }));
  return {
    registry: {
      schema_version: "ut-tdd.vmodel-layer-registry/v1",
      freeze_ref: "#1791",
      layers: RIGHT.map(([layer, name, v31_layers, pairs]) => ({ layer, name, v31_layers, pairs })),
      left_arm_pairs: [
        { layer: "L4", pairs: ["L10", "L8"] },
        { layer: "L5", pairs: ["L9", "L8"] },
        { layer: "L6", pairs: ["L8"] },
      ],
      retired_layers: [
        {
          v31_layer: "L11",
          name: "総合レビュー", // v3.1 の層名 (retired_layers)
          split_into: SPLIT.map((layer) => ({ layer, review_gate: `G${layer.slice(1)}` })),
        },
      ],
    },
    contract: { layers: contractLayers },
  };
}

export function right(input: LrgInput, layer: string): RegistryLayer {
  const found = input.registry.layers.find((row) => row.layer === layer);
  if (!found) throw new Error(`fixture layer missing: ${layer}`);
  return found;
}

export async function requireLayerRegistryModule(): Promise<{
  checkLayerRegistry: (input: { registry: unknown; contract: unknown }) => {
    ok: boolean;
    findings: string[];
  };
}> {
  return (await importRepoModule("src/vmodel-contract/application/layer-registry.ts")) as never;
}

export async function requireLayerRegistryLoader(): Promise<{
  loadLayerRegistryInputs: (repoRoot: string) => { registry: unknown; contract: unknown };
}> {
  return (await importRepoModule("src/vmodel-contract/adapters/layer-registry-loader.ts")) as never;
}

export async function requireLayerRegistryDoctor(): Promise<{
  checkLayerRegistryDoctor: (repoRoot: string) => { messages: string[]; ok: boolean };
}> {
  const mod = (await importRepoModule("src/doctor/process-quality.ts")) as Record<string, unknown>;
  if (typeof mod.checkLayerRegistryDoctor !== "function") {
    throw new Error("checkLayerRegistryDoctor is not exported yet");
  }
  return mod as never;
}
