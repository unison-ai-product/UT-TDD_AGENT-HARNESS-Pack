// Issue #1063: Windows shard matrix と証跡の workflow 契約。
import { WINDOWS_SHARD_IDS } from "./windows-ci-shard-admission.ts";

export const githubExpression = (expression: string): string =>
  ["$", `{{ ${expression} }}`].join("");

const full = githubExpression("steps.classify.outputs.lane == 'full'");
const shard = githubExpression("matrix.shard");
const temp = githubExpression("runner.temp");
const attempt = githubExpression("github.run_attempt");
const runId = githubExpression("github.run_id");
const UNIT_REPORT_DIRECTORY = `${githubExpression("runner.temp")}/unit-reports`;
const evidenceDirectory = `${temp}/aggregate-evidence`;
const pairRetirementEnv = {
  PAIR_RETIREMENT_EVENT_NAME: githubExpression("github.event_name"),
  PAIR_RETIREMENT_BASE_SHA: githubExpression("github.event.pull_request.base.sha"),
  PAIR_RETIREMENT_HEAD_SHA: githubExpression("github.event.pull_request.head.sha"),
};

export const LINUX_FULL_REGRESSION_ENV = {
  UT_TDD_DOCTOR_RESULT_FILE: `${temp}/ut-tdd-doctor-result.json`,
  UT_TDD_DOCTOR_RESULT_ROOT: githubExpression("github.workspace"),
  ...pairRetirementEnv,
};

const reportCommand = [
  "$report = Join-Path $env:RUNNER_TEMP 'windows-vitest-report.json'",
  "if (Test-Path -LiteralPath $report) { throw 'Vitest report path already exists' }",
  "npm run test:windows -- --shard=" +
    shard +
    ' --reporter=default --reporter=json "--outputFile=$report"',
].join("\n");

export function harnessLaneEvidenceSteps(
  leg: "linux" | "windows",
  laneSource = "steps.classify.outputs.lane",
): readonly object[] {
  const legLabel = leg === "linux" ? "Linux harness lane" : "harness lane";
  return [
    {
      name: `write ${legLabel} evidence`,
      id: "lane-evidence",
      env: {
        WINDOWS_CI_LANE: githubExpression(laneSource),
        WINDOWS_CI_EVIDENCE_LEG: leg === "windows" ? shard : leg,
      },
      run: "node dev/scripts/windows-ci-shard-evidence.mjs lane",
    },
    {
      name: `upload ${legLabel} evidence`,
      uses: "actions/upload-artifact@v4",
      with: {
        name: `harness-lane-${githubExpression("steps.lane-evidence.outputs.leg")}-run-${runId}-attempt-${attempt}-evidence`,
        path: `${temp}/lane-evidence.json`,
        "if-no-files-found": "error",
      },
    },
  ];
}

/** G2 (#2179): 単位ごとの vitest の JSON 報告の upload。件数の判定 (§13) の実行記録になる。lane に依らず試み、無ければ ignore する。 */
export const unitReportUploadStep = (unit: string, report: string, suffix = ""): object => ({
  name: `upload unit vitest report (${unit.replace("harness-check-", "")})`,
  if: githubExpression("always()"),
  uses: "actions/upload-artifact@v4",
  with: {
    name: `unit-report-${unit}${suffix}-attempt-${attempt}`,
    path: `${temp}/${report}`,
    "if-no-files-found": "ignore",
  },
});
/**
 * #2524 (L6 ci-unit-selection §13): 完了印。unit 固有処理の末尾の 2 step で、if を持たない
 * (前の step がすべて成功したときだけ走る)。aggregate success marker を置く job ではこの後にその upload を置く。
 * unit marker upload は `if-no-files-found: error`。名前は
 * `unit-done-<unit>[-<job-index>]-attempt-<N>` で、集約が同じ run の前の attempt の証跡を証明する入力になる。
 */
export function unitDoneSteps(unit: string, report?: string, sharded = false): readonly object[] {
  const label = unit.replace("harness-check-", "");
  const suffix = sharded ? `-${githubExpression("strategy.job-index")}` : "";
  return [
    {
      name: `write unit done marker (${label})`,
      env: {
        UNIT_DONE_UNIT: unit,
        ...(sharded ? { UNIT_DONE_JOB_INDEX: githubExpression("strategy.job-index") } : {}),
        ...(report ? { UNIT_DONE_REPORT: `${temp}/${report}` } : {}),
      },
      run: "node dev/scripts/ci-unit-done.mjs",
    },
    {
      name: `upload unit done marker (${label})`,
      uses: "actions/upload-artifact@v4",
      with: {
        name: `unit-done-${unit}${suffix}-attempt-${attempt}`,
        path: `${temp}/unit-done.json`,
        "if-no-files-found": "error",
      },
    },
  ];
}

