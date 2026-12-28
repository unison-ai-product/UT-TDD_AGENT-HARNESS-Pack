/**
 * #2179 Green (canary.14 G2): 集約の `admitUnitRun` へ、実 CI の run から `executed` と `expected` を供給する
 * (L6 ci-unit-selection §13、L7 CANDIDATE-U-CISPLIT-021 / 022)。
 * - executed: 各単位が upload した vitest の JSON 報告から求める。Windows の 3 shard は件数を足す。
 * - expected: 分割前から決まっている規則 (tracked file と package.json の test script) だけから作る。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  casesFromReport,
  executedEntries,
  expectedEntries,
  parseReportArtifactName,
} from "../src/github/ci-unit-reports.ts";
import { admitUnitRun, UNITS } from "../src/github/ci-unit-selection.ts";
import { ADMIT_LIMITS_NOTICE } from "../src/github/ci-unit-selection-run.ts";
import { singleLogicalRoot } from "../src/shared/logical-roots.ts";
import { cloneWorkflow } from "./support/ci-job-split-fixture.ts";
import { headSnapshotRoot } from "./support/workspace-roots.ts";

const SHA = "a".repeat(40);
const expr = (body: string): string => ["$", "{{ ", body, " }}"].join("");
// Synthetic absolute report paths retain their original value without embedding an absolute path literal.
// 判定の対象は本体の tests の実際の置き場 (移動の前後で変わる) なので、fixture も実在する root で組む (#2868)。
const testRootSegment = singleLogicalRoot(headSnapshotRoot(), "tests");
const absolutePosix = (...segments: string[]) => `/${segments.join("/")}`;
const absoluteWindows = (...segments: string[]) => segments.join("\\");
const TRACKED = [
  `${testRootSegment}/a.test.ts`,
  `${testRootSegment}/b.test.ts`,
  `${testRootSegment}/doctor.test.ts`,
  `${testRootSegment}/readability.test.ts`,
  `${testRootSegment}/rule-drift.test.ts`,
  `${testRootSegment}/support/helper.ts`,
  "src/x.ts",
];
const SCRIPTS = {
  "test:windows": `node dev/scripts/run-vitest-snapshot.ts --exclude ${testRootSegment}/doctor.test.ts`,
  "test:doc-lane": `node dev/scripts/run-vitest-snapshot.ts ${testRootSegment}/readability.test.ts ${testRootSegment}/rule-drift.test.ts --reporter=dot`,
};
const report = (files: Record<string, number>, root = `${absolutePosix("work", "repo")}/`) => ({
  testResults: Object.entries(files).map(([name, n]) => ({
    name: `${root}${name}`,
    assertionResults: Array.from({ length: n }, () => ({ status: "passed" })),
  })),
});

const allSuccess = () =>
  UNITS.map((unit) => ({ unit, result: "success", head_sha: SHA, run_id: 7, run_attempt: 1 }));
const admit = (
  lane: "full" | "doc",
  executed: ReturnType<typeof executedEntries>,
  expected = expectedEntries({ lane, tracked: TRACKED, scripts: SCRIPTS }),
) =>
  admitUnitRun(
    {
      head_sha: SHA,
      run_id: 7,
      run_attempt: 1,
      event: "pull_request",
      purpose: "pr",
      selection: {
        graph_status: "ok",
        proposed_units: [...UNITS],
        impacted_tests: [],
        impacted_ats: [],
        not_impacted: [],
        excluded: [],
        reasons: [],
        applied_units: [...UNITS],
      },
      equivalence: null,
      results: allSuccess(),
      executed,
      executed_ats: [],
    },
    { head_sha: SHA, run_id: 7, run_attempt: 1, expected, expected_ats: [] },
  );

describe("G2: vitest の JSON 報告から executed を求める", () => {
  it("path を repository 相対に正規化し (Windows の区切りも)、assertion の数を件数にする", () => {
    expect(
      casesFromReport({
        testResults: [
          {
            name: absoluteWindows(
              "D:",
              "a",
              "repo",
              "repo",
              ...testRootSegment.split("/"),
              "a.test.ts",
            ),
            assertionResults: [{ status: "passed" }, { status: "failed" }],
          },
          {
            name: absolutePosix("x", ...testRootSegment.split("/"), "support", "b.test.ts"),
            assertionResults: [{ status: "passed" }],
          },
        ],
      }),
    ).toEqual([
      { path: `${testRootSegment}/a.test.ts`, cases: 2 },
      { path: `${testRootSegment}/support/b.test.ts`, cases: 1 },
    ]);
  });

  it("pending / skipped / todo / disabled は実行したテストに数えない", () => {
    const statuses = ["passed", "pending", "skipped", "todo", "disabled", "failed", undefined];
    expect(
      casesFromReport({
        testResults: [
          {
            name: absolutePosix("x", ...testRootSegment.split("/"), "a.test.ts"),
            assertionResults: statuses.map((status) => ({ status })),
          },
          {
            name: absolutePosix("x", ...testRootSegment.split("/"), "b.test.ts"),
            assertionResults: [{ status: "skipped" }],
          },
        ],
      }),
    ).toEqual([
      { path: `${testRootSegment}/a.test.ts`, cases: 2 },
      { path: `${testRootSegment}/b.test.ts`, cases: 0 },
    ]);
  });

  it("読めない報告は throw する (件数を推測しない)", () => {
    for (const broken of [null, {}, { testResults: [{ name: 1, assertionResults: [] }] }])
      expect(() => casesFromReport(broken)).toThrow();
    expect(() =>
      casesFromReport({ testResults: [{ name: "/x/y.ts", assertionResults: [] }] }),
    ).toThrow();
  });

  it("Windows の 3 shard の件数を path ごとに足し、単位・環境・lane の組にまとめる", () => {
    const executed = executedEntries("full", [
      { unit: "harness-check-windows", report: report({ [`${testRootSegment}/a.test.ts`]: 2 }) },
      { unit: "harness-check-windows", report: report({ [`${testRootSegment}/b.test.ts`]: 3 }) },
      { unit: "harness-check-linux", report: report({ [`${testRootSegment}/a.test.ts`]: 2 }) },
    ]);
    expect(executed).toEqual([
      {
        unit: "harness-check-windows",
        env: "windows",
        lane: "full",
        files: [
          { path: `${testRootSegment}/a.test.ts`, cases: 2 },
          { path: `${testRootSegment}/b.test.ts`, cases: 3 },
        ],
      },
      {
        unit: "harness-check-linux",
        env: "linux",
        lane: "full",
        files: [{ path: `${testRootSegment}/a.test.ts`, cases: 2 }],
      },
    ]);
  });

  it("artifact 名から単位と attempt を読む。形の違う名前は読まない", () => {
    expect(parseReportArtifactName("unit-report-harness-check-windows-2-attempt-3")).toEqual({
      unit: "harness-check-windows",
      attempt: 3,
    });
    expect(parseReportArtifactName("unit-report-harness-check-linux-attempt-1")?.unit).toBe(
      "harness-check-linux",
    );
    for (const bad of ["unit-report-node-generation-linux-attempt-1", "windows-shard-1-attempt-1"])
      expect(parseReportArtifactName(bad)).toBeNull();
  });
});

describe("G2: expected を分割前から決まっている規則で作る (L6 §13 の表)", () => {
  it("full lane: Linux の回帰は全テスト、Windows は test:windows の除外を引いた集合、ほかの組は空", () => {
    const expected = expectedEntries({ lane: "full", tracked: TRACKED, scripts: SCRIPTS });
    const files = (unit: string) =>
      expected.find((e) => e.unit === unit)?.files.map((f) => f.path) ?? null;
    expect(files("harness-check-linux")).toEqual([
      `${testRootSegment}/a.test.ts`,
      `${testRootSegment}/b.test.ts`,
      `${testRootSegment}/doctor.test.ts`,
      `${testRootSegment}/readability.test.ts`,
      `${testRootSegment}/rule-drift.test.ts`,
    ]);
    expect(files("harness-check-windows")).not.toContain(`${testRootSegment}/doctor.test.ts`);
    expect(files("harness-check-windows")).toHaveLength(4);
    expect(files("harness-check-static")).toBeNull();
    expect(expected.every((e) => e.lane === "full" && e.files.every((f) => f.cases === 0))).toBe(
      true,
    );
  });

  it("doc lane: harness-check-static の test:doc-lane のファイルだけ。回帰は空", () => {
    expect(expectedEntries({ lane: "doc", tracked: TRACKED, scripts: SCRIPTS })).toEqual([
      {
        unit: "harness-check-static",
        env: "linux",
        lane: "doc",
        files: [
          { path: `${testRootSegment}/readability.test.ts`, cases: 0 },
          { path: `${testRootSegment}/rule-drift.test.ts`, cases: 0 },
        ],
      },
    ]);
  });

  it("script の形が想定外なら throw する (期待を黙って空にしない)", () => {
    expect(() =>
      expectedEntries({
        lane: "full",
        tracked: TRACKED,
        scripts: { "test:windows": "vitest run" },
      }),
    ).toThrow();
    expect(() =>
      expectedEntries({
        lane: "doc",
        tracked: TRACKED,
        scripts: { "test:doc-lane": "node dev/scripts/run-vitest-snapshot.ts --reporter=dot" },
      }),
    ).toThrow();
  });

  it("実際の package.json の test:windows / test:doc-lane を解釈できる", () => {
    const root = headSnapshotRoot();
    const scripts = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts;
    expect(expectedEntries({ lane: "full", tracked: TRACKED, scripts }).length).toBeGreaterThan(0);
    expect(
      expectedEntries({ lane: "doc", tracked: TRACKED, scripts })[0]?.files.length,
    ).toBeGreaterThan(0);
  });
});

describe("G2: 021 (i) テストの件数 を実 CI の入力で判定する", () => {
  const fullExecuted = (
    windowsFiles: Record<string, number>,
    linuxFiles = {
      [`${testRootSegment}/a.test.ts`]: 1,
      [`${testRootSegment}/b.test.ts`]: 1,
      [`${testRootSegment}/doctor.test.ts`]: 1,
      [`${testRootSegment}/readability.test.ts`]: 1,
      [`${testRootSegment}/rule-drift.test.ts`]: 1,
    },
  ) =>
    executedEntries("full", [
      { unit: "harness-check-linux", report: report(linuxFiles) },
      { unit: "harness-check-windows", report: report(windowsFiles) },
    ]);
  const windowsAll = {
    [`${testRootSegment}/a.test.ts`]: 1,
    [`${testRootSegment}/b.test.ts`]: 1,
    [`${testRootSegment}/readability.test.ts`]: 1,
    [`${testRootSegment}/rule-drift.test.ts`]: 1,
  };

  it("全部が実行された full lane の run は通る", () => {
    expect(admit("full", fullExecuted(windowsAll))).toEqual({ ok: true });
  });

  it("Windows の 1 ファイルが欠けた run は denominator_shrunk (合計では隠せない)", () => {
    const { [`${testRootSegment}/b.test.ts`]: _dropped, ...shrunk } = windowsAll;
    expect(admit("full", fullExecuted(shrunk))).toMatchObject({
      ok: false,
      reason: "denominator_shrunk",
    });
  });

  it("全件 skip のファイルが skip だけで報告に出ていれば admit される (cases 0 は存在のみ)", () => {
    const skipOnly = {
      testResults: [
        {
          name: absolutePosix("work", "repo", ...testRootSegment.split("/"), "b.test.ts"),
          assertionResults: [{ status: "skipped" }],
        },
      ],
    };
    const windows = executedEntries("full", [
      {
        unit: "harness-check-windows",
        report: report({
          [`${testRootSegment}/a.test.ts`]: 1,
          [`${testRootSegment}/readability.test.ts`]: 1,
          [`${testRootSegment}/rule-drift.test.ts`]: 1,
        }),
      },
      { unit: "harness-check-windows", report: skipOnly },
    ]);
    const linux = executedEntries("full", [
      {
        unit: "harness-check-linux",
        report: report({
          [`${testRootSegment}/a.test.ts`]: 1,
          [`${testRootSegment}/b.test.ts`]: 0,
          [`${testRootSegment}/doctor.test.ts`]: 1,
          [`${testRootSegment}/readability.test.ts`]: 1,
          [`${testRootSegment}/rule-drift.test.ts`]: 1,
        }),
      },
    ]);
    expect(admit("full", [...linux, ...windows])).toEqual({ ok: true });
  });

  it("全件 skip のファイル自体が報告から消えたら denominator_shrunk", () => {
    const { [`${testRootSegment}/b.test.ts`]: _dropped, ...shrunk } = windowsAll;
    expect(admit("full", fullExecuted(shrunk))).toMatchObject({
      ok: false,
      reason: "denominator_shrunk",
    });
  });

  it("Linux の報告が無い (upload されなかった) run は denominator_shrunk", () => {
    const executed = executedEntries("full", [
      { unit: "harness-check-windows", report: report(windowsAll) },
    ]);
    expect(admit("full", executed)).toMatchObject({ ok: false, reason: "denominator_shrunk" });
  });

  it("ファイルの件数が 0 の報告でも、ファイルが報告に在れば admit される (暫定: 存在のみ、#2250 で強化)", () => {
    expect(
      admit("full", fullExecuted({ ...windowsAll, [`${testRootSegment}/a.test.ts`]: 0 })),
    ).toEqual({
      ok: true,
    });
  });

  it("doc lane: harness-check-static の記録があり、回帰が空の run は通り、記録が無い run は落ちる", () => {
    const ok = executedEntries("doc", [
      {
        unit: "harness-check-static",
        report: report({
          [`${testRootSegment}/readability.test.ts`]: 4,
          [`${testRootSegment}/rule-drift.test.ts`]: 2,
        }),
      },
    ]);
    expect(admit("doc", ok)).toEqual({ ok: true });
    expect(admit("doc", [])).toMatchObject({ ok: false, reason: "denominator_shrunk" });
  });
});

describe("G2: workflow が報告を upload し、集約が実 CI の入力を渡す", () => {
  const wf = cloneWorkflow();
  const steps = (job: string) => (wf.jobs[job]?.steps ?? []) as Record<string, unknown>[];
  const uploads = (job: string) =>
    steps(job).filter((s) => String(s.name).startsWith("upload unit vitest report"));

  it("Linux・static・Windows の各単位が、parse できる名前で JSON 報告を always() で upload する", () => {
    for (const [job, prefix] of [
      ["harness-check-linux", "unit-report-harness-check-linux-attempt-"],
      ["harness-check-static", "unit-report-harness-check-static-attempt-"],
      ["harness-check-windows", "unit-report-harness-check-windows-"],
    ] as const) {
      const [upload] = uploads(job);
      expect(uploads(job), job).toHaveLength(1);
      expect(upload?.if).toBe(expr("always()"));
      const name = String((upload?.with as { name: string }).name);
      expect(name.startsWith(prefix), name).toBe(true);
      const concrete = name
        .replace(expr("github.run_attempt"), "1")
        .replace(expr("strategy.job-index"), "0");
      expect(parseReportArtifactName(concrete)?.unit, concrete).toBe(job);
    }
  });

  it("Linux の全回帰と doc lane の検査は JSON 報告を書く", () => {
    const run = (job: string, name: string) => String(steps(job).find((s) => s.name === name)?.run);
    expect(run("harness-check-linux", "test — 全回帰 (vitest run)")).toContain("--reporter=json");
    expect(run("harness-check-static", "doc lane checks (readability / rule-drift)")).toContain(
      "--reporter=json",
    );
  });

  it("集約は報告を download し、shadow と受け入れの step に UNIT_REPORT_DIR と CI_LANE を渡す", () => {
    const agg = steps("harness-check");
    const names = agg.map((s) => String(s.name));
    const download = names.indexOf("download unit vitest reports");
    expect(download).toBeGreaterThan(-1);
    for (const name of [
      "record unit selection (shadow, never enabled)",
      "admit unit results (exact head, run, attempt)",
    ]) {
      const step = agg[names.indexOf(name)] as { env: Record<string, string> };
      expect(names.indexOf(name)).toBeGreaterThan(download);
      expect(Object.keys(step.env)).toEqual(expect.arrayContaining(["UNIT_REPORT_DIR", "CI_LANE"]));
      expect(step.env.CI_LANE).toContain("needs.classify.outputs.lane");
    }
  });
});

describe("受け入れ ok の既知の制限の明記 (#2179 G2)", () => {
  it("AT 照合が未供給であることと件数が暫定でファイルの存在のみであることを summary 文言に含む", () => {
    expect(ADMIT_LIMITS_NOTICE).toContain(
      "AT 照合は未供給 (expected_ats/executed_ats 空、#2179 sub-issue で設計中)",
    );
    expect(ADMIT_LIMITS_NOTICE).toContain("cases 0、#2250 の list mode で強化予定");
    expect(
      readFileSync(join(headSnapshotRoot(), "dev/scripts/ci-unit-selection.mjs"), "utf8"),
    ).toContain(["受け入れ: ok\\n", "$", "{ADMIT_LIMITS_NOTICE}"].join(""));
  });
});
