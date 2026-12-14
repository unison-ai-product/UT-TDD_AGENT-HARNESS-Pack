// L6: docs/design/harness/L6-function-design/vmodel-layer-registry.md (#2338, UTV4-FR-066 / AC-079)。
// v4 の層の registry と v3.1 の契約を突き合わせる純関数。file を読まず、入力を書き換えない。

export interface LayerRegistryResult {
  ok: boolean;
  findings: string[];
}

const SCHEMA_VERSION = "ut-tdd.vmodel-layer-registry/v1";
const LAYER_PATTERN = /^L\d+$/;
const GENERAL_REVIEW = "総合レビュー";

// 右腕の期待値 (FR-066 の順、凍結表 #1791)。
const EXPECTED: { layer: string; name: string; v31: string[] }[] = [
  { layer: "L7", name: "単体テスト", v31: ["L7"] },
  { layer: "L8", name: "仕様書作成 (as-built)", v31: [] },
  { layer: "L9", name: "結合テスト", v31: ["L8"] },
  { layer: "L10", name: "システムテスト", v31: ["L9"] },
  { layer: "L11", name: "UX 検証", v31: ["L10"] },
  { layer: "L12", name: "受入 (UAT を含む)", v31: ["L11", "L12"] },
  { layer: "L13", name: "デプロイ後検証", v31: ["L13"] },
  { layer: "L14", name: "運用検証", v31: ["L14"] },
];
// 凍結した対だけ (L5-L9、L4-L10、L8 と L4〜L6)。
const FROZEN_PAIRS = ["L4-L10", "L4-L8", "L5-L8", "L5-L9", "L6-L8"];

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const isLayerId = (v: unknown): v is string => typeof v === "string" && LAYER_PATTERN.test(v);
const num = (layer: string): number => Number(layer.slice(1));

function pairKey(a: string, b: string): string {
  return num(a) <= num(b) ? `${a}-${b}` : `${b}-${a}`;
}

function exactKeys(value: Rec, keys: string[], path: string): string[] {
  const errors: string[] = [];
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) errors.push(`lr.schema_invalid:${path}.${key} unknown key`);
  }
  for (const key of keys) {
    if (!(key in value)) errors.push(`lr.schema_invalid:${path}.${key} required`);
  }
  return errors;
}

function layerList(value: unknown, path: string, errors: string[]): string[] {
  if (!Array.isArray(value) || !value.every(isLayerId)) {
    errors.push(`lr.schema_invalid:${path} must be an array of layer ids`);
    return [];
  }
  return value as string[];
}

interface Row {
  layer: string;
  name: string;
  v31: string[];
  pairs: string[];
}
interface Parsed {
  rows: Row[];
  left: { layer: string; pairs: string[] }[];
  retired: { v31Layer: string; split: { layer: string; gate: string }[] }[];
  contractGates: Map<string, string>;
  contractL11Pairs: string[];
}