export interface AggregateSuccessStepSpec {
  aggregate: "node-generation" | "windows-lane" | "windows-shard";
  slot: string;
  evidenceFile: string;
  successFile: string;
  writeName: string;
  uploadName: string;
  condition?: string;
}

/** #2531: success marker follows its evidence and binds the same slot/run/attempt. */
export function aggregateSuccessSteps(spec: AggregateSuccessStepSpec): readonly object[] {
  const prefix = spec.aggregate === "windows-lane" ? "harness-lane" : spec.aggregate;
  const slot = spec.aggregate === "windows-shard" ? spec.slot.replace("/3", "-of-3") : spec.slot;
  const condition = spec.condition ? { if: spec.condition } : {};
  return [
    {
      name: spec.writeName,
      ...condition,
      env: {
        CI_AGGREGATE: spec.aggregate,
        CI_AGGREGATE_SLOT: spec.slot,
        CI_AGGREGATE_EVIDENCE_FILE: `${temp}/${spec.evidenceFile}`,
        CI_AGGREGATE_SUCCESS_FILE: `${temp}/${spec.successFile}`,
      },
      run: "node dev/scripts/ci-unit-done.mjs",
    },
    {
      name: spec.uploadName,
      ...condition,
      uses: "actions/upload-artifact@v4",
      with: {
        name: `${prefix}-${slot}-run-${runId}-attempt-${attempt}-success`,
        path: `${temp}/${spec.successFile}`,
        "if-no-files-found": "error",
      },
    },
  ];
}

export const windowsLaneAggregateSuccessSteps = () =>
  aggregateSuccessSteps({
    aggregate: "windows-lane",
    slot: githubExpression("steps.lane-evidence.outputs.leg"),
    evidenceFile: "lane-evidence.json",
    successFile: "lane-success.json",
    writeName: "write harness lane aggregate success marker",
    uploadName: "upload harness lane aggregate success marker",
  });

export const windowsShardAggregateSuccessSteps = () =>
  aggregateSuccessSteps({
    aggregate: "windows-shard",
    slot: `${githubExpression("steps.shard-evidence.outputs.index")}/3`,
    evidenceFile: "shard-evidence.json",
    successFile: "shard-success.json",
    writeName: "write Windows shard aggregate success marker",
    uploadName: "upload Windows shard aggregate success marker",
    condition: full,
  });

export const isWindowsShardAggregateSuccessStep = (text: string): boolean =>
  text === "write Windows shard aggregate success marker\nnode dev/scripts/ci-unit-done.mjs" ||
  text === "upload Windows shard aggregate success marker\nactions/upload-artifact@v4";

/** node generation の証跡の upload と、その後の完了印 (#2524)。 */
export const nodeGenerationTailSteps = (lane: string): readonly object[] => {
  const displayLane = lane.replace(/^node-generation-/, "");
  return [
    {
      name: `upload sealed Node generation evidence (${lane})`,
      uses: "actions/upload-artifact@v4",
      with: {
        name: `${lane}-run-${runId}-attempt-${attempt}-evidence`,
        path: `${temp}/node-generation-evidence.json\ndist/node-generations`,
        "if-no-files-found": "error",
      },
    },
    ...unitDoneSteps(lane),
    ...aggregateSuccessSteps({
      aggregate: "node-generation",
      slot: displayLane,
      evidenceFile: "node-generation-evidence.json",
      successFile: "node-generation-success.json",
      writeName: `write Node generation aggregate success marker (${displayLane})`,
      uploadName: `upload Node generation aggregate success marker (${displayLane})`,
    }),
  ];
};
export const LINUX_UNIT_REPORT = "unit-vitest-report.json";
export const UNIT_REPORT_ARGS = `--reporter=json "--outputFile=$RUNNER_TEMP/${LINUX_UNIT_REPORT}"`;

