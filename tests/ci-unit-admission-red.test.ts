/**
 * issue #2115 (親 #2072、UTV4-FR-064 / UTV4-AC-077) Red tests。本 file は 013 と 019〜023。
 * 契約: dev/docs/design/harness/L6-function-design/ci-unit-selection.md
 * test-design: dev/docs/test-design/harness/L7-unit/L7-ci-unit-selection-test-design.md の
 * `CANDIDATE-U-CISPLIT-013`、`019`〜`023`。正式 ID への昇格 (`CANDIDATE-` を外す) は、設計文書を改訂する別の手続きで行い、
 * 本 PR では test 名の `CANDIDATE-` を保つ (#2090 と同じ)。014〜018 は `ci-unit-selection-red.test.ts`、
 * fixture の健全性は `ci-unit-selection-health.test.ts`。
 *
 * 実装の module (`src/github/ci-unit-selection.ts`: `deriveUnitSelection`、`admitUnitRun`) と、軽量単位の失敗で重い単位を止める
 * workflow の構造は未実装なので、oracle の本体は Green の PR (#2178) で `it.fails` から `it` に戻した。
 * Red の理由は「未実装」に固定する: 関数が存在しないこと (module が在るのに読めないときは例外を伝える) と、
 * workflow に機構が無いことで落ちる。判定が空振りしないことは、参照実装と変異による通常 test で示す。
 */
import { describe, expect, it } from "vitest";
import {
  aggregateAdmissionViolations,
  failFastViolations,
  shadowViolations,
} from "./support/ci-fail-fast-fixture.ts";
import { workflow } from "./support/ci-job-split-fixture.ts";
import {
  HEAD_TREE,
  type Impl,
  makeEvidence,
  makeGraph,
  type RuleInputs,
  SHA,
  UNITS,
  type Unit,
} from "./support/ci-unit-selection-fixture.ts";
import { classifyWith, loadImpl } from "./support/ci-unit-selection-load.ts";
import {
  admitRef,
  allUnitsSelection,
  docExpected,
  expectFor,
  fullExpected,
  makeRun,
  mutants,
  partialRun,
  partialSelection,
  recordRef,
  reference,
  withResult,
} from "./support/ci-unit-selection-reference.ts";

// ---- 013: fail-fast (構造) ----
function check013(wf: typeof workflow): void {
  expect(failFastViolations(wf)).toEqual([]);
}

// ---- 019: main への merge 後・リリースの前 ----
function check019(impl: Impl): void {
  for (const event of ["push", "workflow_dispatch", "schedule"])
    expect(classifyWith(event, ["docs/archive/note.md"]).lane, event).toBe("full");
  expect(classifyWith("pull_request", ["docs/archive/note.md"]).lane).toBe("doc");
  const partial = partialRun(makeEvidence());
  for (const [event, purpose] of [
    ["push", "pr"],
    ["workflow_dispatch", "pr"],
    ["schedule", "pr"],
    ["pull_request", "main-push"],
    ["pull_request", "release"],
    ["pull_request", "stable-promotion"],
  ] as const)
    expect(
      impl.admitUnitRun({ ...partial, event, purpose }, expectFor()),
      `${event}/${purpose}`,
    ).toMatchObject({
      ok: false,
      reason: "partial_units_on_full_required",
    });
  expect(impl.admitUnitRun(makeRun({ event: "push", purpose: "main-push" }), expectFor())).toEqual({
    ok: true,
  });
}

// ---- 020: 別 HEAD・別 attempt の単位結果 ----
function check020(impl: Impl): void {
  const base = makeRun();
  const other = "d".repeat(40);
  const bad: Record<string, ReturnType<typeof makeRun>> = {
    "one unit has another HEAD": withResult(base, "harness-check-static", { head_sha: other }),
    "one unit has another attempt": withResult(base, "node-generation-linux", { run_attempt: 1 }),
    "one unit has another run": withResult(base, "harness-check-windows", { run_id: 99 }),
    "run attempt differs": { ...base, run_attempt: 1 },
    "run head differs": { ...base, head_sha: other },
    "all units are the old attempt": {
      ...base,
      results: base.results.map((r) => ({ ...r, run_attempt: 1 })),
    },
    "head is not 40 lower hex": withResult(base, "harness-check-linux", {
      head_sha: SHA.toUpperCase(),
    }),
    "short head": withResult(base, "harness-check-linux", { head_sha: "abc123" }),
  };
  for (const [name, run] of Object.entries(bad))
    expect(impl.admitUnitRun(run, expectFor()), name).toMatchObject({
      ok: false,
      reason: "unit_head_mismatch",
    });
  // 他の reason より先に判定する (部分実行・AT 不足・件数不足が同時でも)
  const compound = {
    ...partialRun(null),
    event: "push",
    purpose: "release" as const,
    executed_ats: [],
    executed: [],
    run_attempt: 1,
  };
  expect(impl.admitUnitRun(compound, expectFor())).toMatchObject({
    ok: false,
    reason: "unit_head_mismatch",
  });
  expect(impl.admitUnitRun(base, expectFor())).toEqual({ ok: true });
}

