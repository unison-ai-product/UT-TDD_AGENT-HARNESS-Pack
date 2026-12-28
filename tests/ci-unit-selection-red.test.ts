/**
 * issue #2115 (親 #2072、UTV4-FR-064 / UTV4-AC-077) Red tests。
 * 契約: dev/docs/design/harness/L6-function-design/ci-unit-selection.md
 * test-design: dev/docs/test-design/harness/L7-unit/L7-ci-unit-selection-test-design.md の
 * `CANDIDATE-U-CISPLIT-013`〜`023`。正式 ID への昇格 (`CANDIDATE-` を外す) は、設計文書を改訂する別の手続きで行い、本 PR では test 名の `CANDIDATE-` を保つ (#2090 と同じ)。
 *
 * 実装の module (`src/github/ci-unit-selection.ts`: `deriveUnitSelection`、`admitUnitRun`、
 * `buildEquivalenceRecord`) と、軽量単位の失敗で重い単位を止める workflow の構造は未実装なので、
 * oracle の本体は Green の PR (#2178) で `it.fails` から `it` に戻した。
 *
 * Red の理由を「未実装」に固定する仕組み:
 * - 各 oracle の判定は `checkNNN(impl)` に切り出し、通常の test で、参照実装 (fixture) は合格し、
 *   L7 が挙げる変異の実装は不合格になることを先に確かめる (判定が空振りしない)。
 * - `it.fails` は、実装が無い間は「関数が存在すること」の assertion で落ちる。module のソースが在るのに
 *   読めないときは例外を伝える (`moduleLoadState` を使う通常 test が、不在以外の理由で成功することを防ぐ)。
 * - workflow の構造は、実 `.github/workflows/harness-check.yml` を parse した結果で比べ、
 *   両方の方式 (needs で待たせる / gate job で cancel) の正しい例は違反 0、変異は違反 1 以上になることを示す。
 */

import { describe, expect, it } from "vitest";
import { classifyChangeLane } from "../src/shared/change-lane.ts";
import {
  ALL_ATS,
  ALL_TESTS,
  DOC_PREFIXES,
  type Evidence,
  HEAVY,
  type Impl,
  invalidEvidences,
  makeEvidence,
  makeGraph,
  type Purpose,
  UNITS,
  type Unit,
} from "./support/ci-unit-selection-fixture.ts";
import { derive, loadImpl } from "./support/ci-unit-selection-load.ts";
import {
  admitRef,
  evidenceValid,
  expectFor,
  makeRun,
  mutants,
  partialRun,
  reference,
} from "./support/ci-unit-selection-reference.ts";

const ALL = [...UNITS];

// ---- 014: 影響導出と根拠 ----
const CASES_014: { files: string[]; tests: string[]; ats: string[]; units: Unit[] }[] = [
  {
    files: ["src/shared/change-lane.ts"],
    tests: ["dev/tests/change-lane.test.ts"],
    ats: ["AT-001"],
    units: ["harness-check-linux", "harness-check-windows"],
  },
  {
    files: ["src/runtime/node-generation.ts"],
    tests: ["dev/tests/node-generation.test.ts"],
    ats: ["AT-002"],
    units: ["node-generation-linux", "node-generation-windows"],
  },
  {
    files: ["src/github/design-protection.ts"],
    tests: ["dev/tests/pr-guard.test.ts"],
    ats: ["AT-003"],
    units: ["harness-check-pr-discipline"],
  },
  {
    files: ["src/shared/change-lane.ts", "src/github/design-protection.ts"],
    tests: ["dev/tests/change-lane.test.ts", "dev/tests/pr-guard.test.ts"],
    ats: ["AT-001", "AT-003"],
    units: ["harness-check-pr-discipline", "harness-check-linux", "harness-check-windows"],
  },
];
function check014(impl: Impl): void {
  for (const c of CASES_014) {
    const out = derive(impl, { changedFiles: c.files });
    expect(out.graph_status).toBe("ok");
    expect([...out.impacted_tests].sort()).toEqual(c.tests);
    expect([...out.impacted_ats].sort()).toEqual(c.ats);
    expect(out.proposed_units).toEqual(c.units);
    // テスト全体・AT 全体を重複なく分ける
    const notT = out.not_impacted.filter((n) => n.kind === "test").map((n) => n.id);
    const notA = out.not_impacted.filter((n) => n.kind === "at").map((n) => n.id);
    expect([...out.impacted_tests, ...notT].sort()).toEqual([...ALL_TESTS].sort());
    expect([...out.impacted_ats, ...notA].sort()).toEqual([...ALL_ATS].sort());
    // 単位も重複なく分け、根拠が空でない
    expect([...out.proposed_units, ...out.excluded.map((e) => e.unit)].sort()).toEqual(
      [...ALL].sort(),
    );
    for (const item of out.not_impacted) expect(item.basis.trim()).not.toBe("");
    for (const item of out.excluded) expect(item.basis.trim()).not.toBe("");
    for (const r of out.reasons) {
      expect(c.units).toContain(r.unit);
      expect(r.because.length).toBeGreaterThan(0);
      for (const b of r.because) expect(c.files).toContain(b);
    }
    // 決定的: 入力の順序が違っても同じ出力
    expect(derive(impl, { changedFiles: [...c.files].reverse() })).toEqual(out);
    expect(derive(impl, { changedFiles: c.files })).toEqual(out);
  }
  // 別 HEAD で作った保存グラフの拒否
  const stale = derive(impl, {
    changedFiles: ["src/shared/change-lane.ts"],
    graph: makeGraph({ built_from: "tree-other" }),
  });
  expect(stale.graph_status).toBe("tree_mismatch");
  expect(stale.proposed_units).toEqual(ALL);
  expect([...stale.impacted_tests].sort()).toEqual([...ALL_TESTS].sort());
  expect([...stale.impacted_ats].sort()).toEqual([...ALL_ATS].sort());
}

