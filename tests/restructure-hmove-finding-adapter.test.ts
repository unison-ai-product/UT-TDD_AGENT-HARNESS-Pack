import { describe, expect, it } from "vitest";
import { compareHMoveDoctorFindings } from "../src/restructure/hmove-doctor-check.ts";
import {
  adaptHMoveDoctorFindings,
  type HMoveTargetCandidate,
} from "../src/restructure/hmove-finding-adapter.ts";

// CANDIDATE-U-RCODEMOD-094 (#2323): basename のみの doctor finding を一意復元し、非命名 finding を正規化する。
const T = "dev/docs/test-design/harness";
const candidates: HMoveTargetCandidate[] = [
  {
    sourcePath: "docs/test-design/harness/L9-origin/L10-system-test-design.md",
    targetPath: `${T}/L10-system/L10-system-test-design.md`,
  },
  {
    sourcePath: "docs/test-design/harness/L10-origin/L11-ux-test-design.md",
    targetPath: `${T}/L11-ux/L11-ux-test-design.md`,
  },
];
const naming = (message: string) => ({ check: "test-design-naming", message });

describe("CANDIDATE-U-RCODEMOD-094 H_move finding adapter", () => {
  it("復元: 一意な basename は full target/source へ、層 finding と非命名 finding は種類を保つ", () => {
    const r = adaptHMoveDoctorFindings(
      [
        naming("L10-system-test-design.md: tdn.dir_layer_mismatch (directory 層=L10)"),
        naming("tdn.layer_uncovered:L10"),
        naming("tdn.count_mismatch: checked=1 が期待 2 と不一致"),
        { check: "pair-freeze", message: "ref missing" },
        { check: "layer-gate-transition", message: "x" },
      ],
      candidates,
    );
    expect(r).toEqual({
      ok: true,
      findings: [
        {
          kind: "test-design-naming",
          targetPath: `${T}/L10-system/L10-system-test-design.md`,
          sourcePath: "docs/test-design/harness/L9-origin/L10-system-test-design.md",
        },
        { kind: "tdn.layer_uncovered", targetLayer: "L10" },
        {
          kind: "other",
          code: "test-design-naming: tdn.count_mismatch: checked=1 が期待 2 と不一致",
        },
        { kind: "other", code: "pair-freeze: ref missing" },
        { kind: "compiler", code: "layer-gate-transition: x" },
      ],
    });
  });

  it("拒否: 候補 0 件・同 basename 複数 target は推測せず型付きで拒否する", () => {
    expect(adaptHMoveDoctorFindings([naming("L99-none-test-design.md: x")], candidates)).toEqual({
      ok: false,
      code: "basename_target_missing",
      subject: "L99-none-test-design.md",
    });
    const dup: HMoveTargetCandidate[] = [
      ...candidates,
      {
        sourcePath: "docs/test-design/harness/L9-other/L10-system-test-design.md",
        targetPath: `${T}/L10-other/L10-system-test-design.md`,
      },
    ];
    expect(adaptHMoveDoctorFindings([naming("L10-system-test-design.md: x")], dup)).toEqual({
      ok: false,
      code: "basename_target_ambiguous",
      subject: "L10-system-test-design.md",
    });
  });

  it("拒否: 読めない naming 文言は other に落とさず拒否し、母体のない path 形も basename 扱いしない", () => {
    expect(adaptHMoveDoctorFindings([naming("something odd")], candidates)).toEqual({
      ok: false,
      code: "unparseable_naming_finding",
      subject: "something odd",
    });
  });

  it("接続: 復元後の finding は compareHMoveDoctorFindings の D 照合へ渡り、非命名は拒否される", () => {
    const expectedD = [
      {
        kind: "test-design-naming" as const,
        targetPath: `${T}/L10-system/L10-system-test-design.md`,
        sourcePath: "docs/test-design/harness/L9-origin/L10-system-test-design.md",
      },
    ];
    const ok = adaptHMoveDoctorFindings(
      [naming("L10-system-test-design.md: tdn.dir_layer_mismatch")],
      candidates,
    );
    const bad = adaptHMoveDoctorFindings(
      [naming("L10-system-test-design.md: x"), { check: "pair-freeze", message: "m" }],
      candidates,
    );
    if (!ok.ok || !bad.ok) throw new Error("adapter rejected");
    const input = { phase: "H_move" as const, expectedD, t0Findings: [] };
    expect(compareHMoveDoctorFindings({ ...input, headFindings: ok.findings }).ok).toBe(true);
    expect(compareHMoveDoctorFindings({ ...input, headFindings: bad.findings }).code).toBe(
      "non_naming_finding",
    );
  });

  it("回帰: T0 の a.md 参照不実在が解消し head に b.md が出ても相殺されず H_final は失敗する", () => {
    const t0 = adaptHMoveDoctorFindings(
      [{ check: "pair-freeze", message: "a.md reference missing" }],
      candidates,
    );
    const head = adaptHMoveDoctorFindings(
      [{ check: "pair-freeze", message: "b.md reference missing" }],
      candidates,
    );
    if (!t0.ok || !head.ok) throw new Error("adapter rejected");
    const r = compareHMoveDoctorFindings({
      phase: "H_final",
      expectedD: [],
      t0Findings: t0.findings,
      headFindings: head.findings,
    });
    expect(r.ok).toBe(false);
    expect(r.newFindings).toHaveLength(1);
  });
});
