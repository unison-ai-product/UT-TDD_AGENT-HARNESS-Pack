import { describe, expect, it } from "vitest";
import { testDesignLayerSets } from "../src/lint/test-design-naming.ts";

type Move = { from: string; to: string; kind: "file" | "dir" };
type NamingTuple =
  | { kind: "test-design-naming"; targetPath: string; sourcePath: string }
  | { kind: "tdn.layer_uncovered"; targetLayer: string };
type Finding = NamingTuple | { kind: "other" | "compiler"; code: string };
interface Api {
  deriveHMoveNamingD(input: {
    t0Files: readonly { path: string; content: string }[];
    moves: readonly Move[];
    layers: ReturnType<typeof testDesignLayerSets>;
  }): { ok: true; findings: NamingTuple[] } | { ok: false; code: string };
  compareHMoveDoctorFindings(input: {
    phase: "H_move" | "H_partial" | "H_final";
    expectedD: readonly NamingTuple[];
    t0Findings: readonly Finding[];
    headFindings: readonly Finding[];
  }): { ok: boolean; code?: string; newFindings: Finding[] };
}
const load = async () =>
  (await import("../src/restructure/hmove-doctor-check.ts")) as unknown as Api;

const md = (layer: string) => `---\nexecuted_at_layer: ${layer}\n---\n`;
const registry = {
  layers: [
    { layer: "L7", name: "unit", v31_layers: ["L7"], pairs: [] },
    { layer: "L8", name: "as-built", v31_layers: [], pairs: [] },
    { layer: "L10", name: "system", v31_layers: ["L9"], pairs: [] },
    { layer: "L11", name: "ux", v31_layers: ["L10"], pairs: [] },
  ],
  retired_layers: [],
};
const files = [
  { path: "docs/test-design/harness/L7-example-test-design.md", content: md("L7") },
  {
    path: "docs/test-design/harness/L9-origin/L10-system-test-design.md",
    content: md("L9"),
  },
  {
    path: "docs/test-design/harness/L10-origin/L11-ux-test-design.md",
    content: md("L10"),
  },
] as const;
const moves: Move[] = [
  {
    from: "docs/test-design/harness/L7-example-test-design.md",
    to: "dev/docs/test-design/harness/L7-unit/L7-example-test-design.md",
    kind: "file",
  },
  {
    from: "docs/test-design/harness/L9-origin",
    to: "dev/docs/test-design/harness/L10-system",
    kind: "dir",
  },
  {
    from: "docs/test-design/harness/L10-origin",
    to: "dev/docs/test-design/harness/L11-ux",
    kind: "dir",
  },
];
const D: NamingTuple[] = [
  {
    kind: "test-design-naming",
    sourcePath: "docs/test-design/harness/L9-origin/L10-system-test-design.md",
    targetPath: "dev/docs/test-design/harness/L10-system/L10-system-test-design.md",
  },
  { kind: "tdn.layer_uncovered", targetLayer: "L10" },
  {
    kind: "test-design-naming",
    sourcePath: "docs/test-design/harness/L10-origin/L11-ux-test-design.md",
    targetPath: "dev/docs/test-design/harness/L11-ux/L11-ux-test-design.md",
  },
  { kind: "tdn.layer_uncovered", targetLayer: "L11" },
];

