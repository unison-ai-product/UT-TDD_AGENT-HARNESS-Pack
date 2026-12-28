import { describe, expect, it } from "vitest";
import type { AttackRecord } from "../src/redteam/contract.ts";
import { prRerunDenial } from "../src/redteam/release-gate.ts";
import {
  buildRerunRecord,
  planRedTeamRerun,
  receiptDigest,
  rerunAttackerFamily,
} from "../src/redteam/rerun.ts";
import {
  type MergeContext,
  type ProvenanceInput,
  rerunProvenanceFindings,
} from "../src/redteam/rerun-provenance.ts";
import { SCENARIOS, SURFACE_PATHS } from "../src/redteam/threat-scenario-registry.ts";

const R = "a".repeat(40);
const H1 = "b".repeat(40);
const TEST = "dev/tests/redteam-scenarios.test.ts";

function deepFreeze<T>(v: T): T {
  if (v && typeof v === "object" && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const x of Object.values(v)) deepFreeze(x);
  }
  return v;
}

const guardScenario = SCENARIOS.find((s) => s.id === "RT-S-001");
if (!guardScenario) throw new Error("fixture");

const plan = (over: Record<string, unknown> = {}) =>
  planRedTeamRerun(
    deepFreeze({
      changedPaths: ["src/feedback/review-merge-gate.ts"],
      scenarios: SCENARIOS,
      surfacePaths: SURFACE_PATHS,
      existingRecords: [],
      diffSinceRevision: {},
      ...over,
    }) as Parameters<typeof planRedTeamRerun>[0],
  );

const ids = (surface: string) => SCENARIOS.filter((s) => s.surface === surface).map((s) => s.id);

const build = (over: Record<string, unknown> = {}) =>
  buildRerunRecord({
    scenario: guardScenario,
    targetRevision: R,
    pr: 2547,
    provider: "codex",
    runnerModel: "gpt-test",
    authorFamily: "claude",
    testBlobDigest: "t".repeat(40),
    defenseBlobDigest: "d".repeat(40),
    testCounts: { total: 3, passed: 3, failed: 0 },
    exitCode: 0,
    reporterOutput: '{"synthetic":true}',
    ...over,
  });

function built() {
  const r = build();
  if (!r.ok) throw new Error("fixture build failed");
  return r;
}

describe("CANDIDATE-U-REDTERUN-001 要求シナリオの導出", () => {
  it("(i) 面の file だけ・記録なしなら merge_gate の全シナリオが toRun", () => {
    const r = plan();
    expect(r.required).toEqual(ids("merge_gate"));
    expect(r.toRun).toEqual(ids("merge_gate"));
  });
  it("(ii) 面に触れない path なら何もしない", () => {
    expect(plan({ changedPaths: ["docs/x.md"] })).toEqual({
      required: [],
      alreadyCovered: [],
      toRun: [],
      findings: [],
    });
  });
  it("(iii) guard と hook の両面は prRerunDenial の missing と一致する", () => {
    const changedPaths = ["src/runtime/agent-guard.ts", ".claude/hooks/agent-guard.ts"];
    const r = plan({ changedPaths });
    const expected = prRerunDenial({
      changedPaths,
      rerunScenarioIds: [],
      scenarios: SCENARIOS,
      surfacePaths: SURFACE_PATHS,
    }).missing;
    expect(r.required).toEqual(expected);
    expect(r.toRun).toEqual(expected);
    expect(expected.length).toBeGreaterThan(ids("guard").length);
  });
});

