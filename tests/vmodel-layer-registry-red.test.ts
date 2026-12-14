import { describe, expect, it } from "vitest";
import { lrgOk, requireLayerRegistryModule, right } from "./support/layer-registry-fixture.ts";

// L7: docs/test-design/harness/L7-vmodel-layer-registry-test-design.md (#2338)。
// 純関数の oracle (001〜019、021、022a)。未実装のため it。

async function run(mutate: (input: ReturnType<typeof lrgOk>) => void) {
  const { checkLayerRegistry } = await requireLayerRegistryModule();
  const input = lrgOk();
  mutate(input);
  return checkLayerRegistry(input);
}
const has = (findings: string[], code: string) =>
  expect(findings.some((f) => f === code || f.startsWith(`${code} `))).toBe(true);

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
      right(i, "L10").name = "総合テスト";
    });
    const f = r.findings.find((x) => x.startsWith("lr.name_mismatch:L10"));
    expect(f).toContain("総合テスト");
    expect(f).toContain("システムテスト");
  });

  it("U-LRG-007: v3.1 meaning of L8/L9 is rejected", async () => {
    const r = await run((i) => {
      right(i, "L8").name = "結合テスト";
      right(i, "L9").name = "総合テスト";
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
      right(i, "L11").name = "総合レビュー";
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
});