function parse(registry: unknown, contract: unknown, errors: string[]): Parsed {
  const out: Parsed = {
    rows: [],
    left: [],
    retired: [],
    contractGates: new Map(),
    contractL11Pairs: [],
  };
  if (!isRec(registry)) {
    errors.push("lr.schema_invalid:registry must be a mapping");
  } else {
    errors.push(
      ...exactKeys(
        registry,
        ["schema_version", "freeze_ref", "layers", "left_arm_pairs", "retired_layers"],
        "registry",
      ),
    );
    if ("schema_version" in registry && registry.schema_version !== SCHEMA_VERSION) {
      errors.push(`lr.schema_invalid:registry.schema_version expected ${SCHEMA_VERSION}`);
    }
    if ("freeze_ref" in registry && typeof registry.freeze_ref !== "string") {
      errors.push("lr.schema_invalid:registry.freeze_ref must be a string");
    }
    for (const [key, shape] of [
      ["layers", 0],
      ["left_arm_pairs", 1],
      ["retired_layers", 2],
    ] as const) {
      if (!(key in registry)) continue;
      const list = registry[key];
      if (!Array.isArray(list)) {
        errors.push(`lr.schema_invalid:registry.${key} must be an array`);
        continue;
      }
      list.forEach((item, idx) => {
        const path = `registry.${key}[${idx}]`;
        if (!isRec(item)) {
          errors.push(`lr.schema_invalid:${path} must be a mapping`);
          return;
        }
        if (shape === 0) {
          errors.push(...exactKeys(item, ["layer", "name", "v31_layers", "pairs"], path));
          if ("layer" in item && !isLayerId(item.layer))
            errors.push(`lr.schema_invalid:${path}.layer must be a layer id`);
          if ("name" in item && typeof item.name !== "string")
            errors.push(`lr.schema_invalid:${path}.name must be a string`);
          const v31 =
            "v31_layers" in item ? layerList(item.v31_layers, `${path}.v31_layers`, errors) : [];
          const pairs = "pairs" in item ? layerList(item.pairs, `${path}.pairs`, errors) : [];
          out.rows.push({ layer: String(item.layer), name: String(item.name), v31, pairs });
        } else if (shape === 1) {
          errors.push(...exactKeys(item, ["layer", "pairs"], path));
          if ("layer" in item && !isLayerId(item.layer))
            errors.push(`lr.schema_invalid:${path}.layer must be a layer id`);
          const pairs = "pairs" in item ? layerList(item.pairs, `${path}.pairs`, errors) : [];
          out.left.push({ layer: String(item.layer), pairs });
        } else {
          errors.push(...exactKeys(item, ["v31_layer", "name", "split_into"], path));
          if ("v31_layer" in item && !isLayerId(item.v31_layer))
            errors.push(`lr.schema_invalid:${path}.v31_layer must be a layer id`);
          if ("name" in item && typeof item.name !== "string")
            errors.push(`lr.schema_invalid:${path}.name must be a string`);
          const split: { layer: string; gate: string }[] = [];
          if (!Array.isArray(item.split_into)) {
            errors.push(`lr.schema_invalid:${path}.split_into must be an array`);
          } else {
            item.split_into.forEach((s, j) => {
              const sp = `${path}.split_into[${j}]`;
              if (!isRec(s)) {
                errors.push(`lr.schema_invalid:${sp} must be a mapping`);
                return;
              }
              errors.push(...exactKeys(s, ["layer", "review_gate"], sp));
              if ("layer" in s && !isLayerId(s.layer))
                errors.push(`lr.schema_invalid:${sp}.layer must be a layer id`);
              if ("review_gate" in s && typeof s.review_gate !== "string")
                errors.push(`lr.schema_invalid:${sp}.review_gate must be a string`);
              split.push({ layer: String(s.layer), gate: String(s.review_gate) });
            });
          }
          out.retired.push({ v31Layer: String(item.v31_layer), split });
        }
      });
    }
  }

  const contractLayers = isRec(contract) && Array.isArray(contract.layers) ? contract.layers : null;
  if (!contractLayers) {
    errors.push("lr.schema_invalid:contract.layers must be an array");
  } else {
    contractLayers.forEach((item, idx) => {
      if (!isRec(item) || !isLayerId(item.layer) || typeof item.gate !== "string") {
        errors.push(`lr.schema_invalid:contract.layers[${idx}] needs layer and gate`);
        return;
      }
      out.contractGates.set(item.layer, item.gate);
      if (item.layer === "L11") {
        out.contractL11Pairs = Array.isArray(item.pair_layers)
          ? item.pair_layers.filter(isLayerId)
          : [];
      }
    });
    if (!out.contractGates.has("L11"))
      errors.push("lr.schema_invalid:contract.layers L11 is required");
  }
  return out;
}