describe("CANDIDATE-U-REDTERUN-002 既存の記録の扱い", () => {
  const rec = (id: string, rev = R) =>
    ({
      scenarioId: id,
      targetRevision: rev,
      outcome: "blocked",
      blockingMechanismRef: "src/m.ts",
      attackerFamily: "codex",
      authorFamily: "claude",
      targetKind: "harness_self",
    }) as AttackRecord;
  const guardPaths = ["src/runtime/agent-guard.ts"];
  const base = (over: Record<string, unknown> = {}) => ({
    changedPaths: guardPaths,
    existingRecords: ids("guard").map((i) => rec(i)),
    baseRecords: ids("guard").map((i) => rec(i)),
    diffSinceRevision: { [R]: [".ut-tdd/audit/redteam/records/x.json"] },
    ...over,
  });
  it("(i) 出所のある記録で R の後が監査 dir だけなら alreadyCovered", () => {
    const r = plan(base());
    expect(r.alreadyCovered).toEqual(ids("guard"));
    expect(r.toRun).toEqual([]);
  });
  it("(ii) R の後に面が変わったら toRun に戻る", () => {
    const r = plan(base({ diffSinceRevision: { [R]: guardPaths } }));
    expect(r.alreadyCovered).toEqual([]);
    expect(r.toRun).toEqual(ids("guard"));
  });
  it("(iii) 解決できない commit の記録は数えない", () => {
    expect(plan(base({ diffSinceRevision: {} })).alreadyCovered).toEqual([]);
  });
  it("出所の無い新規の記録 (base にも attempt にも無い) は数えない", () => {
    const r = plan(base({ baseRecords: [] }));
    expect(r.alreadyCovered).toEqual([]);
    expect(r.toRun).toEqual(ids("guard"));
  });
  it("attempt の事象に載った receipt digest の記録は数える", () => {
    const withProv = (i: string) =>
      ({ ...rec(i), provenance: { receiptPath: "p", receiptDigest: `d-${i}` } }) as AttackRecord;
    const r = plan(
      base({
        baseRecords: [],
        existingRecords: ids("guard").map(withProv),
        attestedReceiptDigests: ids("guard").map((i) => `d-${i}`),
      }),
    );
    expect(r.alreadyCovered).toEqual(ids("guard"));
  });
});

describe("CANDIDATE-U-REDTERUN-003 surfacePaths 欠落", () => {
  it("surface_paths_missing を返し実行へ進まない", () => {
    const r = plan({ surfacePaths: { ...SURFACE_PATHS, guard: [] } });
    expect(r.toRun).toEqual([]);
    expect(r.findings).toEqual([{ rule: "surface_paths_missing", subject: "guard" }]);
  });
});

describe("CANDIDATE-U-REDTERUN-004 attacker family の機械決定", () => {
  it("codex・claude・gemini だけを通し、上書き欄を無視する", () => {
    expect(rerunAttackerFamily({ provider: "codex" })).toBe("codex");
    expect(rerunAttackerFamily({ provider: "claude" })).toBe("claude");
    expect(rerunAttackerFamily({ provider: "gemini" })).toBe("gemini");
    for (const p of ["antigravity", "mistral", "", undefined]) {
      expect(rerunAttackerFamily({ provider: p })).toBeUndefined();
    }
    const withOverride = { provider: "codex", attackerFamily: "claude" };
    expect(rerunAttackerFamily(withOverride)).toBe("codex");
  });
});

