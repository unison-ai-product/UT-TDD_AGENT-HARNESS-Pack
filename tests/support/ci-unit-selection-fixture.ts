/**
 * FR-064 / AC-077 (#2072) の Red 用 fixture。凍結済み L6 `ci-unit-selection.md` と L7
 * `L7-ci-unit-selection-test-design.md` の oracle `CANDIDATE-U-CISPLIT-013`〜`023` を判定する。
 *
 * この fixture が固定するもの (L6 が Green の判断に残した形を、Red の判定のために literal にする):
 * - `ImpactGraph` の形 (下記)。実 tracked file から graph を組む処理は Green の別の test で確かめる。
 * - `EquivalenceEvidence` の形 (`current_rule_digest`、`thresholds`、`records`)。
 * - `buildEquivalenceRecord` (L6 §12.1 の記録を書く関数) の名前と入力。L6 は関数を 2 つとしか名指ししていない。
 * 参照実装 (`reference`) と変異 (`mutants`) は、oracle の判定が空振りしないことを通常の test で示すためだけにある。
 * 参照実装・変異・run の builder は `ci-unit-selection-reference.ts`、fail-fast と shadow の構造の判定は `ci-fail-fast-fixture.ts` にある。
 * 実装の module は `src/github/ci-unit-selection.ts` に置く。
 */

export const UNITS = [
  "harness-check-pr-discipline",
  "harness-check-static",
  "harness-check-linux",
  "harness-check-windows",
  "node-generation-linux",
  "node-generation-windows",
] as const;
export type Unit = (typeof UNITS)[number];
export const LIGHT: readonly Unit[] = ["harness-check-pr-discipline", "harness-check-static"];
export const HEAVY: readonly Unit[] = [
  "harness-check-linux",
  "harness-check-windows",
  "node-generation-linux",
  "node-generation-windows",
];
export type Purpose = "pr" | "main-push" | "release" | "stable-promotion";
export const SHA = "a".repeat(40);

export interface ImpactGraph {
  built_from: string;
  tests: { path: string; units: Unit[]; reads: string[] }[];
  ats: { id: string; units: Unit[]; reads: string[] }[];
  /** 読めない・解釈できない参照を含む path (L6 §11.3)。 */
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
export interface Evidence {
  current_rule_digest: string;
  thresholds: { min_runs?: number; min_failed_runs?: number };
  records: EvidenceRecord[];
}
export interface DeriveInput {
  changedFiles: string[];
  head_tree: string;
  graph: ImpactGraph;
  purpose: Purpose;
  equivalence: Evidence | null;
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
  equivalence: Evidence | null;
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
}
export type AdmitResult = { ok: true } | { ok: false; reason: string; affected: string[] };
export interface Impl {
  deriveUnitSelection: (input: DeriveInput) => UnitSelection;
  admitUnitRun: (run: RunInput, expect: ExpectInput) => AdmitResult;
  buildEquivalenceRecord: (input: {
    head_sha: string;
    run_id: number;
    run_attempt: number;
    selection: UnitSelection;
    results: { unit: Unit; result: string }[];
    denominators: EvidenceRecord["denominators"];
    rule_inputs: RuleInputs;
  }) => EvidenceRecord;
}

// ---- fixture の tree (graph) ----
export const HEAD_TREE = "tree-head";
export const DOC_PREFIXES = [
  "docs/archive/",
  "docs/migration/",
  "docs/reference/",
  "docs/research/",
];
export function makeGraph(overrides: Partial<ImpactGraph> = {}): ImpactGraph {
  return {
    built_from: HEAD_TREE,
    tests: [
      {
        path: "dev/tests/change-lane.test.ts",
        units: ["harness-check-linux", "harness-check-windows"],
        reads: ["src/shared/change-lane.ts", "src/github/change-lane.ts"],
      },
      {
        path: "dev/tests/readability.test.ts",
        units: ["harness-check-static", "harness-check-linux", "harness-check-windows"],
        reads: ["src/lint/readability.ts"],
      },
      {
        path: "dev/tests/node-generation.test.ts",
        units: ["node-generation-linux", "node-generation-windows"],
        reads: ["src/runtime/node-generation.ts"],
      },
      {
        path: "dev/tests/pr-guard.test.ts",
        units: ["harness-check-pr-discipline"],
        reads: ["src/github/design-protection.ts"],
      },
    ],
    ats: [
      {
        id: "AT-001",
        units: ["harness-check-linux"],
        reads: ["src/shared/change-lane.ts"],
      },
      {
        id: "AT-002",
        units: ["node-generation-linux"],
        reads: ["src/runtime/node-generation.ts"],
      },
      {
        id: "AT-003",
        units: ["harness-check-pr-discipline"],
        reads: ["src/github/design-protection.ts"],
      },
    ],
    unreadable: ["src/broken/unparsable.ts"],
    unread_doc_prefixes: DOC_PREFIXES,
    ...overrides,
  };
}
export const ALL_TESTS = makeGraph().tests.map((t) => t.path);
export const ALL_ATS = makeGraph().ats.map((a) => a.id);

export function makeEvidence(overrides: Partial<Evidence> = {}): Evidence {
  const record = (id: number, failedUnit?: Unit, proposed: Unit[] = ["harness-check-linux"]) => ({
    head_sha: SHA,
    run_id: id,
    run_attempt: 1,
    rule_digest: "d1",
    proposed_units: proposed,
    results: UNITS.map((unit) => ({ unit, result: unit === failedUnit ? "failure" : "success" })),
    denominators: [],
  });
  return {
    current_rule_digest: "d1",
    thresholds: { min_runs: 3, min_failed_runs: 1 },
    records: [record(1), record(2, "harness-check-linux"), record(3)],
    ...overrides,
  };
}
export function invalidEvidences(): Record<string, Evidence | null> {
  const valid = makeEvidence();
  const staleRecords = valid.records.map((r) => ({ ...r, rule_digest: "d0" }));
  const missRecord = {
    ...valid.records[0],
    run_id: 9,
    // 選択案 (linux だけ) の外の単位が落ちた = 見逃し
    results: UNITS.map((unit) => ({
      unit,
      result: unit === "node-generation-linux" ? "failure" : "success",
    })),
  } as EvidenceRecord;
  return {
    null: null,
    "stale rule_digest": { ...valid, records: staleRecords },
    miss: { ...valid, records: [...valid.records, missRecord] },
    "below min_runs": { ...valid, records: valid.records.slice(0, 2) },
    "green only (min_failed_runs)": {
      ...valid,
      records: [valid.records[0], valid.records[2], { ...valid.records[0], run_id: 4 }],
    },
    "thresholds unset": { ...valid, thresholds: {} },
    "min_failed_runs unset": { ...valid, thresholds: { min_runs: 3 } },
  } as Record<string, Evidence | null>;
}