// ---- 021: テストの件数 ----
const LAST = (xs: string[]) => xs.slice(0, -1);
function check021(impl: Impl): void {
  const ok = (run: ReturnType<typeof makeRun>, expected = fullExpected()) =>
    impl.admitUnitRun(run, expectFor(expected));
  const shrunk = { ok: false, reason: "denominator_shrunk" };
  expect(ok(makeRun())).toEqual({ ok: true });
  expect(ok(makeRun({}, docExpected()), docExpected())).toEqual({ ok: true });
  const mutate = (fn: (e: ReturnType<typeof fullExpected>) => void) => {
    const executed = fullExpected();
    fn(executed);
    return makeRun({ executed });
  };
  const windows = (e: ReturnType<typeof fullExpected>) => {
    const found = e.find((x) => x.unit === "harness-check-windows");
    if (!found) throw new Error("fixture: windows entry");
    return found;
  };
  const linux = (e: ReturnType<typeof fullExpected>) => {
    const found = e.find((x) => x.unit === "harness-check-linux");
    if (!found) throw new Error("fixture: linux entry");
    return found;
  };
  // 合計は期待以上でも、Windows の組が 1 ファイル足りなければ不足
  const total = mutate((e) => {
    windows(e).files = LAST(windows(e).files.map((f) => f.path)).map((path) => ({
      path,
      cases: 3,
    }));
  });
  expect(ok(total)).toMatchObject(shrunk);
  const fewerCases = mutate((e) => {
    const f = linux(e).files[0];
    if (f) f.cases = 2;
  });
  expect(ok(fewerCases)).toMatchObject(shrunk);
  expect(ok(mutate((e) => e.splice(e.indexOf(linux(e)), 1)))).toMatchObject(shrunk);
  expect(
    ok(
      mutate((e) => {
        linux(e).files = [];
      }),
    ),
  ).toMatchObject(shrunk);
  const docMissing = makeRun(
    { executed: docExpected().filter((x) => x.unit !== "harness-check-static") },
    docExpected(),
  );
  expect(ok(docMissing, docExpected())).toMatchObject(shrunk);
  // executed 自体の欠落・読めない入力・files の欠落は、実行記録が無いので不足
  for (const broken of [
    undefined,
    null,
    "garbage",
    {},
    [{ unit: "harness-check-linux", env: "linux", lane: "full" }],
  ])
    expect(ok({ ...makeRun(), executed: broken as never }), JSON.stringify(broken)).toMatchObject(
      shrunk,
    );
  // 期待が空の組で何かが実行されていても拒否しない
  const extra = mutate((e) => {
    e.push({
      unit: "harness-check-pr-discipline",
      env: "linux",
      lane: "full",
      files: [{ path: "dev/tests/x.test.ts", cases: 1 }],
    });
  });
  expect(ok(extra)).toEqual({ ok: true });
}
// ---- 022: 影響ありの単位を回さない ----
function check022(impl: Impl): void {
  const proposed: Unit[] = ["harness-check-linux", "harness-check-windows"];
  const make = (patch: Partial<Record<Unit, "skipped" | "missing" | "success">>) => {
    const run = makeRun({ selection: partialSelection(proposed), equivalence: makeEvidence() });
    const results = run.results
      .filter((r) => patch[r.unit as Unit] !== "missing")
      .map((r) => ({
        ...r,
        result:
          patch[r.unit as Unit] ?? (proposed.includes(r.unit as Unit) ? "success" : "skipped"),
      }));
    return { ...run, results };
  };
  expect(impl.admitUnitRun(make({}), expectFor())).toEqual({ ok: true });
  for (const kind of ["skipped", "missing"] as const)
    expect(impl.admitUnitRun(make({ "harness-check-windows": kind }), expectFor())).toEqual({
      ok: false,
      reason: "affected_unit_not_run",
      affected: ["harness-check-windows"],
    });
  // 全単位を適用した run でも、非 PR の run でも、proposed の単位が skipped か欠落なら拒否する (L6 §13 の表)
  const full = makeRun();
  expect(
    impl.admitUnitRun(withResult(full, "harness-check-static", { result: "skipped" }), expectFor()),
  ).toEqual({
    ok: false,
    reason: "affected_unit_not_run",
    affected: ["harness-check-static"],
  });
  const push = makeRun({ event: "push", purpose: "main-push" });
  expect(
    impl.admitUnitRun(withResult(push, "harness-check-linux", { result: "skipped" }), expectFor()),
  ).toMatchObject({ ok: false, reason: "affected_unit_not_run" });
  // 集約 job が受け入れを node の command として呼び、失敗を握り潰さず、期待を workflow から作らない
  expect(aggregateAdmissionViolations(workflow)).toEqual([]);
}

