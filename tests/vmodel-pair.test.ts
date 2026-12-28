/**
 * vmodel pair-freeze lint test (IMP-067、PLAN-L7-11)。
 * design doc ⇔ test-design doc の pair_artifact 双方向整合・孤児0 (設計層 pair freeze、G1-G6)。
 * L7-unit-test-design §1.13 U-VPAIR-001〜006 を被覆 + 実 repo 完全性ガード。
 */
import { describe, expect, it } from "vitest";
import {
  analyzePairFreeze,
  analyzeVerificationGroups,
  loadPairDocs,
  type PairDoc,
  pairFreezeMessages,
  parsePairDoc,
  stripInlineComment,
  verificationGroupMessages,
} from "../src/vmodel/lint.ts";

const doc = (
  path: string,
  layer: string | null,
  pa: string | null,
  status: string | null = null,
  nextPairFreeze: string | null = null,
  content = "",
): PairDoc => ({
  path,
  layer,
  pairArtifact: pa,
  status,
  nextPairFreeze,
  content,
});

describe("vmodel pair-freeze lint (U-VPAIR)", () => {
  it("U-VPAIR-001: parsePairDoc / stripInlineComment — frontmatter 抽出 + inline コメント除去", () => {
    expect(
      stripInlineComment(
        "dev/docs/test-design/harness/L11-ux/L11-ux-validation-test-design.md  # L2↔L10 pair",
      ),
    ).toBe("dev/docs/test-design/harness/L11-ux/L11-ux-validation-test-design.md");
    expect(
      stripInlineComment("dev/docs/test-design/harness/L10-system/L10-system-test-design.md"),
    ).toBe("dev/docs/test-design/harness/L10-system/L10-system-test-design.md");
    const d = parsePairDoc(
      "dev/docs/design/harness/L2-screen/wireframe.md",
      "---\nlayer: L2\npair_artifact: dev/docs/test-design/harness/L11-ux/L11-ux-validation-test-design.md  # mock\n---\n",
    );
    expect(d.layer).toBe("L2");
    expect(d.pairArtifact).toBe(
      "dev/docs/test-design/harness/L11-ux/L11-ux-validation-test-design.md",
    );
  });

  it("U-VPAIR-002: pair-missing / ref-unresolved を検出 [ST-DATA-07]", () => {
    const docs = [
      doc("dev/docs/design/harness/L4-basic-design/data.md", "L4", null), // pair 欠落
      doc(
        "dev/docs/design/harness/L4-basic-design/function.md",
        "L4",
        "docs/test-design/harness/NOPE.md",
      ), // 不実在
    ];
    const r = analyzePairFreeze(docs);
    expect(r.ok).toBe(false);
    expect(r.orphans.map((o) => o.reason).sort()).toEqual(["pair-missing", "ref-unresolved"]);
  });

  it("U-VPAIR-003: trace-bidir — test-design の dir 集合参照が design dir を含めば成立、無ければ孤児 [ST-DATA-07]", () => {
    const ok = analyzePairFreeze([
      doc(
        "dev/docs/design/harness/L4-basic-design/data.md",
        "L4",
        "dev/docs/test-design/harness/L10-system/L10-system-test-design.md",
      ),
      doc(
        "dev/docs/test-design/harness/L10-system/L10-system-test-design.md",
        "L4",
        "dev/docs/design/harness/L4-basic-design/",
      ),
    ]);
    expect(ok.ok).toBe(true);
    expect(ok.pairs).toBe(1);

    const orphan = analyzePairFreeze([
      doc(
        "dev/docs/design/harness/L4-basic-design/data.md",
        "L4",
        "dev/docs/test-design/harness/L10-system/L10-system-test-design.md",
      ),
      doc(
        "dev/docs/test-design/harness/L10-system/L10-system-test-design.md",
        "L4",
        "dev/docs/design/harness/L5-detailed-design/", // 別 dir を逆参照
      ),
    ]);
    expect(orphan.ok).toBe(false);
    expect(orphan.orphans[0]?.reason).toBe("trace-orphan");

    const exact = analyzePairFreeze([
      doc(
        "dev/docs/design/harness/L1-requirements/delta.md",
        "L1",
        "docs/test-design/harness/L14-delta.md",
      ),
      doc(
        "docs/test-design/harness/L14-delta.md",
        "L1",
        "dev/docs/design/harness/L1-requirements/delta.md",
      ),
    ]);
    expect(exact.ok).toBe(true);
    expect(exact.pairs).toBe(1);

    const baseDesign = doc(
      "dev/docs/design/harness/L1-requirements/base.md",
      "L1",
      "docs/test-design/harness/L14-base.md",
      "confirmed",
    );
    const baseTest = doc(
      "docs/test-design/harness/L14-base.md",
      "L1",
      "dev/docs/design/harness/L1-requirements/",
      "confirmed",
    );
    const missingBaseTrace = analyzePairFreeze([baseDesign, { ...baseTest, pairArtifact: null }]);
    expect(missingBaseTrace.ok).toBe(false);
    expect(missingBaseTrace.pairs).toBe(0);
    expect(missingBaseTrace.orphans.map(({ path, reason }) => ({ path, reason }))).toEqual([
      { path: baseDesign.path, reason: "trace-orphan" },
    ]);
    const deltaDesign = {
      ...doc(
        "dev/docs/design/harness/L1-requirements/delta.md",
        "L1",
        "docs/test-design/harness/L14-delta.md",
        "draft",
      ),
      revisionTrack: "additive",
      revisionBaseArtifact: baseDesign.path,
    };
    const invalidDeltaTest = {
      ...doc("docs/test-design/harness/L14-delta.md", "L1", deltaDesign.path, "draft"),
      revisionTrack: "additive",
      revisionBaseArtifact: "docs/test-design/harness/MISSING.md",
    };
    const invalidRevisionPair = analyzePairFreeze([
      baseDesign,
      baseTest,
      deltaDesign,
      invalidDeltaTest,
    ]);
    expect(invalidRevisionPair.ok).toBe(false);
    expect(invalidRevisionPair.orphans.map((orphan) => orphan.reason)).toContain(
      "revision-base-invalid",
    );
    expect(invalidRevisionPair.orphans.some((orphan) => orphan.path === deltaDesign.path)).toBe(
      true,
    );
  });

  it("U-VPAIR-004: self / design→design 参照は非対応 — L2 は test-design 直接参照でのみ成立 (RECOVERY-09)", () => {
    // 旧 self-pair / group hub は撤去済み: どちらも孤児 (fail-close)
    const legacy = analyzePairFreeze([
      doc("dev/docs/design/harness/L2-screen/wireframe.md", "L2", "self"),
      doc(
        "dev/docs/design/harness/L2-screen/screen-list.md",
        "L2",
        "dev/docs/design/harness/L2-screen/wireframe.md",
      ),
    ]);
    expect(legacy.ok).toBe(false);
    expect(legacy.orphans).toHaveLength(2);

    // 正規形: L2 sub-doc → L10 test-design doc の直接参照 (rule 3 双方向)
    const r = analyzePairFreeze([
      doc(
        "dev/docs/design/harness/L2-screen/wireframe.md",
        "L2",
        "dev/docs/test-design/harness/L11-ux/L11-ux-validation-test-design.md",
      ),
      doc(
        "dev/docs/design/harness/L2-screen/screen-list.md",
        "L2",
        "dev/docs/test-design/harness/L11-ux/L11-ux-validation-test-design.md",
      ),
      doc(
        "dev/docs/test-design/harness/L11-ux/L11-ux-validation-test-design.md",
        "L2",
        "dev/docs/design/harness/L2-screen/",
      ),
    ]);
    expect(r.ok).toBe(true);
    expect(r.pairs).toBe(2);
  });

  it("U-VPAIR-004b: README / roadmap は対象外 (pair 欠落でも孤児にしない)", () => {
    const r = analyzePairFreeze([
      doc("dev/docs/design/harness/L3-functional/README.md", "L3", null),
      doc("dev/docs/design/harness/L3-functional/roadmap.md", "L3", null),
    ]);
    expect(r.ok).toBe(true);
    expect(r.orphans).toEqual([]);
  });

  it("U-VPAIR-005: 実 repo 完全性回帰ガード — 全 V-pair 双方向、孤児0", () => {
    const r = analyzePairFreeze(loadPairDocs());
    if (!r.ok) {
      throw new Error(`pair-freeze 孤児あり:\n${JSON.stringify(r.orphans, null, 2)}`);
    }
    expect(r.ok).toBe(true);
    expect(r.pairs).toBeGreaterThan(0);
  });

  it("U-VPAIR-006: pairFreezeMessages — 孤児なし OK / 孤児あり reason 別文言", () => {
    expect(pairFreezeMessages({ ok: true, orphans: [], pairs: 5 })[0]).toContain("OK");
    const msgs = pairFreezeMessages({
      ok: false,
      pairs: 0,
      orphans: [
        {
          path: "dev/docs/design/harness/L3-functional/README.md",
          reason: "pair-missing",
          detail: "layer L3",
        },
      ],
    });
    expect(msgs.join(" ")).toContain("pair 欠落");
  });
});