export const WINDOWS_SHARD_REGRESSION_STEPS = [
  {
    name: "test — Windows full 回帰 (vitest run, windows leg)",
    id: "windows-full-regression",
    if: full,
    env: pairRetirementEnv,
    run: reportCommand,
  },
  {
    name: "write Windows shard evidence",
    id: "shard-evidence",
    if: full,
    env: {
      WINDOWS_CI_EVIDENCE_LEG: shard,
      WINDOWS_CI_SHARD_RESULT: githubExpression("steps.windows-full-regression.outcome"),
    },
    run: "node dev/scripts/windows-ci-shard-evidence.mjs shard",
  },
  {
    name: "upload Windows shard evidence",
    if: full,
    uses: "actions/upload-artifact@v4",
    with: {
      name: `windows-shard-${githubExpression("steps.shard-evidence.outputs.index")}-of-3-run-${runId}-attempt-${attempt}-evidence`,
      path: `${temp}/shard-evidence.json`,
      "if-no-files-found": "error",
    },
  },
  unitReportUploadStep(
    "harness-check-windows",
    "windows-vitest-report.json",
    `-${githubExpression("strategy.job-index")}`,
  ),
] as const;

export function harnessAggregateSteps(requiredCommand: string): readonly object[] {
  return [
    { name: "checkout", uses: "actions/checkout@v5", with: { "fetch-depth": 0 } },
    {
      name: "setup node (aggregate admission runtime)",
      uses: "actions/setup-node@v4",
      with: { "node-version": "24.22.3" },
    },
    {
      name: "download Node generation evidence",
      uses: "actions/download-artifact@v4",
      with: {
        pattern: "node-generation-*-run-*-attempt-*",
        path: evidenceDirectory,
      },
    },
    {
      name: "download harness lane evidence",
      uses: "actions/download-artifact@v4",
      with: {
        pattern: "harness-lane-*-run-*-attempt-*",
        path: evidenceDirectory,
        "merge-multiple": false,
      },
    },
    {
      name: "download Windows shard evidence",
      uses: "actions/download-artifact@v4",
      with: {
        pattern: "windows-shard-*-run-*-attempt-*",
        path: evidenceDirectory,
        "merge-multiple": false,
      },
    },
    { name: "require harness and Node generation success", run: requiredCommand },
    {
      name: "admit exact Node generation run",
      run: "node dev/scripts/node-generation-ci-aggregate.mjs",
      env: {
        NODE_GENERATION_EVIDENCE_DIR: evidenceDirectory,
        NEEDS_JSON: githubExpression("toJSON(needs)"),
        WINDOWS_CI_LANE: githubExpression("needs.classify.outputs.lane"),
      },
    },
    {
      name: "admit Windows shard evidence",
      run: 'node dev/scripts/windows-ci-shard-aggregate.mjs --evidence-dir "$RUNNER_TEMP/aggregate-evidence"',
      env: { NEEDS_JSON: githubExpression("toJSON(needs)") },
    },
  ];
}

// canary.13 (#2072、L6 ci-unit-selection §10.1): 軽量 2 単位の結果がそろってから重い単位を起動する
// (needs 方式の fail-fast、権限変更なし)。重い単位は、この needs と if の組だけを任意で持てる。
export const FAIL_FAST_NEEDS = ["harness-check-pr-discipline", "harness-check-static"] as const;
const lightSuccess =
  "needs.harness-check-pr-discipline.result == 'success' && needs.harness-check-static.result == 'success'";
const notPullRequestOrLightSuccess = `github.event_name != 'pull_request' || (${lightSuccess})`;
export const FAIL_FAST_IF = githubExpression(`!cancelled() && (${notPullRequestOrLightSuccess})`);
// #2321 / #2363 (L6 ci-unit-selection-design-lane §2): Windows の 2 job は、軽量 2 単位に加えて
// harness-check-linux の全回帰 success の後にだけ起動する。!cancelled() は保つ (always() は置かない)。
// Windows の if は YAML と文字列まで一致させる。pull_request 限定で 3 job の success を要求し、
// 非 PR event (push 等) は止めない (AC-077 (g))。
export const WINDOWS_STAGED_JOBS = ["harness-check-windows", "node-generation-windows"] as const;
export const WINDOWS_STAGED_NEEDS = [...FAIL_FAST_NEEDS, "harness-check-linux"] as const;
const windowsStagedSuccess =
  "needs.harness-check-linux.result == 'success' && needs.harness-check-pr-discipline.result == 'success' && needs.harness-check-static.result == 'success'";
export const WINDOWS_STAGED_IF = githubExpression(
  `!cancelled() && (github.event_name != 'pull_request' || (${windowsStagedSuccess}))`,
);

/** runtime leg が任意で持てる fail-fast の needs と if (Windows の 2 job は Linux 後段化の版)。 */
export function failFastContract(name: string): { needs: readonly string[]; if: string } {
  return (WINDOWS_STAGED_JOBS as readonly string[]).includes(name)
    ? { needs: WINDOWS_STAGED_NEEDS, if: WINDOWS_STAGED_IF }
    : { needs: FAIL_FAST_NEEDS, if: FAIL_FAST_IF };
}
export const FAIL_FAST_IF_CLASSIFY = githubExpression(
  `!cancelled() && needs.classify.result == 'success' && (${notPullRequestOrLightSuccess})`,
);