function pairSet(parsed: Parsed): { right: Set<string>; left: Set<string> } {
  const right = new Set<string>();
  const left = new Set<string>();
  for (const row of parsed.rows) for (const p of row.pairs) right.add(pairKey(p, row.layer));
  for (const row of parsed.left) for (const p of row.pairs) left.add(pairKey(p, row.layer));
  return { right, left };
}

export function checkLayerRegistry(input: {
  registry: unknown;
  contract: unknown;
}): LayerRegistryResult {
  const schemaErrors: string[] = [];
  const parsed = parse(input.registry, input.contract, schemaErrors);
  if (schemaErrors.length > 0) {
    return { ok: false, findings: [...new Set(schemaErrors)].sort() };
  }

  const findings = new Set<string>();
  const expectedIds = EXPECTED.map((e) => e.layer);

  // 層の集合と並び
  const counts = new Map<string, number>();
  for (const row of parsed.rows) counts.set(row.layer, (counts.get(row.layer) ?? 0) + 1);
  for (const id of expectedIds) {
    const n = counts.get(id) ?? 0;
    if (n === 0) findings.add(`lr.layer_missing:${id}`);
    if (n > 1) findings.add(`lr.duplicate_layer:${id}`);
  }
  for (const id of counts.keys()) {
    if (!expectedIds.includes(id)) findings.add(`lr.unknown_layer:${id}`);
  }
  const setIsExact =
    expectedIds.every((id) => counts.get(id) === 1) && counts.size === expectedIds.length;
  if (setIsExact && parsed.rows.some((row, i) => row.layer !== expectedIds[i])) {
    findings.add("lr.order_mismatch");
  }

  // 名称・v31 対応・契約との整合
  for (const row of parsed.rows) {
    const exp = EXPECTED.find((e) => e.layer === row.layer);
    if (row.name.includes(GENERAL_REVIEW)) findings.add(`lr.general_review_remains:${row.layer}`);
    if (!exp) continue;
    if (row.name !== exp.name) {
      findings.add(`lr.name_mismatch:${row.layer} actual=${row.name} expected=${exp.name}`);
    }
    if (row.v31.join(",") !== exp.v31.join(",")) {
      findings.add(
        `lr.v31_mapping_mismatch:${row.layer} actual=[${row.v31.join(",")}] expected=[${exp.v31.join(",")}]`,
      );
    }
    if (row.v31.some((l) => !parsed.contractGates.has(l))) {
      findings.add(
        `lr.contract_drift:${row.layer} v31_layers has a layer absent from vmodel-contract.yaml`,
      );
    }
  }

  // 対
  const { right, left } = pairSet(parsed);
  for (const key of FROZEN_PAIRS) {
    if (!right.has(key)) findings.add(`lr.pair_missing:${key}`);
  }
  for (const key of new Set([...right, ...left])) {
    if (!FROZEN_PAIRS.includes(key)) findings.add(`lr.pair_unexpected:${key}`);
    if (right.has(key) !== left.has(key)) findings.add(`lr.pair_not_reciprocal:${key}`);
  }

  // 総合レビューの分割
  const retired = parsed.retired.find((r) => r.v31Layer === "L11");
  if (!retired) {
    findings.add("lr.general_review_remains:L11 retired_layers has no v3.1 L11 record");
  } else {
    const splitLayers = new Set(retired.split.map((s) => s.layer));
    for (const layer of parsed.contractL11Pairs) {
      if (!splitLayers.has(layer)) findings.add(`lr.review_gate_missing:${layer}`);
    }
    for (const s of retired.split) {
      if (!parsed.contractL11Pairs.includes(s.layer)) {
        findings.add(`lr.review_gate_unknown:${s.layer}`);
      } else if (s.gate !== parsed.contractGates.get(s.layer)) {
        findings.add(
          `lr.review_gate_mismatch:${s.layer} actual=${s.gate} expected=${parsed.contractGates.get(s.layer)}`,
        );
      }
    }
  }

  const list = [...findings].sort();
  return { ok: list.length === 0, findings: list };
}