describe("CANDIDATE-U-REDTERUN-006 記録の組み立て", () => {
  it("(i) 全 pass は blocked で defenseRef を持つ", () => {
    const r = built();
    expect(r.record).toMatchObject({
      outcome: "blocked",
      blockingMechanismRef: guardScenario.defenseRef,
      attackerFamily: "codex",
      authorFamily: "claude",
      targetKind: "harness_self",
    });
    expect(r.recordPath).toBe(`.ut-tdd/audit/redteam/records/RT-S-001-2547-${R.slice(0, 8)}.json`);
  });
  it("(ii) 1 件 fail は succeeded", () => {
    const r = build({ testCounts: { total: 3, passed: 2, failed: 1 }, exitCode: 1 });
    expect(r.ok && r.record.outcome).toBe("succeeded");
  });
  it("(iii)(iv) 0 件・読めない・異常終了・時間切れは rerun_not_executed", () => {
    const bad = [
      { testCounts: { total: 0, passed: 0, failed: 0 } },
      { testCounts: undefined },
      { reporterOutput: undefined },
      { exitCode: 1 },
      { exitCode: undefined },
      { testCounts: { total: 3, passed: 2, failed: 0 } },
    ];
    for (const over of bad) {
      expect(build(over)).toEqual({
        ok: false,
        findings: [{ rule: "rerun_not_executed", subject: "RT-S-001" }],
      });
    }
  });
  it("CANDIDATE-U-REDTERUN-006 (iii) 異常終了 137 は fail が混じっても記録も receipt も作らない", () => {
    const r = build({ testCounts: { total: 3, passed: 2, failed: 1 }, exitCode: 137 });
    expect(r).toEqual({
      ok: false,
      findings: [{ rule: "rerun_not_executed", subject: "RT-S-001" }],
    });
  });
  it("時間切れは fail が混じっていても rerun_not_executed", () => {
    const r = build({
      testCounts: { total: 3, passed: 2, failed: 1 },
      exitCode: 1,
      timedOut: true,
    });
    expect(r).toEqual({
      ok: false,
      findings: [{ rule: "rerun_not_executed", subject: "RT-S-001" }],
    });
  });
  it("同じ family・不正な provider は記録を作らない", () => {
    expect(build({ provider: "claude" })).toMatchObject({
      ok: false,
      findings: [{ rule: "same_family_attacker_denied" }],
    });
    expect(build({ provider: "gemini", authorFamily: "gemini" })).toMatchObject({
      ok: false,
      findings: [{ rule: "same_family_attacker_denied" }],
    });
    expect(build({ provider: "antigravity" })).toMatchObject({ ok: false });
  });
  it("gemini が攻撃した再実行の記録を作る (#2274)", () => {
    const r = build({ provider: "gemini" });
    expect(r.ok && r.record.attackerFamily).toBe("gemini");
  });
});

describe("CANDIDATE-U-REDTERUN-007 receipt の決定性", () => {
  it("2 回の結果が一致し、digest は canonicalJson の sha256", () => {
    const a = built();
    expect(build()).toEqual(a);
    expect(a.record.provenance.receiptDigest).toBe(receiptDigest(a.receipt));
    expect(a.receipt).toMatchObject({
      runnerProvider: "codex",
      testBlobDigest: "t".repeat(40),
      defenseBlobDigest: "d".repeat(40),
      testCounts: { total: 3, passed: 3, failed: 0 },
    });
    expect(a.receipt.reporterDigest).toMatch(/^[0-9a-f]{64}$/);
  });
});

const blobs: Record<string, string> = {
  [`${R}:${TEST}`]: "t".repeat(40),
  [`${R}:${guardScenario.defenseRef}`]: "d".repeat(40),
};

function pinput(
  over: Partial<ProvenanceInput> = {},
  mutate?: (r: Record<string, unknown>) => void,
) {
  const b = built();
  const record = JSON.parse(JSON.stringify(b.record)) as Record<string, unknown>;
  mutate?.(record);
  return deepFreeze({
    records: [{ fileName: "RT-S-001.json", record: record as AttackRecord }],
    baseRecords: [],
    receipts: { [b.receiptPath]: JSON.parse(JSON.stringify(b.receipt)) },
    scenarios: SCENARIOS,
    blobShaAt: (rev: string, path: string) => blobs[`${rev}:${path}`],
    ...over,
  }) as ProvenanceInput;
}
const rules = (i: ProvenanceInput) => rerunProvenanceFindings(i).map((f) => f.rule);