describe("H_move test-design doctor exception derivation", () => {
  it("derives file tuples and only fully uncovered required target layers from T0", async () => {
    const api = await load();
    const r = api.deriveHMoveNamingD({
      t0Files: files,
      moves,
      layers: testDesignLayerSets(registry),
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.findings).toHaveLength(D.length);
    for (const tuple of D) expect(r.findings).toContainEqual(tuple);
    expect(r.findings).not.toContainEqual({ kind: "tdn.layer_uncovered", targetLayer: "L7" });

    const withValidL10 = api.deriveHMoveNamingD({
      t0Files: [
        ...files,
        {
          path: "docs/test-design/harness/L10-valid/L10-valid-test-design.md",
          content: md("L10"),
        },
      ],
      moves: [
        ...moves,
        {
          from: "docs/test-design/harness/L10-valid",
          to: "dev/docs/test-design/harness/L10-system",
          kind: "dir",
        },
      ],
      layers: testDesignLayerSets(registry),
    });
    expect(withValidL10.ok).toBe(true);
    if (withValidL10.ok) {
      expect(withValidL10.findings).not.toContainEqual({
        kind: "tdn.layer_uncovered",
        targetLayer: "L10",
      });
      expect(withValidL10.findings).toContainEqual({
        kind: "tdn.layer_uncovered",
        targetLayer: "L11",
      });
    }
  });

  it("accepts exact H_move D after tuple-count subtraction; rejects multiset mutations", async () => {
    const api = await load();
    const existing = D[0] as NamingTuple;
    const exact = api.compareHMoveDoctorFindings({
      phase: "H_move",
      expectedD: D,
      t0Findings: [existing],
      headFindings: [...D, existing],
    });
    expect(exact.ok).toBe(true);

    expect(
      api.compareHMoveDoctorFindings({
        phase: "H_move",
        expectedD: D,
        t0Findings: [existing, existing],
        headFindings: [...D, existing, existing],
      }).ok,
    ).toBe(true);

    const outsideD: NamingTuple = {
      kind: "test-design-naming",
      sourcePath: "docs/test-design/harness/L8-origin/L8-test-design.md",
      targetPath: "dev/docs/test-design/harness/L8-as-built/L8-test-design.md",
    };
    expect(
      api.compareHMoveDoctorFindings({
        phase: "H_move",
        expectedD: D,
        t0Findings: [outsideD, outsideD],
        headFindings: [...D, outsideD],
      }).ok,
    ).toBe(true);

    for (const headFindings of [
      D.slice(1),
      [...D, { kind: "tdn.layer_uncovered", targetLayer: "L14" } as const],
      [
        ...D.slice(1),
        {
          kind: "test-design-naming" as const,
          sourcePath: "docs/test-design/harness/other.md",
          targetPath: "dev/docs/test-design/harness/L10-system/L10-other-test-design.md",
        },
      ],
    ]) {
      expect(
        api.compareHMoveDoctorFindings({
          phase: "H_move",
          expectedD: D,
          t0Findings: [],
          headFindings,
        }).ok,
      ).toBe(false);
    }

    for (const [t0Findings, headFindings] of [
      [[], [...D, D[0]]],
      [[existing], [existing, existing]],
      [
        [existing, existing],
        [...D, existing],
      ],
    ] as const) {
      expect(
        api.compareHMoveDoctorFindings({
          phase: "H_move",
          expectedD: D,
          t0Findings,
          headFindings,
        }).ok,
      ).toBe(false);
    }

    expect(
      api.compareHMoveDoctorFindings({
        phase: "H_move",
        expectedD: D,
        t0Findings: [],
        headFindings: [...D, { kind: "other", code: "pair-freeze" }],
      }).ok,
    ).toBe(false);
  });

  it("does not reuse H_move exceptions on H_partial or H_final and rejects compiler contamination", async () => {
    const api = await load();
    const partial = api.compareHMoveDoctorFindings({
      phase: "H_partial",
      expectedD: D,
      t0Findings: [],
      headFindings: D.slice(1),
    });
    expect(partial.ok).toBe(false);
    expect(
      api.compareHMoveDoctorFindings({
        phase: "H_final",
        expectedD: D,
        t0Findings: [],
        headFindings: [],
      }).ok,
    ).toBe(true);
    expect(
      api.compareHMoveDoctorFindings({
        phase: "H_final",
        expectedD: D,
        t0Findings: [],
        headFindings: [{ kind: "compiler", code: "layer_contract_missing" }],
      }).ok,
    ).toBe(false);
  });
});