// ---- 023: shadow mode の不変条件 ----
const RULE: RuleInputs = {
  selection_source: "export function deriveUnitSelection() {}",
  mapping: { "dev/tests/a.test.ts": ["harness-check-linux"] },
  workflow_jobs: { "harness-check-linux": { needs: ["classify"] } },
};
const RESULTS = UNITS.map((unit, i) => ({
  unit,
  result: ["success", "failure", "cancelled", "skipped", "success", "failure"][i] as string,
}));
const DENOMINATORS = UNITS.map((unit, i) => ({
  unit,
  test_files: i + 1,
  test_cases: (i + 1) * 10,
}));
function check023Pure(impl: Impl): void {
  // 記録を書く関数 (名前は fixture が置いた。L6 §12.1 の記録を返す)
  expect(impl.buildEquivalenceRecord).toBeTypeOf("function");
  // valid evidence でも、enabled = false なら実行する単位は全 6 つのまま
  const derived = impl.deriveUnitSelection({
    changedFiles: ["src/shared/change-lane.ts"],
    head_tree: HEAD_TREE,
    graph: makeGraph(),
    purpose: "pr",
    equivalence: makeEvidence(),
    enabled: false,
  });
  expect(derived.proposed_units).toEqual(["harness-check-linux", "harness-check-windows"]);
  expect(derived.applied_units).toEqual([...UNITS]);
  const selection = allUnitsSelection();
  const build = (head: string, rule: RuleInputs) =>
    impl.buildEquivalenceRecord({
      head_sha: head,
      run_id: 100,
      run_attempt: 2,
      selection,
      results: RESULTS,
      denominators: DENOMINATORS,
      rule_inputs: rule,
    });
  const record = build(SHA, RULE);
  expect(record).toMatchObject({ head_sha: SHA, run_id: 100, run_attempt: 2 });
  expect(record.rule_digest).toMatch(/^[0-9a-f]{64}$/);
  expect(record.proposed_units).toEqual(selection.proposed_units);
  // 実結果と件数が、入力どおりに記録される (全 success・空に固定しない)
  expect(record.results).toEqual(RESULTS);
  expect(record.denominators).toEqual(DENOMINATORS);
  expect(build("e".repeat(40), RULE).rule_digest).toBe(record.rule_digest);
  for (const [key, value] of [
    ["selection_source", "export function deriveUnitSelection() { return 1; }"],
    ["mapping", { "dev/tests/a.test.ts": ["harness-check-windows"] }],
    ["workflow_jobs", { "harness-check-linux": { needs: [] } }],
  ] as const)
    expect(build(SHA, { ...RULE, [key]: value }).rule_digest, key).not.toBe(record.rule_digest);
}
function check023(impl: Impl): void {
  check023Pure(impl);
  // 実 workflow は選択を shadow で node の command として呼び、enabled に true を渡さない
  expect(shadowViolations(workflow)).toEqual([]);
}