const SUMMARY_RUN = [
  'if [ "$EVENT_NAME" = "pull_request" ] && { [ "$LIGHT_PR_DISCIPLINE" = "failure" ] || [ "$LIGHT_STATIC" = "failure" ]; }; then',
  '  echo "軽量単位の失敗による cancel: 重い単位 (linux / windows / node-generation) は起動していない。重い単位自身の flaky ではない。" >> "$GITHUB_STEP_SUMMARY"',
  "fi",
  "",
].join("\n");

/** 集約 job の末尾に任意で置ける、fail-fast の summary・報告と完了印の download・選択案の記録 (shadow)・結果の受け入れ。 */
export function harnessSelectionSteps(): readonly object[] {
  const always = githubExpression("always()");
  const needsJson = { NEEDS_JSON: githubExpression("toJSON(needs)") };
  const unitReportEnv = {
    UNIT_REPORT_DIR: UNIT_REPORT_DIRECTORY,
    CI_LANE: githubExpression("needs.classify.outputs.lane"),
  };
  return [
    {
      name: "summary (lightweight unit failure)",
      if: always,
      env: {
        EVENT_NAME: githubExpression("github.event_name"),
        LIGHT_PR_DISCIPLINE: githubExpression("needs.harness-check-pr-discipline.result"),
        LIGHT_STATIC: githubExpression("needs.harness-check-static.result"),
      },
      run: SUMMARY_RUN,
    },
    {
      name: "download unit vitest reports",
      if: always,
      uses: "actions/download-artifact@v4",
      with: {
        pattern: "unit-report-*-attempt-*",
        path: UNIT_REPORT_DIRECTORY,
        "merge-multiple": false,
      },
    },
    {
      name: "download unit done markers",
      if: always,
      uses: "actions/download-artifact@v4",
      with: {
        pattern: "unit-done-*-attempt-*",
        path: UNIT_REPORT_DIRECTORY,
        "merge-multiple": false,
      },
    },
    {
      name: "record unit selection (shadow, never enabled)",
      if: always,
      env: { ...needsJson, ...unitReportEnv },
      run: 'node dev/scripts/ci-unit-selection.mjs --shadow --out "$RUNNER_TEMP/unit-selection-record.json"',
    },
    {
      name: "admit unit results (exact head, run, attempt)",
      if: always,
      env: { ...needsJson, ...unitReportEnv },
      run: "node dev/scripts/ci-unit-selection.mjs --admit",
    },
  ];
}

const WINDOWS_SHARD_STRATEGY = JSON.stringify({
  "fail-fast": false,
  matrix: { shard: WINDOWS_SHARD_IDS },
});

/**
 * runtime leg の job キー集合と strategy の違反。strategy は harness-check-windows だけが持つ。
 * fail-fast の `needs` と `if` は、組で正準の値のときだけ任意で持てる。
 */
export function runtimeLegShapeProblems(name: string, leg: object): string[] {
  const sharded = name === "harness-check-windows";
  // Windows の 2 job は needs と if が必須 (外すと stage 検査が素通りする、#2321)。
  const failFast = WINDOWS_STAGED_JOBS.includes(name as never) || "needs" in leg || "if" in leg;
  const expected = [
    "runs-on",
    "steps",
    ...(sharded ? ["strategy"] : []),
    ...(failFast ? ["if", "needs"] : []),
  ].sort();
  const actual = Object.keys(leg).sort();
  const problems: string[] = [];
  if (actual.length !== expected.length || actual.some((key, i) => key !== expected[i]))
    problems.push(
      `jobs.${name} must contain only ${sharded ? "runs-on, strategy and steps" : "runs-on and steps"}`,
    );
  const contract = failFastContract(name);
  if (
    failFast &&
    ((leg as { if?: unknown }).if !== contract.if ||
      JSON.stringify((leg as { needs?: unknown }).needs) !== JSON.stringify(contract.needs))
  )
    problems.push(
      `jobs.${name} fail-fast needs must be ${contract.needs.join(",")} with the canonical if`,
    );
  if (
    sharded &&
    JSON.stringify((leg as { strategy?: unknown }).strategy) !== WINDOWS_SHARD_STRATEGY
  )
    problems.push(
      `jobs.${name}.strategy must be fail-fast false with matrix.shard exactly 1/3, 2/3, 3/3`,
    );
  return problems;
}
