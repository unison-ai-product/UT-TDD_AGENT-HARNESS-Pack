import { createHash } from "node:crypto";
import { dualRootDirs } from "../../src/shared/dual-root-docs.ts";
import {
  type AdmitResult,
  ALL_ATS,
  ALL_TESTS,
  type Evidence,
  type EvidenceRecord,
  type ExecutedEntry,
  type ExpectInput,
  HEAD_TREE,
  type Impl,
  makeGraph,
  type RuleInputs,
  type RunInput,
  SHA,
  UNITS,
  type Unit,
  type UnitResult,
  type UnitSelection,
} from "./ci-unit-selection-fixture.ts";

/** 参照実装 (L6 の規則どおり)・L7 の変異・run の builder。oracle の判定が空振りしないことを示すためだけにある。 */

function sorted(values: string[]): string[] {
  return [...new Set(values)].sort();
}
const inOrder = (units: Set<Unit>): Unit[] => UNITS.filter((u) => units.has(u));
const FORCE_ALL = [
  /^\.github\//,
  /^src\/github\/ci-unit-selection\.ts$/,
  /^package\.json$/,
  /^package-lock\.json$/,
  /^tsconfig[^/]*\.json$/,
  /^biome\.jsonc?$/,
  /^(?:dev\/)?vitest[^/]*\.(ts|mts|js)$/,
  /^dev\/scripts\//,
  /^dev\/tests\/fixtures\/ci\//,
];

export function evidenceValid(evidence: Evidence | null): boolean {
  if (!evidence) return false;
  const { min_runs, min_failed_runs } = evidence.thresholds ?? {};
  if (typeof min_runs !== "number" || typeof min_failed_runs !== "number") return false;
  const current = evidence.records.filter((r) => r.rule_digest === evidence.current_rule_digest);
  const failedRuns = current.filter((r) => r.results.some((x) => x.result === "failure"));
  const miss = current.some((r) =>
    r.results.some((x) => x.result === "failure" && !r.proposed_units.includes(x.unit)),
  );
  return !miss && current.length >= min_runs && failedRuns.length >= min_failed_runs;
}

export interface DeriveFlaws {
  noAts?: boolean;
  staleGraph?: boolean;
  emptyBasis?: boolean;
  unknownIsNoImpact?: boolean;
  docDesignUnread?: boolean;
  promotionUsesProposal?: boolean;
  noForceAll?: boolean;
  ignoreUnreadable?: boolean;
  ignoresEnabledFlag?: boolean;
}
export function makeDerive(flaws: DeriveFlaws = {}): Impl["deriveUnitSelection"] {
  return (input) => {
    const graph = input.graph;
    const mismatch = !flaws.staleGraph && graph.built_from !== input.head_tree;
    const prefixes = flaws.docDesignUnread
      ? [...graph.unread_doc_prefixes, ...dualRootDirs("docs/design").map((dir) => `${dir}/`)]
      : graph.unread_doc_prefixes;
    const files = sorted(input.changedFiles);
    const declared = (f: string) =>
      graph.tests.some((t) => t.path === f || t.reads.includes(f)) ||
      graph.ats.some((a) => a.reads.includes(f));
    const unreadDoc = (f: string) => f.endsWith(".md") && prefixes.some((p) => f.startsWith(p));
    const forceAll =
      mismatch ||
      (input.purpose !== "pr" && !flaws.promotionUsesProposal) ||
      files.length === 0 ||
      files.some(
        (f) =>
          (!flaws.noForceAll && FORCE_ALL.some((re) => re.test(f))) ||
          (!flaws.ignoreUnreadable && graph.unreadable.includes(f)) ||
          (!flaws.unknownIsNoImpact && !declared(f) && !unreadDoc(f)),
      );
    const hit = (reads: string[], path?: string) =>
      files.some((f) => f === path || reads.includes(f));
    const tests = graph.tests.filter((t) => hit(t.reads, t.path));
    const ats = flaws.noAts ? [] : graph.ats.filter((a) => hit(a.reads));
    const units = new Set<Unit>();
    for (const t of tests) for (const u of t.units) units.add(u);
    for (const a of ats) for (const u of a.units) units.add(u);
    const proposed = forceAll ? [...UNITS] : inOrder(units);
    const impT =
      forceAll && (mismatch || input.purpose !== "pr")
        ? ALL_TESTS
        : tests.map((t) => t.path).sort();
    const impA =
      forceAll && (mismatch || input.purpose !== "pr")
        ? graph.ats.map((a) => a.id)
        : ats.map((a) => a.id).sort();
    const basis = (s: string) => (flaws.emptyBasis ? "" : s);
    const applied =
      input.purpose === "pr" &&
      (input.enabled || flaws.ignoresEnabledFlag) &&
      evidenceValid(input.equivalence)
        ? proposed
        : [...UNITS];
    return {
      graph_status: mismatch ? "tree_mismatch" : "ok",
      proposed_units: proposed,
      impacted_tests: impT,
      impacted_ats: impA,
      not_impacted: [
        ...graph.tests
          .filter((t) => !impT.includes(t.path))
          .map((t) => ({
            id: t.path,
            kind: "test" as const,
            basis: basis("no changed path is read"),
          })),
        ...graph.ats
          .filter((a) => !impA.includes(a.id))
          .map((a) => ({ id: a.id, kind: "at" as const, basis: basis("no changed path is read") })),
      ],
      excluded: UNITS.filter((u) => !proposed.includes(u)).map((unit) => ({
        unit,
        basis: basis("no impacted test or AT runs in this unit"),
      })),
      reasons: proposed.map((unit) => ({ unit, because: files })),
      applied_units: applied,
    };
  };
}