describe("verification trigger (U-VTRIG、層群 freeze の機械発火、IMP-068)", () => {
  it("U-VTRIG-001: analyzeVerificationGroups — 層群ごとに confirmed/draft を集計", () => {
    const docs = [
      doc("dev/docs/design/harness/L1-requirements/a.md", "L1", "x", "confirmed"),
      doc("dev/docs/design/harness/L3-functional/b.md", "L3", "x", "confirmed"),
      doc("dev/docs/design/harness/L4-basic-design/c.md", "L4", "x", "draft"),
    ];
    const groups = analyzeVerificationGroups(docs, []);
    const l03 = groups.find((g) => g.id === "L0-L3");
    expect(l03?.confirmed).toBe(2);
    expect(l03?.total).toBe(2);
    expect(l03?.frozen).toBe(true);
    const l46 = groups.find((g) => g.id === "L4-L6");
    expect(l46?.draft).toBe(1);
    expect(l46?.frozen).toBe(false);
  });

  it("U-VTRIG-002: frozen 判定 — draft があれば未完了、placeholder(park) は発火を妨げない", () => {
    const withPark = analyzeVerificationGroups(
      [
        doc("dev/docs/design/harness/L1-requirements/a.md", "L1", "x", "confirmed"),
        doc("dev/docs/design/harness/L2-screen/b.md", "L2", "x", "placeholder"),
      ],
      [],
    ).find((g) => g.id === "L0-L3");
    expect(withPark?.frozen).toBe(true); // placeholder=park、confirmed 1 件で発火可
    expect(withPark?.placeholder).toBe(1);

    const withDraft = analyzeVerificationGroups(
      [
        doc("dev/docs/design/harness/L1-requirements/a.md", "L1", "x", "confirmed"),
        doc("dev/docs/design/harness/L3-functional/b.md", "L3", "x", "draft"),
      ],
      [],
    ).find((g) => g.id === "L0-L3");
    expect(withDraft?.frozen).toBe(false); // draft あり → Forward 進行中
  });

  it("U-VTRIG-002A: additive draft revision is surfaced without unfreezing the confirmed base", () => {
    const base = doc("dev/docs/design/harness/L1-requirements/base.md", "L1", "x", "confirmed");
    const delta = {
      ...doc("dev/docs/design/harness/L1-requirements/delta.md", "L1", "x", "draft"),
      revisionTrack: "additive",
      revisionBaseArtifact: base.path,
    };
    const group = analyzeVerificationGroups([base, delta], []).find((g) => g.id === "L0-L3");
    expect(group?.frozen).toBe(true);
    expect(group?.total).toBe(1);
    expect(group?.activeRevisionTotal).toBe(1);
    expect(group?.activeRevisionDraft).toBe(1);
    expect(group).toBeDefined();
    if (!group) throw new Error("L0-L3 verification group is missing");
    expect(verificationGroupMessages([group])[0]).toContain("active revisions IN-PROGRESS");

    const invalid = analyzeVerificationGroups(
      [{ ...delta, revisionBaseArtifact: "dev/docs/design/harness/L1-requirements/missing.md" }],
      [],
    ).find((g) => g.id === "L0-L3");
    expect(invalid?.frozen).toBe(false);
    expect(invalid?.activeRevisionTotal).toBe(0);

    const consumerBase = doc("docs/design/L1-requirements/base.md", "L1", "x", "confirmed");
    const consumerDelta = {
      ...doc("docs/design/L1-requirements/delta.md", "L1", "x", "draft"),
      revisionTrack: "additive",
      revisionBaseArtifact: "dev/docs/design/harness/L1-requirements/base.md",
    };
    const consumerRevision = analyzeVerificationGroups([consumerBase, consumerDelta], []).find(
      (group) => group.id === "L0-L3",
    );
    expect(consumerRevision?.frozen).toBe(true);
    expect(consumerRevision?.activeRevisionTotal).toBe(1);
    expect(consumerRevision?.activeRevisionDraft).toBe(1);
  });

  it("reports an invalid additive revision at its canonicalized source path", () => {
    const invalid = {
      ...doc("dev/docs/design/harness/L1-requirements/delta.md", "L1", "x", "draft"),
      revisionTrack: "additive",
      revisionBaseArtifact: "dev/docs/design/harness/L1-requirements/missing.md",
    };

    expect(analyzePairFreeze([invalid]).orphans).toContainEqual({
      path: invalid.path,
      reason: "revision-base-invalid",
      detail: invalid.revisionBaseArtifact,
    });
  });

  it("U-VTRIG-003: 層群に pair 孤児があれば freeze 未完了", () => {
    const g = analyzeVerificationGroups(
      [doc("dev/docs/design/harness/L1-requirements/a.md", "L1", "x", "confirmed")],
      [
        {
          path: "dev/docs/design/harness/L1-requirements/a.md",
          reason: "pair-missing",
          detail: "",
        },
      ],
    ).find((g) => g.id === "L0-L3");
    expect(g?.frozen).toBe(false);
    expect(g?.hasOrphan).toBe(true);
  });

  it("U-VTRIG-006: L0-L7はconfirmedのpair-doc状態だけでfreezeする", () => {
    const docs = [
      doc("dev/docs/design/harness/L1-requirements/a.md", "L1", "x", "confirmed"),
      doc("dev/docs/design/harness/L2-screen/b.md", "L2", "x", "confirmed"),
      doc("dev/docs/design/harness/L3-functional/c.md", "L3", "x", "confirmed"),
      doc("dev/docs/design/harness/L4-basic-design/d.md", "L4", "x", "confirmed"),
      doc("docs/design/harness/L5-physical-data/e.md", "L5", "x", "confirmed"),
      doc("dev/docs/design/harness/L6-function-design/f.md", "L6", "x", "confirmed"),
    ];
    const group = analyzeVerificationGroups(docs, []).find((g) => g.id === "L0-L7");
    expect(group?.frozen).toBe(true);
  });

  it("U-VTRIG-006: draftまたはpair孤児が1件あればL0-L7はfreezeしない", () => {
    const docs = [
      doc("dev/docs/design/harness/L1-requirements/a.md", "L1", "x", "confirmed"),
      doc("dev/docs/design/harness/L2-screen/b.md", "L2", "x", "confirmed"),
      doc("dev/docs/design/harness/L3-functional/c.md", "L3", "x", "confirmed"),
      doc("dev/docs/design/harness/L4-basic-design/d.md", "L4", "x", "confirmed"),
      doc("docs/design/harness/L5-physical-data/e.md", "L5", "x", "confirmed"),
      doc("dev/docs/design/harness/L6-function-design/f.md", "L6", "x", "confirmed"),
    ];
    const draftDocs = docs.map((pairDoc) =>
      pairDoc.layer === "L6" ? { ...pairDoc, status: "draft" } : pairDoc,
    );
    expect(analyzeVerificationGroups(draftDocs, []).find((g) => g.id === "L0-L7")?.frozen).toBe(
      false,
    );

    const orphan = {
      path: "dev/docs/design/harness/L1-requirements/a.md",
      reason: "pair-missing" as const,
      detail: "L1 pair missing",
    };
    expect(analyzeVerificationGroups(docs, [orphan]).find((g) => g.id === "L0-L7")?.frozen).toBe(
      false,
    );
  });

  it("U-VTRIG-004: verificationGroupMessages — freeze 完了(park 表示) / Forward 進行中", () => {
    const frozen = verificationGroupMessages([
      {
        id: "L0-L3",
        label: "上流",
        gate: "L3 検証サイクルゲート",
        total: 5,
        confirmed: 4,
        draft: 0,
        placeholder: 1,
        hasOrphan: false,
        activeRevisionTotal: 0,
        activeRevisionConfirmed: 0,
        activeRevisionDraft: 0,
        activeRevisionHasOrphan: false,
        frozen: true,
      },
    ]);
    expect(frozen[0]).toContain("freeze 完了");
    expect(frozen[0]).toContain("検証サイクル発火可");
    expect(frozen[0]).toContain("park");
    // 検証サイクルゲート名が主見出しに surface される (PLAN-REVERSE-36)。
    expect(frozen[0]).toContain("L3 検証サイクルゲート");
    const progress = verificationGroupMessages([
      {
        id: "L4-L6",
        label: "設計",
        gate: "L6 検証サイクルゲート",
        total: 18,
        confirmed: 0,
        draft: 18,
        placeholder: 0,
        hasOrphan: false,
        activeRevisionTotal: 0,
        activeRevisionConfirmed: 0,
        activeRevisionDraft: 0,
        activeRevisionHasOrphan: false,
        frozen: false,
      },
    ]);
    expect(progress[0]).toContain("Forward 進行中");
  });

  it("U-VTRIG-005: 実 repo ガード — L0-L3 と L4-L6 は freeze 完了", () => {
    const docs = loadPairDocs();
    const { orphans } = analyzePairFreeze(docs);
    const groups = analyzeVerificationGroups(docs, orphans);
    const upstream = groups.find((g) => g.id === "L0-L3");
    const design = groups.find((g) => g.id === "L4-L6");
    expect(upstream).toBeDefined();
    expect(upstream?.confirmed).toBeGreaterThan(0);
    expect(upstream?.draft).toBe(0);
    expect(upstream?.hasOrphan).toBe(false);
    expect(upstream?.frozen).toBe(true);
    expect(design).toBeDefined();
    expect(design?.confirmed).toBeGreaterThan(0);
    expect(design?.draft).toBe(0);
    expect(design?.hasOrphan).toBe(false);
    expect(design?.frozen).toBe(true);
    // 全 3 検証サイクルゲート名が実 repo の surface に出る (PLAN-REVERSE-36、命名の壊れを CI で検知)。
    const surface = verificationGroupMessages(groups).join("\n");
    expect(surface).toContain("L3 検証サイクルゲート");
    expect(surface).toContain("L6 検証サイクルゲート");
    expect(surface).toContain("設計検証サイクルゲート");
    expect(surface).toContain("実装検証サイクルゲート");
  });

  it("U-VTRIG-005-L7: 実 repo の L0-L7 はpair-doc状態だけでfreezeする", () => {
    const docs = loadPairDocs();
    const { orphans } = analyzePairFreeze(docs);
    const groups = analyzeVerificationGroups(docs, orphans);
    const implementation = groups.find((g) => g.id === "L0-L7");
    expect(implementation).toBeDefined();
    expect(implementation?.frozen).toBe(true);
    expect(verificationGroupMessages(groups).join("\n")).toContain("実装検証サイクルゲート");
  });
});