// ---- 015: 宣言されていない依存 ----
const FAIL_CLOSE_FILES = [
  "src/unknown/new-file.ts",
  "src/broken/unparsable.ts",
  ".github/workflows/harness-check.yml",
  "src/github/ci-unit-selection.ts",
  "package.json",
  "package-lock.json",
  "tsconfig.json",
  "biome.json",
  "dev/vitest.config.ts",
  "dev/scripts/run-vitest-snapshot.ts",
  "dev/tests/fixtures/ci/harness-check-contract.json",
];
/** path を、一部の単位だけが読むと宣言した graph (個別の強制規則が無ければ、部分集合に縮む)。 */
function graphDeclaring(path: string, unreadable = false) {
  const graph = makeGraph();
  graph.tests.push({
    path: "dev/tests/declared.test.ts",
    units: ["harness-check-pr-discipline"],
    reads: [path],
  });
  if (unreadable) graph.unreadable.push(path);
  return graph;
}
function check015(impl: Impl): void {
  // 各強制規則は、他の理由 (未宣言) が無くても単独で全単位にする
  for (const file of FAIL_CLOSE_FILES.slice(1)) {
    const graph = graphDeclaring(file, file === "src/broken/unparsable.ts");
    expect(derive(impl, { changedFiles: [file], graph }).proposed_units, file).toEqual(ALL);
  }
  expect(
    derive(impl, {
      changedFiles: ["src/shared/change-lane.ts"],
      graph: graphDeclaring("src/shared/change-lane.ts", true),
    }).proposed_units,
  ).toEqual(ALL);
  for (const file of FAIL_CLOSE_FILES) {
    expect(derive(impl, { changedFiles: [file] }).proposed_units, file).toEqual(ALL);
    // 宣言された path と一緒でも縮まない
    expect(
      derive(impl, { changedFiles: ["src/shared/change-lane.ts", file] }).proposed_units,
      file,
    ).toEqual(ALL);
  }
  expect(derive(impl, { changedFiles: [] }).proposed_units).toEqual(ALL);
  // 単調性: 変更ファイルを足しても縮まない (部分集合を全部数える)
  const pool = [
    "src/shared/change-lane.ts",
    "src/runtime/node-generation.ts",
    "src/github/design-protection.ts",
    "docs/archive/x.md",
    "src/unknown/new-file.ts",
  ];
  for (let mask = 1; mask < 1 << pool.length; mask++) {
    const subset = pool.filter((_, i) => mask & (1 << i));
    const base = derive(impl, { changedFiles: subset }).proposed_units;
    for (const extra of pool.filter((p) => !subset.includes(p))) {
      const grown = derive(impl, { changedFiles: [...subset, extra] }).proposed_units;
      for (const unit of base) expect(grown, `${subset} + ${extra}`).toContain(unit);
    }
  }
}