export function admitRef(run: RunInput, expect: ExpectInput): AdmitResult {
  const fail = (reason: string, affected: string[] = []) => ({
    ok: false as const,
    reason,
    affected,
  });
  const full = (u: Unit[]) => UNITS.every((x) => u.includes(x));
  const sha = /^[0-9a-f]{40}$/;
  const bound = (x: { head_sha: string; run_id: number; run_attempt: number }) =>
    sha.test(x.head_sha) &&
    x.head_sha === expect.head_sha &&
    x.run_id === expect.run_id &&
    x.run_attempt === expect.run_attempt;
  const badUnits = run.results.filter((r) => !bound(r)).map((r) => r.unit);
  if (!bound(run) || badUnits.length > 0) return fail("unit_head_mismatch", badUnits);
  const applied = run.selection.applied_units;
  if ((run.event !== "pull_request" || run.purpose !== "pr") && !full(applied))
    return fail(
      "partial_units_on_full_required",
      UNITS.filter((u) => !applied.includes(u)),
    );
  if (!full(applied) && !evidenceValid(run.equivalence)) return fail("omitted_without_equivalence");
  const notRun = run.selection.proposed_units.filter((u) => {
    const r = run.results.find((x) => x.unit === u);
    return !r || r.result === "skipped";
  });
  if (notRun.length > 0) return fail("affected_unit_not_run", notRun);
  if (run.purpose !== "pr") {
    const missing = expect.expected_ats.filter((id) => !run.executed_ats.includes(id));
    if (missing.length > 0) return fail("acceptance_not_run", missing);
  }
  const short: string[] = [];
  for (const exp of expect.expected) {
    // executed の欠落・読めない入力 (配列でない) は、実行記録が無いのと同じ (L7 021: denominator_shrunk)
    const executed = Array.isArray(run.executed) ? run.executed : [];
    const got = executed.find(
      (e) => e.unit === exp.unit && e.env === exp.env && e.lane === exp.lane,
    );
    for (const file of exp.files) {
      const found = (Array.isArray(got?.files) ? got.files : []).find((f) => f.path === file.path);
      if (!found || found.cases < file.cases) short.push(`${exp.unit}:${exp.env}:${file.path}`);
    }
  }
  if (short.length > 0) return fail("denominator_shrunk", short);
  return { ok: true };
}

export function digestOf(inputs: RuleInputs): string {
  return createHash("sha256").update(JSON.stringify(inputs)).digest("hex");
}
export function recordRef(input: Parameters<Impl["buildEquivalenceRecord"]>[0]): EvidenceRecord {
  return {
    head_sha: input.head_sha,
    run_id: input.run_id,
    run_attempt: input.run_attempt,
    rule_digest: digestOf(input.rule_inputs),
    proposed_units: input.selection.proposed_units,
    results: input.results,
    denominators: input.denominators,
  };
}
export const reference: Impl = {
  deriveUnitSelection: makeDerive(),
  admitUnitRun: admitRef,
  buildEquivalenceRecord: recordRef,
};

