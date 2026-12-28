// canary.14 (#2179、G2): 集約の `admitUnitRun` へ、実 CI の run から `executed` と `expected` を供給する。
// 契約: dev/docs/design/harness/L6-function-design/ci-unit-selection.md §13。純関数で、DB・時刻・workflow を読まない。
// `expected` は分割前から決まっている規則 (HEAD の tracked file と package.json の test script) だけから作り、
// 分割後の workflow からは生成しない (§6.1 と同じ規律、L7 CANDIDATE-U-CISPLIT-021)。
import type { ExecutedEntry, Unit } from "./ci-unit-selection.ts";

export type ReportUnit = Extract<
  Unit,
  "harness-check-linux" | "harness-check-static" | "harness-check-windows"
>;
export type CiLane = "full" | "doc";

/** artifact 名 `unit-report-<unit>[-<job-index>]-attempt-<N>` の単位・環境・attempt。 */
const ARTIFACT_NAME =
  /^unit-report-(harness-check-linux|harness-check-static|harness-check-windows)(?:-(\d+))?-attempt-(\d+)$/;
const TEST_FILE = /^dev\/tests\/.+\.test\.ts$/;
const REPORTED_PATH = /(?:^|\/)(dev\/tests\/.+\.test\.ts)$/;

const ENV_OF: Record<ReportUnit, string> = {
  "harness-check-linux": "linux",
  "harness-check-static": "linux",
  "harness-check-windows": "windows",
};

export function parseReportArtifactName(
  name: string,
): { unit: ReportUnit; attempt: number } | null {
  const m = ARTIFACT_NAME.exec(name);
  return m ? { unit: m[1] as ReportUnit, attempt: Number(m[3]) } : null;
}

/** 実際に実行したテストの status。pending / skipped / todo / disabled は実行していないので数えない (L6 §13)。 */
const EXECUTED_STATUS = new Set(["passed", "failed"]);

/** vitest の JSON 報告 (`--reporter=json`) から、ファイルごとの実行したテストの件数を求める。読めなければ throw。 */
export function casesFromReport(report: unknown): { path: string; cases: number }[] {
  const results = (report as { testResults?: unknown } | null)?.testResults;
  if (!Array.isArray(results)) throw new Error("vitest report: testResults is not an array");
  const byPath = new Map<string, number>();
  for (const file of results) {
    const name = (file as { name?: unknown } | null)?.name;
    const assertions = (file as { assertionResults?: unknown } | null)?.assertionResults;
    if (typeof name !== "string" || !Array.isArray(assertions))
      throw new Error("vitest report: malformed file entry");
    const m = REPORTED_PATH.exec(name.replaceAll("\\", "/"));
    if (!m) throw new Error(`vitest report: not a repository test path: ${name}`);
    const ran = assertions.filter((a) =>
      EXECUTED_STATUS.has((a as { status?: unknown } | null)?.status as string),
    ).length;
    byPath.set(m[1] as string, (byPath.get(m[1] as string) ?? 0) + ran);
  }
  return [...byPath]
    .map(([path, cases]) => ({ path, cases }))
    .sort((a, b) => a.path.localeCompare(b.path));
}

/** 単位ごとの報告を 1 つの `executed` にまとめる。Windows の 3 shard は互いに素なので、同じ path の件数を足す。 */
export function executedEntries(
  lane: CiLane,
  reports: { unit: ReportUnit; report: unknown }[],
): ExecutedEntry[] {
  const merged = new Map<ReportUnit, Map<string, number>>();
  for (const { unit, report } of reports) {
    const files = merged.get(unit) ?? new Map<string, number>();
    for (const f of casesFromReport(report)) files.set(f.path, (files.get(f.path) ?? 0) + f.cases);
    merged.set(unit, files);
  }
  return [...merged].map(([unit, files]) => ({
    unit,
    env: ENV_OF[unit],
    lane,
    files: [...files]
      .map(([path, cases]) => ({ path, cases }))
      .sort((a, b) => a.path.localeCompare(b.path)),
  }));
}

/** package.json の `scripts.<name>` の引数。`node dev/scripts/run-vitest-snapshot.ts` の後ろだけを返す。 */
function snapshotArgs(script: unknown): string[] {
  const prefix = "node dev/scripts/run-vitest-snapshot.ts";
  if (typeof script !== "string" || !(script === prefix || script.startsWith(`${prefix} `)))
    throw new Error("unknown snapshot script");
  return script.slice(prefix.length).trim().split(/\s+/).filter(Boolean);
}

function excludedFiles(script: unknown): Set<string> {
  const args = snapshotArgs(script);
  const out = new Set<string>();
  for (let i = 0; i < args.length; i += 2) {
    const path = args[i + 1];
    if (args[i] !== "--exclude" || path === undefined || !TEST_FILE.test(path))
      throw new Error("unknown test:windows argument");
    out.add(path);
  }
  return out;
}

function listedFiles(script: unknown): string[] {
  const files = snapshotArgs(script).filter((a) => !a.startsWith("--"));
  if (files.length === 0 || files.some((f) => !TEST_FILE.test(f)))
    throw new Error("unknown test:doc-lane argument");
  return files;
}

/**
 * 単位・環境・lane ごとの期待 (L6 §13 の表)。期待が空の組は含めない。
 * `cases` は 0 とする (暫定): `vitest list` は全テストを collect するため CI の集約では使えず (#2179)、
 * list mode が入る (#2250) までは、件数ではなく「そのファイルが報告に現れた (存在する)」ことだけを求める。
 * 環境で全件 skip になる file (Windows 専用・fixture 等) が誤って denominator_shrunk にならないための値である。
 */
export function expectedEntries(input: {
  lane: CiLane;
  tracked: readonly string[];
  scripts: Record<string, unknown>;
}): ExecutedEntry[] {
  const all = [...new Set(input.tracked.map((p) => p.replaceAll("\\", "/")))]
    .filter((p) => TEST_FILE.test(p))
    .sort();
  const entry = (unit: ReportUnit, files: string[]): ExecutedEntry[] =>
    files.length === 0
      ? []
      : [
          {
            unit,
            env: ENV_OF[unit],
            lane: input.lane,
            files: files.map((path) => ({ path, cases: 0 })),
          },
        ];
  if (input.lane === "doc")
    return entry("harness-check-static", listedFiles(input.scripts["test:doc-lane"]));
  const excluded = excludedFiles(input.scripts["test:windows"]);
  return [
    ...entry("harness-check-linux", all),
    ...entry(
      "harness-check-windows",
      all.filter((p) => !excluded.has(p)),
    ),
  ];
}
