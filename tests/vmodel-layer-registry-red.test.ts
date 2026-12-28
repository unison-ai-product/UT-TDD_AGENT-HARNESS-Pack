import { describe, expect, it } from "vitest";
import { lrgOk, requireLayerRegistryModule, right } from "./support/layer-registry-fixture.ts";

// L7: dev/docs/test-design/harness/L7-unit/L7-vmodel-layer-registry-test-design.md (#2338)。
// 純関数の oracle (001〜019、021、022a)。未実装のため it。

async function run(mutate: (input: ReturnType<typeof lrgOk>) => void) {
  const { checkLayerRegistry } = await requireLayerRegistryModule();
  const input = lrgOk();
  mutate(input);
  return checkLayerRegistry(input);
}
const has = (findings: string[], code: string) =>
  expect(findings.some((f) => f === code || f.startsWith(`${code} `))).toBe(true);

type V2TestContract = {
  schema_version: string;
  layers: Array<{
    layer: string;
    pair_layers?: string[];
    legacy_obligations?: Array<{ source_gate?: string; source_layer?: string }>;
  }>;
  forward_workflow: {
    pair_reciprocity_exceptions?: string[];
    pair_reciprocity_exception_contracts: Array<{ layer: string; allowed_pair_layers: string[] }>;
  };
};

function v2Contract(input: ReturnType<typeof lrgOk>): V2TestContract {
  return input.contract as unknown as V2TestContract;
}

function v2Layer(input: ReturnType<typeof lrgOk>, layerId: string) {
  const layer = v2Contract(input).layers.find((entry) => entry.layer === layerId);
  if (!layer) throw new Error(`fixture layer missing: ${layerId}`);
  return layer;
}

function legacyG11(input: ReturnType<typeof lrgOk>) {
  const obligation = v2Layer(input, "L12").legacy_obligations?.[0];
  if (!obligation) throw new Error("fixture G11 legacy obligation missing");
  return obligation;
}

function l12Exception(input: ReturnType<typeof lrgOk>) {
  const exception = v2Contract(input).forward_workflow.pair_reciprocity_exception_contracts.find(
    (entry) => entry.layer === "L12",
  );
  if (!exception) throw new Error("fixture L12 exception missing");
  return exception;
}

function finalV2Input() {
  const input = lrgOk();
  const contract = v2Contract(input);
  contract.schema_version = "ut-tdd.vmodel-contract/v2";
  v2Layer(input, "L11").pair_layers = ["L2"];
  v2Layer(input, "L12").legacy_obligations = [{ source_gate: "G11", source_layer: "L11" }];
  contract.forward_workflow = {
    pair_reciprocity_exceptions: ["L12", "L13"],
    pair_reciprocity_exception_contracts: [
      { layer: "L12", allowed_pair_layers: ["L1", "L3", "L4", "L5", "L6", "L7"] },
      { layer: "L13", allowed_pair_layers: ["L13"] },
    ],
  };
  return input;
}

async function runInput(input: ReturnType<typeof lrgOk>) {
  const { checkLayerRegistry } = await requireLayerRegistryModule();
  return checkLayerRegistry(input);
}