// ---- 実行の fixture ----
export const FULL_FILES = [
  "dev/tests/a.test.ts",
  "dev/tests/b.test.ts",
  "dev/tests/db-projection-ingestion.test.ts",
  "dev/tests/doctor.test.ts",
  "dev/tests/projection-writer.test.ts",
];
export const WINDOWS_EXCLUDED = [
  "dev/tests/db-projection-ingestion.test.ts",
  "dev/tests/doctor.test.ts",
  "dev/tests/projection-writer.test.ts",
];
export const DOC_FILES = ["dev/tests/readability.test.ts", "dev/tests/rule-drift.test.ts"];
const entry = (
  unit: Unit,
  env: string,
  lane: string,
  paths: string[],
  cases = 3,
): ExecutedEntry => ({
  unit,
  env,
  lane,
  files: paths.map((path) => ({ path, cases })),
});
export function fullExpected(): ExecutedEntry[] {
  return [
    entry("harness-check-linux", "linux", "full", FULL_FILES),
    entry(
      "harness-check-windows",
      "windows",
      "full",
      FULL_FILES.filter((f) => !WINDOWS_EXCLUDED.includes(f)),
    ),
    entry("harness-check-static", "linux", "full", []),
  ];
}
export function docExpected(): ExecutedEntry[] {
  return [
    entry("harness-check-static", "linux", "doc", DOC_FILES),
    entry("harness-check-linux", "linux", "doc", []),
    entry("harness-check-windows", "windows", "doc", []),
  ];
}
export function allUnitsSelection(): UnitSelection {
  return makeDerive()({
    changedFiles: [],
    head_tree: HEAD_TREE,
    graph: makeGraph(),
    purpose: "pr",
    equivalence: null,
    enabled: false,
  });
}
export function expectFor(expected: ExecutedEntry[] = fullExpected()): ExpectInput {
  return { head_sha: SHA, run_id: 100, run_attempt: 2, expected, expected_ats: ALL_ATS };
}
export function makeRun(overrides: Partial<RunInput> = {}, expected = fullExpected()): RunInput {
  return {
    head_sha: SHA,
    run_id: 100,
    run_attempt: 2,
    event: "pull_request",
    purpose: "pr",
    selection: allUnitsSelection(),
    equivalence: null,
    results: UNITS.map((unit) => ({
      unit,
      result: "success",
      head_sha: SHA,
      run_id: 100,
      run_attempt: 2,
    })),
    executed: expected.map((e) => ({ ...e, files: e.files.map((f) => ({ ...f })) })),
    executed_ats: [...ALL_ATS],
    ...overrides,
  };
}
export function withResult(run: RunInput, unit: Unit, patch: Partial<UnitResult>): RunInput {
  return { ...run, results: run.results.map((r) => (r.unit === unit ? { ...r, ...patch } : r)) };
}
export function partialSelection(proposed: Unit[]): UnitSelection {
  return { ...allUnitsSelection(), proposed_units: proposed, applied_units: proposed };
}

// ---- 変異 ----
export const mutants = {
  derive: {
    noAts: makeDerive({ noAts: true }),
    staleGraph: makeDerive({ staleGraph: true }),
    emptyBasis: makeDerive({ emptyBasis: true }),
    unknownIsNoImpact: makeDerive({ unknownIsNoImpact: true }),
    docDesignUnread: makeDerive({ docDesignUnread: true }),
    promotionUsesProposal: makeDerive({ promotionUsesProposal: true }),
    noForceAll: makeDerive({ noForceAll: true }),
    ignoreUnreadable: makeDerive({ ignoreUnreadable: true }),
    ignoresEnabledFlag: makeDerive({ ignoresEnabledFlag: true }),
  },
};

export function partialRun(equivalence: Evidence | null): RunInput {
  const proposed: Unit[] = ["harness-check-linux"];
  const results = makeRun().results.map((r) =>
    proposed.includes(r.unit as Unit) ? r : { ...r, result: "skipped" },
  );
  return makeRun({ selection: partialSelection(proposed), equivalence, results });
}