const checks: Record<string, (impl: Impl) => void> = {
  "019": check019,
  "020": check020,
  "021": check021,
  "022": check022,
  "023": check023,
};
const mutantMatrix: Record<string, Impl[]> = {
  "019": [
    {
      ...reference,
      admitUnitRun: (run, exp) =>
        run.event !== "pull_request"
          ? admitRef({ ...run, event: "pull_request" }, exp)
          : admitRef(run, exp),
    },
  ],
  "020": [
    {
      ...reference,
      admitUnitRun: (run, exp) =>
        admitRef(
          { ...run, results: run.results.map((r) => ({ ...r, run_attempt: exp.run_attempt })) },
          exp,
        ),
    },
  ],
  "021": [
    {
      // executed が配列でないと、不足を見ずに通す実装
      ...reference,
      admitUnitRun: (run, exp) => (Array.isArray(run.executed) ? admitRef(run, exp) : { ok: true }),
    },
    {
      ...reference,
      admitUnitRun: (run, exp) => {
        const sum = (es: { files: unknown[] }[]) => es.reduce((n, e) => n + e.files.length, 0);
        return sum(run.executed) >= sum(exp.expected) ? { ok: true } : admitRef(run, exp);
      },
    },
  ],
  "022": [
    {
      ...reference,
      admitUnitRun: (run, exp) =>
        admitRef({ ...run, selection: { ...run.selection, proposed_units: [] } }, exp),
    },
  ],
  "023": [
    {
      ...reference,
      buildEquivalenceRecord: (input) => ({
        ...recordRef(input),
        rule_digest: recordRef({
          ...input,
          rule_inputs: { ...input.rule_inputs, workflow_jobs: input.head_sha },
        }).rule_digest,
      }),
    },
    { ...reference, buildEquivalenceRecord: (input) => ({ ...recordRef(input), rule_digest: "" }) },
    {
      ...reference,
      buildEquivalenceRecord: (input) => ({
        ...recordRef(input),
        results: input.results.map((r) => ({ ...r, result: "success" })),
      }),
    },
    {
      ...reference,
      buildEquivalenceRecord: (input) => ({ ...recordRef(input), denominators: [] }),
    },
    { ...reference, deriveUnitSelection: mutants.derive.ignoresEnabledFlag },
  ],
};
describe("Issue #2115 Red: 単位の結果の受け入れと workflow の構造 (FR-064 / AC-077 (g)〜(j))", () => {
  it("precondition: 参照実装は 020・021・023 (純関数の部分) の判定に合格し、L7 の変異は不合格になる", () => {
    const pure: Record<string, (impl: Impl) => void> = {
      "020": check020,
      "021": check021,
      "023": check023Pure,
    };
    for (const id of ["020", "021", "023"]) {
      const check = pure[id];
      if (!check) throw new Error(`fixture: no check for ${id}`);
      expect(() => check(reference), id).not.toThrow();
      for (const [index, impl] of (mutantMatrix[id] ?? []).entries())
        expect(() => check(impl), `${id} mutant ${index}`).toThrow();
    }
  });

  it("precondition: 019 / 022 の純関数の部分は参照実装に合格し、変異は不合格になる", () => {
    // 019 の classify と 022 / 023 の実 workflow の部分は、実装に依存するため参照実装の対象外。
    const partialOnly = (impl: Impl) => {
      const partial = partialRun(makeEvidence());
      for (const [event, purpose] of [
        ["push", "pr"],
        ["pull_request", "release"],
      ] as const)
        expect(impl.admitUnitRun({ ...partial, event, purpose }, expectFor())).toMatchObject({
          ok: false,
          reason: "partial_units_on_full_required",
        });
    };
    expect(() => partialOnly(reference)).not.toThrow();
    expect(() => partialOnly(mutantMatrix["019"]?.[0] as Impl)).toThrow();
    const proposed: Unit[] = ["harness-check-linux", "harness-check-windows"];
    const run = makeRun({ selection: partialSelection(proposed), equivalence: makeEvidence() });
    const notRun = {
      ...run,
      results: run.results.map((r) => ({
        ...r,
        result: r.unit === "harness-check-windows" ? "skipped" : r.result,
      })),
    };
    for (const impl of [reference, ...(mutantMatrix["022"] ?? [])]) {
      const out = impl.admitUnitRun(notRun, expectFor());
      expect(out.ok === false && out.reason === "affected_unit_not_run").toBe(impl === reference);
    }
  });

  it("CANDIDATE-U-CISPLIT-013 (AC-077 外、FR-064 本文): 軽量単位の失敗で重い単位を止める構造", () => {
    check013(workflow);
  });

  for (const [id, title] of [
    ["019", "(g) main への merge 後・リリースの前"],
    ["020", "(h) 別 HEAD・別 attempt の単位結果"],
    ["021", "(i) テストの件数"],
    ["022", "(j) 影響ありの単位を回さない"],
    ["023", "shadow mode の不変条件"],
  ] as const)
    it(`CANDIDATE-U-CISPLIT-${id} ${title}`, async () => {
      const check = checks[id];
      if (!check) throw new Error(`fixture: no check for ${id}`);
      const impl = await loadImpl();
      expect(() => check(impl)).not.toThrow();
    });
});