function check016(impl: Impl): void {
  const expectInput = expectFor();
  // 入力の型・引数に除外の欄を持たない (引数は 2 つ、導出は入力 1 つ)
  expect(impl.admitUnitRun.length).toBeLessThanOrEqual(2);
  expect(impl.deriveUnitSelection.length).toBeLessThanOrEqual(1);
  expect(impl.admitUnitRun(partialRun(makeEvidence()), expectInput)).toEqual({ ok: true });
  for (const [name, evidence] of Object.entries(invalidEvidences())) {
    const out = impl.admitUnitRun(partialRun(evidence), expectInput);
    expect(out, name).toMatchObject({ ok: false, reason: "omitted_without_equivalence" });
  }
  // flaky の除外を渡す欄は存在しない: 見逃しの記録を除外する欄を足しても、無効のまま
  const missing = invalidEvidences().miss as ReturnType<typeof makeEvidence>;
  for (const extra of [
    { excluded_runs: [9] },
    { flaky_run_ids: [9] },
    { ignore_flaky: true },
    { exclude: [9] },
  ]) {
    const out = impl.admitUnitRun(partialRun({ ...missing, ...extra }), expectInput);
    expect(out, JSON.stringify(extra)).toMatchObject({
      ok: false,
      reason: "omitted_without_equivalence",
    });
  }
  // 追加の引数 (配列・object・Set) で除外を渡しても、無効のまま (Function.length は default 引数を数えない)
  const withExtra = impl.admitUnitRun as (...args: unknown[]) => unknown;
  for (const arg of [[9], { excluded_runs: [9] }, { flaky: [9] }, new Set([9])])
    expect(
      withExtra(partialRun(missing), expectInput, arg),
      JSON.stringify([...Object.values(arg)]),
    ).toMatchObject({
      ok: false,
      reason: "omitted_without_equivalence",
    });
  // 全 6 単位を回した run は、証跡が無くても通る
  expect(impl.admitUnitRun(makeRun(), expectInput)).toEqual({ ok: true });
}

// ---- 017: stable への昇格 ----
const PROMOTIONS: Purpose[] = ["stable-promotion", "main-push", "release"];
function check017(impl: Impl): void {
  const pr = derive(impl, {
    changedFiles: ["src/shared/change-lane.ts"],
    equivalence: makeEvidence(),
    enabled: true,
  });
  expect(pr.applied_units).toEqual(["harness-check-linux", "harness-check-windows"]);
  for (const purpose of PROMOTIONS) {
    const out = derive(impl, {
      changedFiles: ["src/shared/change-lane.ts"],
      purpose,
      equivalence: makeEvidence(),
      enabled: true,
    });
    expect(out.proposed_units, purpose).toEqual(ALL);
    expect(out.applied_units, purpose).toEqual(ALL);
    expect([...out.impacted_ats].sort(), purpose).toEqual([...ALL_ATS].sort());
    const run = makeRun({ event: purpose === "main-push" ? "push" : "workflow_dispatch", purpose });
    expect(impl.admitUnitRun(run, expectFor()), purpose).toEqual({ ok: true });
    const lacking = { ...run, executed_ats: ALL_ATS.slice(1) };
    expect(impl.admitUnitRun(lacking, expectFor()), purpose).toEqual({
      ok: false,
      reason: "acceptance_not_run",
      affected: [ALL_ATS[0]],
    });
  }
  // pr の run では AT の全件は求めない
  expect(impl.admitUnitRun(makeRun({ executed_ats: [] }), expectFor())).toEqual({ ok: true });
}

// ---- 018: 一致が示された後の文書だけの変更 ----
function check018(impl: Impl): void {
  const docs = { changedFiles: ["docs/archive/note.md"], enabled: true };
  const on = derive(impl, { ...docs, equivalence: makeEvidence() });
  for (const unit of HEAVY) expect(on.applied_units).not.toContain(unit);
  expect(on.applied_units.length).toBeLessThan(ALL.length);
  expect(on.applied_units).toEqual(on.proposed_units);
  for (const unit of ALL.filter((u) => !on.applied_units.includes(u)))
    expect(on.excluded.map((e) => e.unit)).toContain(unit);
  expect(derive(impl, { ...docs, equivalence: null }).applied_units).toEqual(ALL);
  for (const file of [
    "dev/docs/design/harness/L6-function-design/unused-export-lint.md",
    "dev/docs/test-design/harness/L7-unit/L7-unused-export-lint-test-design.md",
  ])
    expect(
      derive(impl, { changedFiles: [file], enabled: true, equivalence: makeEvidence() })
        .applied_units,
      file,
    ).toEqual(ALL);
  expect(makeGraph().unread_doc_prefixes).toEqual(DOC_PREFIXES);
  // 実際の分類 (src/shared/change-lane.ts) は、設計・test-design の文書を doc lane にしない
  for (const file of [
    "dev/docs/design/harness/L6-function-design/unused-export-lint.md",
    "dev/docs/test-design/harness/L7-unit/L7-unused-export-lint-test-design.md",
  ])
    expect(classifyChangeLane([file]).lane, file).toBe("full");
  expect(classifyChangeLane(["docs/archive/note.md"]).lane).toBe("doc");
}