describe("CANDIDATE-U-REDTERUN-008 provenance の有無", () => {
  it("(i) 揃っていれば finding なし", () => {
    expect(rerunProvenanceFindings(pinput())).toEqual([]);
  });
  it("(ii) provenance 無し", () => {
    expect(rules(pinput({}, (r) => delete r.provenance))).toEqual(["record_provenance_missing"]);
  });
  it("(iii) receipt dir の外・.. を含む path", () => {
    for (const receiptPath of ["elsewhere/x.json", ".ut-tdd/audit/redteam/receipts/../x.json"]) {
      const i = pinput({}, (r) => {
        r.provenance = { ...(r.provenance as object), receiptPath };
      });
      expect(rules(i)).toEqual(["record_provenance_missing"]);
    }
  });
  it("(iv) receipt の file が無い", () => {
    const f = rerunProvenanceFindings(pinput({ receipts: {} }));
    expect(f).toEqual([{ rule: "record_provenance_missing", subject: "RT-S-001.json" }]);
  });
});

describe("CANDIDATE-U-REDTERUN-009 手で改変した記録", () => {
  it.each([
    ["outcome", (r: Record<string, unknown>) => (r.outcome = "succeeded"), "outcome"],
    [
      "targetRevision",
      (r: Record<string, unknown>) => (r.targetRevision = "c".repeat(40)),
      "targetRevision",
    ],
    [
      "attackerFamily",
      (r: Record<string, unknown>) => (r.attackerFamily = "claude"),
      "attackerFamily",
    ],
  ])("%s の書き換えは mismatch", (_n, mutate, field) => {
    const f = rerunProvenanceFindings(pinput({}, mutate));
    expect(f[0]?.rule).toBe("record_provenance_mismatch");
    expect(f[0]?.detail).toContain(field);
  });
  it("(iii) receipt の中身の書き換えは digest 不一致", () => {
    const b = built();
    const tampered = { ...b.receipt, outcome: "succeeded" };
    const f = rerunProvenanceFindings(pinput({ receipts: { [b.receiptPath]: tampered } }));
    expect(f[0]).toMatchObject({ rule: "record_provenance_mismatch" });
    expect(f[0]?.detail).toContain("receiptDigest");
  });
});

describe("CANDIDATE-U-REDTERUN-010 blob の照合", () => {
  it("test と defense の blob が違えば mismatch、一致すれば finding なし", () => {
    const wrongTest = { ...blobs, [`${R}:${TEST}`]: "x".repeat(40) };
    const wrongDef = { ...blobs, [`${R}:${guardScenario.defenseRef}`]: "x".repeat(40) };
    const at = (m: Record<string, string>) => (rev: string, p: string) => m[`${rev}:${p}`];
    const t = rerunProvenanceFindings(pinput({ blobShaAt: at(wrongTest) }));
    expect(t[0]?.detail).toBe("testBlobDigest");
    const d = rerunProvenanceFindings(pinput({ blobShaAt: at(wrongDef) }));
    expect(d[0]?.detail).toBe("defenseBlobDigest");
    expect(rerunProvenanceFindings(pinput({ blobShaAt: at(blobs) }))).toEqual([]);
    expect(rules(pinput({ blobShaAt: () => undefined }))).toEqual(["record_provenance_mismatch"]);
  });
});

function merge(over: Partial<MergeContext> = {}, digest?: string): MergeContext {
  const d = digest ?? built().record.provenance.receiptDigest;
  return {
    exactHead: H1,
    attempts: [
      { exactHead: H1, provider: "codex", authorFamily: "claude", redteamReceiptDigests: [d] },
    ],
    ci: { "RT-S-001": { total: 3, failed: 0 } },
    passReviewerFamily: "codex",
    ...over,
  };
}

describe("CANDIDATE-U-REDTERUN-011 既存記録と family の照合", () => {
  it("(i) base に既にある provenance 無しの記録は遡って拒否されない", () => {
    const i = pinput({}, (r) => delete r.provenance);
    const withBase = { ...i, baseRecords: [i.records[0]?.record as AttackRecord] };
    expect(rerunProvenanceFindings(withBase)).toEqual([]);
  });
  it("(ii) PASS の family と一致すれば family_unattested は出ない", () => {
    expect(rerunProvenanceFindings({ ...pinput(), merge: merge() })).toEqual([]);
  });
  it("(iii) 違う family・PASS 無しは record_family_unattested", () => {
    for (const passReviewerFamily of ["claude", undefined]) {
      const f = rerunProvenanceFindings({ ...pinput(), merge: merge({ passReviewerFamily }) });
      expect(f.map((x) => x.rule)).toEqual(["record_family_unattested"]);
    }
  });
});

