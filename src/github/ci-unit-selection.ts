// canary.13 (#2072、UTV4-FR-064 / UTV4-AC-077): harness-check の単位の選択案と、全単位の結果の受け入れ。
// 契約: docs/design/harness/L6-function-design/ci-unit-selection.md (§11 影響導出、§12 一致の証跡、§13 受け入れ)。
// どの関数も純関数で、DB・保存したグラフ・時刻を読まない。選択は shadow mode (§14) で、workflow は
// `enabled` に常に false を渡し、実行する単位は常に全 6 つである。
import { createHash } from "node:crypto";

export const UNITS = [
  "harness-check-pr-discipline",
  "harness-check-static",
  "harness-check-linux",
  "harness-check-windows",
  "node-generation-linux",
  "node-generation-windows",
] as const;
export type Unit = (typeof UNITS)[number];
export type Purpose = "pr" | "main-push" | "release" | "stable-promotion";

export interface ImpactGraph {
  built_from: string;
  tests: { path: string; units: Unit[]; reads: string[] }[];
  ats: { id: string; units: Unit[]; reads: string[] }[];
  /** 読めない・解釈できない参照を含む path (§11.3)。 */
  unreadable: string[];
  /** どの単位のテストも読まないと宣言している文書の prefix (配下の `*.md`)。 */
  unread_doc_prefixes: string[];
}
export interface RuleInputs {
  selection_source: string;
  mapping: unknown;
  workflow_jobs: unknown;
}
export interface EvidenceRecord {
  head_sha: string;
  run_id: number;
  run_attempt: number;
  rule_digest: string;
  proposed_units: Unit[];
  results: { unit: Unit; result: string }[];
  denominators: { unit: Unit; test_files: number; test_cases: number }[];
}
export interface EquivalenceEvidence {
  current_rule_digest: string;
  thresholds: { min_runs?: number; min_failed_runs?: number };
  records: EvidenceRecord[];
}
export interface DeriveInput {
  changedFiles: string[];
  head_tree: string;
  graph: ImpactGraph;
  purpose: Purpose;
  equivalence: EquivalenceEvidence | null;
  enabled: boolean;
}
export interface UnitSelection {
  graph_status: "ok" | "tree_mismatch";
  proposed_units: Unit[];
  impacted_tests: string[];
  impacted_ats: string[];
  not_impacted: { id: string; kind: "test" | "at"; basis: string }[];
  excluded: { unit: Unit; basis: string }[];
  reasons: { unit: Unit; because: string[] }[];
  applied_units: Unit[];
}
export interface ExecutedEntry {
  unit: Unit;
  env: string;
  lane: string;
  files: { path: string; cases: number }[];
}
export interface UnitResult {
  unit: Unit;
  result: string;
  head_sha: string;
  run_id: number;
  run_attempt: number;
}
export interface RunInput {
  head_sha: string;
  run_id: number;
  run_attempt: number;
  event: string;
  purpose: Purpose;
  selection: UnitSelection;
  equivalence: EquivalenceEvidence | null;
  results: UnitResult[];
  executed: ExecutedEntry[];
  executed_ats: string[];
}
export interface ExpectInput {
  head_sha: string;
  run_id: number;
  run_attempt: number;
  expected: ExecutedEntry[];
  expected_ats: string[];
  /** #2524: `resolveUnitAttempts` が証明した単位ごとの attempt。null (省略) は全単位が現 attempt。 */
  source_attempts?: { unit: Unit; attempt: number }[] | null;
}
type AdmitResult = { ok: true } | { ok: false; reason: string; affected: string[] };

const sorted = (values: string[]): string[] => [...new Set(values)].sort();
const inOrder = (units: Set<Unit>): Unit[] => UNITS.filter((u) => units.has(u));
const isFull = (units: Unit[]): boolean => UNITS.every((u) => units.includes(u));

/** §11.3: これらの path の変更は、グラフの対応に依らず全 6 単位にする (選択ロジック自身を含む)。 */
const FORCE_ALL_PATHS: RegExp[] = [
  /^\.github\//,
  /^src\/github\/ci-unit-selection\.ts$/,
  /^src\/github\/ci-impact-graph\.ts$/,
  /^package\.json$/,
  /^package-lock\.json$/,
  /^tsconfig[^/]*\.json$/,
  /^biome\.jsonc?$/,
  /^vitest[^/]*\.(ts|mts|js)$/,
  /^dev\/vitest[^/]*\.(ts|mts|js)$/,
  /^scripts\//,
  /^dev\/scripts\//,
  /^tests\/fixtures\/ci\//,
  /^dev\/tests\/fixtures\/ci\//,
];