describe("vmodel layer registry Red candidates (pure)", () => {
  it("U-LRG-001: lrg-ok passes with no findings", async () => {
    expect(await run(() => {})).toEqual({ ok: true, findings: [] });
  });

  it("U-LRG-002: swapped L8/L9 order", async () => {
    const r = await run((i) => {
      const l = i.registry.layers;
      [l[1], l[2]] = [l[2], l[1]];
    });
    has(r.findings, "lr.order_mismatch");
    expect(r.ok).toBe(false);
  });

  it("U-LRG-003: missing L13", async () => {
    const r = await run((i) => {
      i.registry.layers = i.registry.layers.filter((x) => x.layer !== "L13");
    });
    has(r.findings, "lr.layer_missing:L13");
  });

  it("U-LRG-004: duplicated L10", async () => {
    const r = await run((i) => {
      i.registry.layers.push({ ...right(i, "L10") });
    });
    has(r.findings, "lr.duplicate_layer:L10");
  });

  it("U-LRG-005: unknown L15", async () => {
    const r = await run((i) => {
      i.registry.layers.push({ layer: "L15", name: "x", v31_layers: [], pairs: [] });
    });
    has(r.findings, "lr.unknown_layer:L15");
  });

  it("U-LRG-006: wrong L10 name reports actual and expected", async () => {
    const r = await run((i) => {
      right(i, "L10").name = "総合テスト"; // v3.1 の名前を拒否する入力
    });
    const f = r.findings.find((x) => x.startsWith("lr.name_mismatch:L10"));
    expect(f).toContain("総合テスト"); // v3.1 の名前 (拒否の報告に出る値)
    expect(f).toContain("システムテスト");
  });

  it("U-LRG-007: v3.1 meaning of L8/L9 is rejected", async () => {
    const r = await run((i) => {
      right(i, "L8").name = "結合テスト";
      right(i, "L9").name = "総合テスト"; // v3.1 の名前を拒否する入力
    });
    has(r.findings, "lr.name_mismatch:L8");
    has(r.findings, "lr.name_mismatch:L9");
  });

  it("U-LRG-008: L9 without L5 pair", async () => {
    const r = await run((i) => {
      right(i, "L9").pairs = [];
    });
    has(r.findings, "lr.pair_missing:L5-L9");
  });

  it("U-LRG-009: L4-L10 mistaken for L5-L10", async () => {
    const r = await run((i) => {
      right(i, "L10").pairs = ["L5"];
    });
    has(r.findings, "lr.pair_missing:L4-L10");
    has(r.findings, "lr.pair_unexpected:L5-L10");
  });

  it("U-LRG-010: one-sided L5-L9 pair", async () => {
    const r = await run((i) => {
      const l5 = i.registry.left_arm_pairs.find((x) => x.layer === "L5");
      if (l5) l5.pairs = ["L8"];
    });
    has(r.findings, "lr.pair_not_reciprocal:L5-L9");
  });

  it("U-LRG-011: L8 not paired with L6", async () => {
    const r = await run((i) => {
      right(i, "L8").pairs = ["L4", "L5"];
    });
    has(r.findings, "lr.pair_missing:L6-L8");
    expect(r.findings.some((f) => f.includes("L4-L8") || f.includes("L5-L8"))).toBe(false);
  });

  it("U-LRG-012: unfrozen pairs are rejected, empty pairs are fine", async () => {
    const a = await run((i) => {
      right(i, "L7").pairs = ["L6"];
      const l6 = i.registry.left_arm_pairs.find((x) => x.layer === "L6");
      l6?.pairs.push("L7");
    });
    has(a.findings, "lr.pair_unexpected:L6-L7");
    expect(await run(() => {})).toEqual({ ok: true, findings: [] });
  });

  it("U-LRG-013: general review kept as L11", async () => {
    const r = await run((i) => {
      right(i, "L11").name = "総合レビュー"; // v3.1 の名前を拒否する入力
    });
    has(r.findings, "lr.general_review_remains:L11");
    has(r.findings, "lr.name_mismatch:L11");
  });

  it("U-LRG-014: retired L11 record is missing", async () => {
    const r = await run((i) => {
      i.registry.retired_layers = [];
    });
    has(r.findings, "lr.general_review_remains:L11");
  });

  it("U-LRG-015: L5 absent from split_into", async () => {
    const r = await run((i) => {
      const s = i.registry.retired_layers[0].split_into;
      i.registry.retired_layers[0].split_into = s.filter((x) => x.layer !== "L5");
    });
    has(r.findings, "lr.review_gate_missing:L5");
  });

  it("U-LRG-016: unknown layer and mismatched gate in split_into", async () => {
    const a = await run((i) => {
      i.registry.retired_layers[0].split_into.push({ layer: "L2", review_gate: "G2" });
    });
    has(a.findings, "lr.review_gate_unknown:L2");
    const b = await run((i) => {
      const e = i.registry.retired_layers[0].split_into.find((x) => x.layer === "L6");
      if (e) e.review_gate = "G99";
    });
    has(b.findings, "lr.review_gate_mismatch:L6");
  });

  it("U-LRG-017: v31 layer absent from the contract", async () => {
    const r = await run((i) => {
      right(i, "L9").v31_layers = ["L88"];
    });
    has(r.findings, "lr.contract_drift:L9");
  });

  it("U-LRG-018: v31 mapping must follow the frozen table", async () => {
    const r = await run((i) => {
      right(i, "L9").v31_layers = ["L9"];
    });
    has(r.findings, "lr.v31_mapping_mismatch:L9");
    expect(r.findings.some((f) => f.includes(":L8"))).toBe(false);
  });

  it.each([
    [
      "schema_version",
      (i: ReturnType<typeof lrgOk>) => {
        i.registry.schema_version = "other/v9";
      },
    ],
    [
      "layers type",
      (i: ReturnType<typeof lrgOk>) => {
        (i.registry as unknown as { layers: unknown }).layers = "L7";
      },
    ],
    [
      "name absent",
      (i: ReturnType<typeof lrgOk>) => {
        delete (right(i, "L7") as Partial<{ name: string }>).name;
      },
    ],
  ])("U-LRG-019: schema invalid (%s) returns only schema findings", async (_l, mutate) => {
    const r = await run(mutate);
    expect(r.findings.length).toBeGreaterThan(0);
    expect(r.findings.every((f) => f.startsWith("lr.schema_invalid"))).toBe(true);
  });

  it("U-LRG-021: pure, deterministic, sorted, key-order independent", async () => {
    const { checkLayerRegistry } = await requireLayerRegistryModule();
    const reorder = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(reorder);
      if (value && typeof value === "object") {
        return Object.fromEntries(
          Object.entries(value as Record<string, unknown>)
            .reverse()
            .map(([k, v]) => [k, reorder(v)]),
        );
      }
      return value;
    };
    const mutations: ((i: ReturnType<typeof lrgOk>) => void)[] = [
      () => {},
      (i) => {
        right(i, "L10").name = "x";
        right(i, "L8").pairs = [];
      },
      (i) => {
        right(i, "L9").pairs = [];
      },
      (i) => {
        i.registry.retired_layers = [];
      },
    ];
    for (const mutate of mutations) {
      const input = lrgOk();
      mutate(input);
      const before = JSON.stringify(input);
      const first = checkLayerRegistry(input);
      expect(JSON.stringify(input)).toBe(before);
      expect(checkLayerRegistry(reorder(input) as typeof input)).toEqual(first);
      expect(first.findings).toEqual([...first.findings].sort());
    }
  });

  it("U-LRG-022a: duplicated gate/evidence keys are rejected", async () => {
    const r = await run((i) => {
      Object.assign(right(i, "L9"), { gate: "G9", required_artifacts: ["x"], pair_layers: ["L5"] });
    });
    expect(r.findings.some((f) => f.startsWith("lr.schema_invalid"))).toBe(true);
  });

  it("CANDIDATE-U-LRG-024: final v2 uses L12 legacy G11 obligation and exception layers", async () => {
    const r = await runInput(finalV2Input());
    expect(r).toEqual({ ok: true, findings: [] });
  });

  it("CANDIDATE-U-LRG-025: missing/v1 and path-only v2 keep the L11 source", async () => {
    const missingVersion = lrgOk();
    expect(await runInput(missingVersion)).toEqual({ ok: true, findings: [] });
    const explicitV1 = lrgOk();
    v2Contract(explicitV1).schema_version = "ut-tdd.vmodel-contract/v1";
    expect(await runInput(explicitV1)).toEqual({ ok: true, findings: [] });

    const input = lrgOk();
    const contract = v2Contract(input);
    contract.schema_version = "ut-tdd.vmodel-contract/v2";
    contract.forward_workflow = {
      pair_reciprocity_exceptions: ["L11", "L13"],
      pair_reciprocity_exception_contracts: [
        { layer: "L11", allowed_pair_layers: ["L1", "L3", "L4", "L5", "L6", "L7"] },
        { layer: "L13", allowed_pair_layers: ["L13"] },
      ],
    };
    expect(await runInput(input)).toEqual({ ok: true, findings: [] });
  });

  it.each([
    "source_gate",
    "source_layer",
  ])("CANDIDATE-U-LRG-026: final v2 rejects missing %s", async (key) => {
    const input = finalV2Input();
    const legacy = legacyG11(input);
    if (key === "source_gate") delete legacy.source_gate;
    else delete legacy.source_layer;
    const r = await runInput(input);
    expect(r.ok).toBe(false);
    expect(r.findings).toContain(
      "lr.schema_invalid:contract L12.legacy_obligations must identify source_gate G11 and source_layer L11",
    );
  });

  it("CANDIDATE-U-LRG-026: final v2 rejects a missing legacy obligation", async () => {
    const input = finalV2Input();
    v2Layer(input, "L12").legacy_obligations = [];
    const r = await runInput(input);
    expect(r.ok).toBe(false);
    expect(r.findings).toContain(
      "lr.schema_invalid:contract L12.legacy_obligations must hold exactly one G11 object",
    );
  });

  it.each([
    ["source_gate", "G12"],
    ["source_layer", "L12"],
  ])("CANDIDATE-U-LRG-027: final v2 rejects incorrect %s", async (key, value) => {
    const input = finalV2Input();
    const legacy = legacyG11(input);
    if (key === "source_gate") legacy.source_gate = value;
    else legacy.source_layer = value;
    const r = await runInput(input);
    expect(r.ok).toBe(false);
    expect(r.findings).toContain(
      "lr.schema_invalid:contract L12.legacy_obligations must identify source_gate G11 and source_layer L11",
    );
  });

  it.each(["unknown", "null"])("CANDIDATE-U-LRG-027: rejects %s schema marker", async (marker) => {
    const input = lrgOk();
    (input.contract as unknown as { schema_version: unknown }).schema_version =
      marker === "null" ? null : "ut-tdd.vmodel-contract/v9";
    const r = await runInput(input);
    expect(r.ok).toBe(false);
    expect(r.findings).toContain("lr.schema_invalid:contract.schema_version unsupported");
  });

  it("CANDIDATE-U-LRG-027: rejects unclassifiable v2 exception topology", async () => {
    const input = lrgOk();
    const contract = v2Contract(input);
    contract.schema_version = "ut-tdd.vmodel-contract/v2";
    contract.forward_workflow = {
      pair_reciprocity_exceptions: ["L11", "L14"],
      pair_reciprocity_exception_contracts: [
        { layer: "L11", allowed_pair_layers: ["L1", "L3", "L4", "L5", "L6", "L7"] },
        { layer: "L14", allowed_pair_layers: ["L14"] },
      ],
    };
    const r = await runInput(input);
    expect(r.ok).toBe(false);
    expect(r.findings).toContain(
      "lr.schema_invalid:contract v2 stage must declare L11,L13 or L12,L13 exceptions",
    );

    const malformedEntry = finalV2Input();
    v2Contract(malformedEntry).forward_workflow.pair_reciprocity_exception_contracts.push(
      null as unknown as { layer: string; allowed_pair_layers: string[] },
    );
    const malformedResult = await runInput(malformedEntry);
    expect(malformedResult.ok).toBe(false);
    expect(malformedResult.findings).toContain(
      "lr.schema_invalid:contract.forward_workflow.pair_reciprocity_exception_contracts entries must be mappings",
    );
  });

  it("CANDIDATE-U-LRG-028: final v2 rejects a missing L12 exception record", async () => {
    const input = finalV2Input();
    v2Contract(input).forward_workflow.pair_reciprocity_exception_contracts = v2Contract(
      input,
    ).forward_workflow.pair_reciprocity_exception_contracts.filter(
      (entry) => entry.layer !== "L12",
    );
    const r = await runInput(input);
    expect(r.ok).toBe(false);
    expect(r.findings).toContain(
      "lr.schema_invalid:contract.forward_workflow pair exception declarations must match contracts",
    );
  });

  it.each([
    "missing",
    "extra",
  ])("CANDIDATE-U-LRG-028: final v2 rejects a %s exception member mismatch", async (change) => {
    const input = finalV2Input();
    const allowed = l12Exception(input).allowed_pair_layers;
    if (change === "missing") allowed.splice(0, 1);
    else allowed.push("L2");
    const r = await runInput(input);
    expect(r.ok).toBe(false);
    expect(
      r.findings.some((finding) =>
        finding.startsWith(
          change === "missing" ? "lr.review_gate_unknown:" : "lr.review_gate_missing:",
        ),
      ),
    ).toBe(true);
  });

  it("CANDIDATE-U-LRG-029: final v2 rejects duplicate exception, allowed layer, obligation, or split target", async () => {
    const duplicateObligation = finalV2Input();
    const legacy = legacyG11(duplicateObligation);
    v2Layer(duplicateObligation, "L12").legacy_obligations?.push({ ...legacy });
    const duplicateObligationResult = await runInput(duplicateObligation);
    expect(duplicateObligationResult.ok).toBe(false);
    expect(duplicateObligationResult.findings).toContain(
      "lr.schema_invalid:contract L12.legacy_obligations must hold exactly one G11 object",
    );

    const duplicateException = finalV2Input();
    const contracts =
      v2Contract(duplicateException).forward_workflow.pair_reciprocity_exception_contracts;
    contracts.push({ ...contracts[0], allowed_pair_layers: [...contracts[0].allowed_pair_layers] });
    v2Contract(duplicateException).forward_workflow.pair_reciprocity_exceptions?.push("L12");
    const duplicateExceptionResult = await runInput(duplicateException);
    expect(duplicateExceptionResult.ok).toBe(false);
    expect(duplicateExceptionResult.findings).toContain(
      "lr.schema_invalid:contract must have exactly one L12 pair exception",
    );

    const duplicateAllowed = finalV2Input();
    const allowed =
      v2Contract(duplicateAllowed).forward_workflow.pair_reciprocity_exception_contracts[0]
        .allowed_pair_layers;
    allowed.push("L1");
    const duplicateAllowedResult = await runInput(duplicateAllowed);
    expect(duplicateAllowedResult.ok).toBe(false);
    expect(duplicateAllowedResult.findings).toContain(
      "lr.schema_invalid:contract L12 allowed_pair_layers contains duplicate layer ids",
    );

    const duplicateSplit = finalV2Input();
    duplicateSplit.registry.retired_layers[0].split_into.push({ layer: "L1", review_gate: "G1" });
    const duplicateSplitResult = await runInput(duplicateSplit);
    expect(duplicateSplitResult.ok).toBe(false);
    expect(duplicateSplitResult.findings).toContain(
      "lr.schema_invalid:registry.retired_layers.split_into duplicate layer L1",
    );
  });

  it.each([
    "v1",
    "path-only-v2",
    "final-v2",
  ])("CANDIDATE-U-LRG-030: %s rejects a mismatched review gate", async (stage) => {
    const input = stage === "final-v2" ? finalV2Input() : lrgOk();
    if (stage === "path-only-v2") {
      v2Contract(input).schema_version = "ut-tdd.vmodel-contract/v2";
      v2Contract(input).forward_workflow = {
        pair_reciprocity_exceptions: ["L11", "L13"],
        pair_reciprocity_exception_contracts: [
          { layer: "L11", allowed_pair_layers: ["L1", "L3", "L4", "L5", "L6", "L7"] },
          { layer: "L13", allowed_pair_layers: ["L13"] },
        ],
      };
    }
    const entry = input.registry.retired_layers[0].split_into.find((row) => row.layer === "L6");
    if (entry) entry.review_gate = "G99";
    has((await runInput(input)).findings, "lr.review_gate_mismatch:L6");
  });
});
