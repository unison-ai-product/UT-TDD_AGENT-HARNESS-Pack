// canary.13 (#2072): 集約 job の step が呼ぶ、選択案の記録 (shadow) と単位の結果の受け入れ。
// 純関数 (ci-unit-selection.ts) に、git と環境変数の入力を束ねる。L6 ci-unit-selection §11〜§14。
// G1 の範囲: 受け入れの入力のうち、分割後の実行記録 (executed) と期待 (expected) は G2 (#2179) が供給する。
import { execFileSync } from "node:child_process";
import { resolveChangeDiffRange } from "./change-lane.ts";
import { buildImpactGraph } from "./ci-impact-graph.ts";
import {
  admitUnitRun,
  buildEquivalenceRecord,
  deriveUnitSelection,
  type EvidenceRecord,
  type ExpectInput,
  type ImpactGraph,
  type Purpose,
  type RunInput,
  UNITS,
  type UnitResult,
  type UnitSelection,
} from "./ci-unit-selection.ts";

export interface SelectionRunEnv {
  eventName: string;
  headSha: string;
  baseSha?: string;
  beforeSha?: string;
  runId: number;
  runAttempt: number;
  /** `toJSON(needs)` の結果。単位ごとの結果を読む。 */
  needsJson: string;
  repoRoot: string;
}

function git(root: string, args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
}

export function purposeOf(eventName: string): Purpose {
  return eventName === "pull_request" ? "pr" : "main-push";
}

/** needs の JSON から、6 単位の結果を読む。読めない・欠けた単位は "missing" とする (fail-close)。 */
export function unitResults(needsJson: string): { unit: UnitResult["unit"]; result: string }[] {
  let needs: Record<string, { result?: unknown }> = {};
  try {
    needs = JSON.parse(needsJson) as typeof needs;
  } catch {
    needs = {};
  }
  return UNITS.map((unit) => {
    const result = needs[unit]?.result;
    return { unit, result: typeof result === "string" ? result : "missing" };
  });
}

/** HEAD の blob を 1 つの git cat-file --batch で読む (作業ツリー・index は読まない)。無い path は含めない。 */
export function readHeadBlobs(root: string, paths: string[]): Map<string, string> {
  const out = execFileSync("git", ["-C", root, "cat-file", "--batch"], {
    input: paths.map((p) => `HEAD:${p}\n`).join(""),
    maxBuffer: 1024 * 1024 * 1024,
  });
  const blobs = new Map<string, string>();
  let offset = 0;
  for (const path of paths) {
    const end = out.indexOf(10, offset);
    if (end < 0) break;
    const header = out.subarray(offset, end).toString("utf8").split(" ");
    offset = end + 1;
    if (header[1] !== "blob") continue;
    const size = Number(header[2]);
    blobs.set(path, out.subarray(offset, offset + size).toString("utf8"));
    offset += size + 1;
  }
  return blobs;
}

function selectionFor(env: SelectionRunEnv): {
  selection: UnitSelection;
  ruleInputs: Parameters<typeof buildEquivalenceRecord>[0]["rule_inputs"];
} {
  const root = env.repoRoot;
  const headTree = git(root, ["rev-parse", "HEAD^{tree}"]).trim();
  // HEAD の tree から一覧と本文を読む。作業ツリーの未コミットの変更や、index だけのファイルは入らない (§11.2)。
  const tracked = git(root, ["ls-tree", "-r", "--name-only", "HEAD"])
    .split(/\r?\n/)
    .filter(Boolean);
  const readable = (p: string) =>
    /\.(ts|mts|cts|js|mjs|cjs)$/.test(p) || /^docs\/test-design\/harness\/L12-[^/]*\.md$/.test(p);
  const blobs = readHeadBlobs(root, [
    ...tracked.filter(readable),
    "src/github/ci-unit-selection.ts",
    "src/github/ci-impact-graph.ts",
    ".github/workflows/harness-check.yml",
  ]);
  const graph = buildImpactGraph({ tracked, headTree, read: (path) => blobs.get(path) ?? null });
  // 変更ファイルを解決できない (範囲が無い・git が失敗) ときは 0 件として、全 6 単位に倒す (§11.3)。
  let changedFiles: string[] = [];
  try {
    const { range } = resolveChangeDiffRange({
      eventName: env.eventName,
      headSha: env.headSha,
      baseSha: env.baseSha,
      beforeSha: env.beforeSha,
    });
    if (range)
      changedFiles = git(root, ["diff", "--name-only", range]).split(/\r?\n/).filter(Boolean);
  } catch {
    changedFiles = [];
  }
  const selection = deriveForRun({ changedFiles, headTree, graph, eventName: env.eventName });
  const text = (path: string) => blobs.get(path) ?? "";
  return {
    selection,
    ruleInputs: {
      selection_source:
        text("src/github/ci-unit-selection.ts") + text("src/github/ci-impact-graph.ts"),
      mapping: graph.tests.map((t) => [t.path, t.units]),
      workflow_jobs: text(".github/workflows/harness-check.yml"),
    },
  };
}

function deriveForRun(input: {
  changedFiles: string[];
  headTree: string;
  graph: ImpactGraph;
  eventName: string;
}): UnitSelection {
  const { changedFiles, headTree, graph, eventName } = input;
  // shadow mode: enabled は常に false で、実行する単位は常に全 6 つ (L6 §14)。
  return deriveUnitSelection({
    changedFiles,
    head_tree: headTree,
    graph,
    purpose: purposeOf(eventName),
    equivalence: null,
    enabled: false,
  });
}

export function shadowRecord(env: SelectionRunEnv): { record: EvidenceRecord; markdown: string } {
  const { selection, ruleInputs } = selectionFor(env);
  const record = buildEquivalenceRecord({
    head_sha: env.headSha,
    run_id: env.runId,
    run_attempt: env.runAttempt,
    selection,
    results: unitResults(env.needsJson),
    denominators: [],
    rule_inputs: ruleInputs,
  });
  const lines = [
    "### 単位の選択案 (shadow mode、実行する単位は常に全単位)",
    `- graph_status: ${selection.graph_status}`,
    `- 選択案: ${selection.proposed_units.join(", ")}`,
    `- 除外 (影響なしと判断): ${selection.excluded.map((e) => e.unit).join(", ") || "なし"}`,
    `- rule_digest: ${record.rule_digest}`,
  ];
  return { record, markdown: `${lines.join("\n")}\n` };
}

/** 集約での受け入れ。executed / expected は G2 (#2179) が供給するまで空で、件数の判定は行わない。 */
export function admitRun(
  env: SelectionRunEnv,
  extra: { executed?: RunInput["executed"]; expected?: ExpectInput["expected"] } = {},
) {
  const { selection } = selectionFor(env);
  const purpose = purposeOf(env.eventName);
  const bind = { head_sha: env.headSha, run_id: env.runId, run_attempt: env.runAttempt };
  const run: RunInput = {
    ...bind,
    event: env.eventName,
    purpose,
    selection,
    equivalence: null,
    results: unitResults(env.needsJson).map((r) => ({ ...r, ...bind })),
    executed: extra.executed ?? [],
    executed_ats: [],
  };
  const expect: ExpectInput = {
    ...bind,
    expected: extra.expected ?? [],
    expected_ats: [],
  };
  return { selection, outcome: admitUnitRun(run, expect) };
}