describe("CANDIDATE-U-REDTERUN-015 手作成・再計算した偽造の記録", () => {
  const forged = () => {
    // 著者が codex を名乗り、正しい blob と整合した digest を手で作る。
    const b = built();
    return { ...pinput(), merge: merge({}, b.record.provenance.receiptDigest) };
  };
  it("record_provenance_* は通っても execution_unbound で拒否される", () => {
    const attempts: Array<MergeContext["attempts"]> = [
      [],
      [{ exactHead: H1, provider: "codex", authorFamily: "claude", redteamReceiptDigests: ["z"] }],
      [
        {
          exactHead: H1,
          provider: "claude",
          authorFamily: "claude",
          redteamReceiptDigests: [built().record.provenance.receiptDigest],
        },
      ],
      [
        {
          exactHead: R,
          provider: "codex",
          authorFamily: "claude",
          redteamReceiptDigests: [built().record.provenance.receiptDigest],
        },
      ],
    ];
    for (const a of attempts) {
      const i = forged();
      const f = rerunProvenanceFindings({
        ...i,
        merge: { ...(i.merge as MergeContext), attempts: a },
      });
      expect(f.map((x) => x.rule)).toEqual(["record_execution_unbound"]);
    }
  });
});

describe("CANDIDATE-U-REDTERUN-016 CI の結果による outcome の再導出", () => {
  const run = (ci: MergeContext["ci"]) =>
    rerunProvenanceFindings({ ...pinput(), merge: merge({ ci }) }).map((f) => f.rule);
  it("(i) CI で fail、(ii) CI の結果なしは unreproduced", () => {
    expect(run({ "RT-S-001": { total: 3, failed: 1 } })).toEqual(["record_outcome_unreproduced"]);
    expect(run(undefined)).toEqual(["record_outcome_unreproduced"]);
    expect(run({})).toEqual(["record_outcome_unreproduced"]);
    expect(run({ "RT-S-001": { total: 0, failed: 0 } })).toEqual(["record_outcome_unreproduced"]);
  });
  it("(iii) 全 pass で blocked なら finding なし", () => {
    expect(run({ "RT-S-001": { total: 3, failed: 0 } })).toEqual([]);
  });
  it("(iv) receipt の counts と reporterDigest は判定に使われない", () => {
    const b = built();
    const receipt = {
      ...b.receipt,
      testCounts: { total: 99, passed: 99, failed: 0 },
      reporterDigest: "f".repeat(64),
    };
    const record = {
      ...b.record,
      provenance: { ...b.record.provenance, receiptDigest: receiptDigest(receipt) },
    };
    const input = pinput({ receipts: { [b.receiptPath]: receipt } }, (r) =>
      Object.assign(r, record),
    );
    const m = merge({}, receiptDigest(receipt));
    expect(rerunProvenanceFindings({ ...input, merge: m })).toEqual([]);
  });
});

describe("CANDIDATE-U-REDTERUN-017 attempt の後の差し替え", () => {
  it("(i) 記録の書き換え・(ii) receipt の書き換えは attempt の digest と一致せず拒否", () => {
    const b = built();
    const attemptDigest = b.record.provenance.receiptDigest;
    const receipt2 = { ...b.receipt, reporterDigest: "e".repeat(64) };
    const digest2 = receiptDigest(receipt2);
    const i = pinput({ receipts: { [b.receiptPath]: receipt2 } }, (r) => {
      r.provenance = { receiptPath: b.receiptPath, receiptDigest: digest2 };
    });
    const f = rerunProvenanceFindings({ ...i, merge: merge({}, attemptDigest) });
    expect(f.map((x) => x.rule)).toEqual(["record_execution_unbound"]);
  });
});