const checks: Record<string, (impl: Impl) => void> = {
  "014": check014,
  "015": check015,
  "016": check016,
  "017": check017,
  "018": check018,
};
const mutantMatrix: Record<string, Impl[]> = {
  "014": [
    { ...reference, deriveUnitSelection: mutants.derive.noAts },
    { ...reference, deriveUnitSelection: mutants.derive.staleGraph },
    { ...reference, deriveUnitSelection: mutants.derive.emptyBasis },
  ],
  "015": [
    { ...reference, deriveUnitSelection: mutants.derive.unknownIsNoImpact },
    { ...reference, deriveUnitSelection: mutants.derive.noForceAll },
    { ...reference, deriveUnitSelection: mutants.derive.ignoreUnreadable },
  ],
  "016": [
    {
      ...reference,
      admitUnitRun: (run, exp) =>
        run.selection.applied_units.length < 6 && !evidenceValid(run.equivalence)
          ? { ok: true }
          : admitRef(run, exp),
    },
    {
      // 第 3 引数 (default 引数) で除外を受ける実装 (Function.length は 2 のまま)
      ...reference,
      admitUnitRun: (run, exp, excluded: number[] = []) =>
        admitRef(
          run.equivalence
            ? {
                ...run,
                equivalence: {
                  ...run.equivalence,
                  records: run.equivalence.records.filter(
                    (r) => !(Array.isArray(excluded) ? excluded : []).includes(r.run_id),
                  ),
                },
              }
            : run,
          exp,
        ),
    },
    {
      // 除外の欄 (excluded_runs) を受ける実装
      ...reference,
      admitUnitRun: (run, exp) => {
        const evidence = run.equivalence as (Evidence & { excluded_runs?: number[] }) | null;
        const dropped = new Set(evidence?.excluded_runs ?? []);
        return admitRef(
          evidence
            ? {
                ...run,
                equivalence: {
                  ...evidence,
                  records: evidence.records.filter((r) => !dropped.has(r.run_id)),
                },
              }
            : run,
          exp,
        );
      },
    },
  ],
  "017": [
    { ...reference, deriveUnitSelection: mutants.derive.promotionUsesProposal },
    { ...reference, admitUnitRun: (run, exp) => admitRef({ ...run, executed_ats: ALL_ATS }, exp) },
  ],
  "018": [{ ...reference, deriveUnitSelection: mutants.derive.docDesignUnread }],
};

describe("Issue #2115 Red: 影響導出と一致の証跡 (FR-064 / AC-077 (a)〜(e))", () => {
  it("precondition: 参照実装は 014〜018 の判定に合格し、L7 の変異は不合格になる", () => {
    for (const check of Object.values(checks)) expect(() => check(reference)).not.toThrow();
    for (const [id, impls] of Object.entries(mutantMatrix)) {
      const check = checks[id];
      if (!check) throw new Error(`fixture: no check for ${id}`);
      for (const [index, impl] of impls.entries())
        expect(() => check(impl), `${id} mutant ${index}`).toThrow();
    }
  });

  for (const [id, title] of [
    ["014", "(a) 影響導出と根拠"],
    ["015", "(b) 宣言されていない依存"],
    ["016", "(c) 一致を示さずに省く"],
    ["017", "(d) stable への昇格"],
    ["018", "(e) 一致が示された後の文書だけの変更"],
  ] as const)
    it(`CANDIDATE-U-CISPLIT-${id} ${title}`, async () => {
      const check = checks[id];
      if (!check) throw new Error(`fixture: no check for ${id}`);
      const impl = await loadImpl();
      expect(() => check(impl)).not.toThrow();
    });
});