/** §12.2: 一致の証跡が有効か。閾値が未設定なら無効 (fail-close)。 */
function isEquivalenceValid(evidence: EquivalenceEvidence | null): boolean {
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

/** §11: 影響導出。入力 (tree) が同じなら出力は同じ。 */
export function deriveUnitSelection(input: DeriveInput): UnitSelection {
  const { graph } = input;
  const mismatch = graph.built_from !== input.head_tree;
  const files = sorted(input.changedFiles);
  const declared = (f: string) =>
    graph.tests.some((t) => t.path === f || t.reads.includes(f)) ||
    graph.ats.some((a) => a.reads.includes(f));
  const unreadDoc = (f: string) =>
    f.endsWith(".md") && graph.unread_doc_prefixes.some((p) => f.startsWith(p));
  // 全 6 単位になる: 別 HEAD のグラフ、PR 以外の purpose (§11.4)、変更 0 件、必ず全単位の path、
  // 読めない参照、グラフに対応が無い path (§11.3 宣言されていない依存)。
  const forceAll =
    mismatch ||
    input.purpose !== "pr" ||
    files.length === 0 ||
    files.some(
      (f) =>
        FORCE_ALL_PATHS.some((re) => re.test(f)) ||
        graph.unreadable.includes(f) ||
        (!declared(f) && !unreadDoc(f)),
    );
  const hit = (reads: string[], path?: string) =>
    files.some((f) => f === path || reads.includes(f));
  const tests = graph.tests.filter((t) => hit(t.reads, t.path));
  const ats = graph.ats.filter((a) => hit(a.reads));
  const units = new Set<Unit>();
  for (const t of tests) for (const u of t.units) units.add(u);
  for (const a of ats) for (const u of a.units) units.add(u);
  const proposed = forceAll ? [...UNITS] : inOrder(units);
  const allImpact = forceAll && (mismatch || input.purpose !== "pr");
  const impactedTests = allImpact
    ? graph.tests.map((t) => t.path)
    : tests.map((t) => t.path).sort();
  const impactedAts = allImpact ? graph.ats.map((a) => a.id) : ats.map((a) => a.id).sort();
  const applied =
    input.purpose === "pr" && input.enabled && isEquivalenceValid(input.equivalence)
      ? proposed
      : [...UNITS];
  return {
    graph_status: mismatch ? "tree_mismatch" : "ok",
    proposed_units: proposed,
    impacted_tests: impactedTests,
    impacted_ats: impactedAts,
    not_impacted: [
      ...graph.tests
        .filter((t) => !impactedTests.includes(t.path))
        .map((t) => ({
          id: t.path,
          kind: "test" as const,
          basis: "no changed path is read by this test",
        })),
      ...graph.ats
        .filter((a) => !impactedAts.includes(a.id))
        .map((a) => ({
          id: a.id,
          kind: "at" as const,
          basis: "no changed path is read by this AT",
        })),
    ],
    excluded: UNITS.filter((u) => !proposed.includes(u)).map((unit) => ({
      unit,
      basis: "no impacted test or AT runs in this unit",
    })),
    reasons: proposed.map((unit) => ({ unit, because: files })),
    applied_units: applied,
  };
}

/** §13: 単位の結果の受け入れ。判定の順序は表の上から。 */
export function admitUnitRun(run: RunInput, expect: ExpectInput): AdmitResult {
  const fail = (reason: string, affected: string[] = []): AdmitResult => ({
    ok: false,
    reason,
    affected,
  });
  const sha = /^[0-9a-f]{40}$/;
  const sameRun = (x: { head_sha: string; run_id: number }) =>
    sha.test(x.head_sha) && x.head_sha === expect.head_sha && x.run_id === expect.run_id;
  const otherRun = run.results.filter((r) => !sameRun(r)).map((r) => r.unit);
  if (!sameRun(run) || run.run_attempt !== expect.run_attempt || otherRun.length > 0)
    return fail("unit_head_mismatch", otherRun);
  // #2524: 単位の結果の attempt は、source_attempts が証明した attempt (null なら現 attempt) に一致する
  const source = expect.source_attempts ?? null;
  if (source !== null && !sourceAttemptsValid(source, expect.run_attempt))
    return fail("attempt_source_unproven");
  const attemptOf = (unit: Unit) =>
    source === null ? expect.run_attempt : source.find((s) => s.unit === unit)?.attempt;
  const badAttempt = run.results.filter((r) => r.run_attempt !== attemptOf(r.unit));
  if (badAttempt.length > 0)
    return fail(
      "unit_head_mismatch",
      badAttempt.map((r) => r.unit),
    );
  const applied = run.selection.applied_units;
  if ((run.event !== "pull_request" || run.purpose !== "pr") && !isFull(applied))
    return fail(
      "partial_units_on_full_required",
      UNITS.filter((u) => !applied.includes(u)),
    );
  if (!isFull(applied) && !isEquivalenceValid(run.equivalence))
    return fail("omitted_without_equivalence");
  const notRun = run.selection.proposed_units.filter((u) => {
    const r = run.results.find((x) => x.unit === u);
    return !r || r.result === "skipped";
  });
  if (notRun.length > 0) return fail("affected_unit_not_run", notRun);
  if (run.purpose !== "pr") {
    const executedAts = Array.isArray(run.executed_ats) ? run.executed_ats : [];
    const missing = expect.expected_ats.filter((id) => !executedAts.includes(id));
    if (missing.length > 0) return fail("acceptance_not_run", missing);
  }
  // (単位, 環境, lane) の組ごとの件数。executed の欠落・読めない入力は、実行記録が無いのと同じ。
  const executed = Array.isArray(run.executed) ? run.executed : [];
  const short: string[] = [];
  for (const exp of expect.expected) {
    const got = executed.find(
      (e) => e.unit === exp.unit && e.env === exp.env && e.lane === exp.lane,
    );
    const gotFiles = Array.isArray(got?.files) ? got.files : [];
    for (const file of exp.files) {
      const found = gotFiles.find((f) => f.path === file.path);
      // 実件数が有限の非負整数でなければ、読めない記録として不足にする (NaN・欠落・文字列)
      const cases = found?.cases;
      if (!found || !Number.isInteger(cases) || (cases as number) < Math.max(file.cases, 0))
        short.push(`${exp.unit}:${exp.env}:${file.path}`);
    }
  }
  if (short.length > 0) return fail("denominator_shrunk", short);
  return { ok: true };
}

/** #2524 (§13 `attempt_source_unproven`): source_attempts は全 6 単位を 1 件ずつ、1〜現 attempt の整数で持つ。 */
function sourceAttemptsValid(source: unknown, runAttempt: number): boolean {
  if (!Array.isArray(source) || source.length !== UNITS.length) return false;
  return UNITS.every((unit) => {
    const rows = source.filter((s) => (s as { unit?: unknown } | null)?.unit === unit);
    const attempt = (rows[0] as { attempt?: unknown } | undefined)?.attempt;
    return (
      rows.length === 1 &&
      typeof attempt === "number" &&
      Number.isInteger(attempt) &&
      attempt >= 1 &&
      attempt <= runAttempt
    );
  });
}

/** §12.1: rule_digest は選択関数・対応表・workflow の job 構成から求める。HEAD を含めない。 */
function ruleDigest(inputs: RuleInputs): string {
  return createHash("sha256").update(JSON.stringify(inputs)).digest("hex");
}

/** §12.1: run ごとに 1 件の記録。shadow mode では単位を省かず、記録を書くだけである。 */
export function buildEquivalenceRecord(input: {
  head_sha: string;
  run_id: number;
  run_attempt: number;
  selection: UnitSelection;
  results: { unit: Unit; result: string }[];
  denominators: EvidenceRecord["denominators"];
  rule_inputs: RuleInputs;
}): EvidenceRecord {
  return {
    head_sha: input.head_sha,
    run_id: input.run_id,
    run_attempt: input.run_attempt,
    rule_digest: ruleDigest(input.rule_inputs),
    proposed_units: input.selection.proposed_units,
    results: input.results,
    denominators: input.denominators,
  };
}
