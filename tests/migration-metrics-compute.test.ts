import { describe, expect, it } from "vitest";
import { computeMigrationMetrics } from "../src/github/migration-metrics.ts";
import { percentile, summarize } from "../src/github/migration-metrics-aggregate.ts";
import { MetricsError } from "../src/github/migration-metrics-types.ts";
import { pr, snap, WINDOW } from "./support/migration-metrics-fixture.ts";

const rows = (s: ReturnType<typeof snap>) => computeMigrationMetrics(s, WINDOW);

describe("CANDIDATE-U-MIGMET-001 百分位と中央値", () => {
  it("nearest-rank と偶数件の平均で、平均や補間を使わない", () => {
    expect(summarize([5])).toMatchObject({ median: 5, p90: 5 });
    expect(summarize([100, 1, 4, 3, 2]).median).toBe(3);
    expect(summarize([10, 1, 3, 2]).median).toBe(2.5);
    const ten = summarize([10, 9, 8, 7, 6, 5, 4, 3, 2, 1]);
    expect([ten.p75, ten.p90, ten.max]).toEqual([8, 9, 10]);
    expect(percentile([], 90)).toBeNull();
    expect(summarize([])).toEqual({
      n: 0,
      median: null,
      p75: null,
      p90: null,
      max: null,
      sum: null,
    });
  });
});

describe("CANDIDATE-U-MIGMET-002 run の帰属", () => {
  it("commit 集合の run だけを数え、distinct_heads は SHA の重複を 1 と数える", () => {
    const p = pr(1, {
      commits: [
        { oid: "a", parents: 1, message: "" },
        { oid: "b", parents: 1, message: "" },
      ],
      runs: [
        { databaseId: 1, headSha: "a", conclusion: "success" },
        { databaseId: 2, headSha: "b", conclusion: "failure" },
        { databaseId: 3, headSha: "z", conclusion: "failure" },
        { databaseId: 4, headSha: "b", conclusion: "cancelled" },
      ],
    });
    const row = rows(snap([p])).perPr[0];
    expect([row?.ci_runs, row?.failed_runs, row?.distinct_heads]).toEqual([3, 2, 2]);
  });
});

describe("CANDIDATE-U-MIGMET-003 欠測は 0 ではない", () => {
  it("run 取得失敗の PR は null で、指標ごとに n + 欠測 = prCount", () => {
    const withRuns = (n: number, count: number) =>
      pr(n, {
        commits: [{ oid: `h${n}`, parents: 1, message: "" }],
        runs: Array.from({ length: count }, (_, i) => ({
          databaseId: n * 100 + i,
          headSha: `h${n}`,
          conclusion: "success",
        })),
      });
    const report = rows(
      snap([withRuns(1, 2), pr(2, { runs: null }), withRuns(3, 4)], {
        receipts: [
          { pr: 1, verdict: "PASS" },
          { pr: 2, verdict: "PASS" },
          { pr: 3, verdict: "PASS" },
        ],
      }),
    );
    expect(report.perPr[1]?.ci_runs).toBeNull();
    expect(report.missing.ci_runs).toEqual([{ reason: "fetch_failed", count: 1 }]);
    expect(report.missing.failed_runs).toEqual([{ reason: "fetch_failed", count: 1 }]);
    expect(report.missing.distinct_heads).toEqual([{ reason: "fetch_failed", count: 1 }]);
    expect(report.missing.flag_receipts).toEqual([]);
    expect(report.rework.all.ci_runs).toMatchObject({ n: 2, median: 3 });
    expect(report.rework.all.flag_receipts.n).toBe(3);
    for (const k of ["ci_runs", "flag_receipts"] as const) {
      const miss = report.missing[k].reduce((a, m) => a + m.count, 0);
      expect(report.rework.all[k].n + miss).toBe(report.window.prCount);
    }
  });
});

describe("CANDIDATE-U-MIGMET-004 FLAG receipt", () => {
  it("pr 一致・revision 重複 1 件・PASS 除外・receipt 無しは欠測", () => {
    const receipts = [
      { pr: 10, verdict: "FLAG", reviewRevision: "r1" },
      { pr: 10, verdict: "FLAG", reviewRevision: "r2" },
      { pr: 10, verdict: "FLAG", reviewRevision: "r1" },
      { pr: 10, verdict: "PASS", reviewRevision: "r3" },
      { pr: 12, verdict: "FLAG", reviewRevision: "r9" },
    ];
    const report = rows(snap([pr(10), pr(11)], { receipts }));
    expect(report.perPr.map((r) => r.flag_receipts)).toEqual([2, null]);
    expect(report.missing.flag_receipts).toEqual([{ reason: "receipt_absent", count: 1 }]);
  });
  it("receipt を読めないときは fetch_failed で 0 にしない", () => {
    const report = rows(snap([pr(10)], { receipts: null }));
    expect(report.perPr[0]?.flag_receipts).toBeNull();
    expect(report.missing.flag_receipts).toEqual([{ reason: "fetch_failed", count: 1 }]);
  });
});

describe("CANDIDATE-U-MIGMET-005 rechain", () => {
  it("force-push と base 変更と main merge commit の合計。Merge pull request は数えない", () => {
    const commits = [
      { oid: "m1", parents: 2, message: "Merge branch 'main' into x" },
      { oid: "m2", parents: 2, message: "Merge pull request #1 from a/b" },
      { oid: "m3", parents: 2, message: "Merge remote-tracking branch 'origin/main'" },
    ];
    const ok = rows(snap([pr(1, { commits, timeline: { forcePushed: 2, baseChanged: 1 } })]));
    expect(ok.perPr[0]?.rechain).toBe(5);
    const failed = rows(snap([pr(1, { commits, timeline: null })]));
    expect(failed.perPr[0]?.rechain).toBeNull();
    expect(failed.missing.rechain).toEqual([{ reason: "fetch_failed", count: 1 }]);
  });
  it("commit 2 件構成 (Merge branch 'main' 1 件、Merge pull request 1 件) と timeline 3 件で 4", () => {
    const commits = [
      { oid: "m1", parents: 2, message: "Merge branch 'main' into x" },
      { oid: "m2", parents: 2, message: "Merge pull request #1 from a/b" },
    ];
    const r = rows(snap([pr(1, { commits, timeline: { forcePushed: 2, baseChanged: 1 } })]));
    expect(r.perPr[0]?.rechain).toBe(4);
  });
});

describe("CANDIDATE-U-MIGMET-006 Issue の紐付け", () => {
  const issue = (number: number, createdAt: string) => ({ number, createdAt });
  const lead = (p: ReturnType<typeof pr>, index = {}) =>
    rows(snap([p], { issueIndex: index })).perPr[0];
  it("closingIssuesReferences を本文の先頭 #N より優先する", () => {
    const p = pr(1, { body: "see #3", closingIssues: [issue(7, "2026-05-31T00:00:00Z")] });
    expect(lead(p)?.issue).toBe(7);
  });
  it("参照が空なら本文の keyword 付き最初の 1 件", () => {
    const p = pr(1, { body: "Refs #9 and Closes #4" });
    const r = lead(p, { "9": issue(9, "2026-05-31T00:00:00Z") });
    expect([r?.issue, r?.issue_to_merge_h]).toEqual([9, 26]);
  });
  it("PR 番号・参照なしは issue_unresolved、自 PR は紐付けない", () => {
    const asPr = pr(1, { body: "Closes #5" });
    const r1 = rows(
      snap([asPr], {
        issueIndex: { "5": { number: 5, createdAt: "2026-05-01T00:00:00Z", isPullRequest: true } },
      }),
    );
    expect(r1.perPr[0]?.issue_to_merge_h).toBeNull();
    const none = rows(snap([pr(2), pr(3, { body: "Closes #3" })]));
    expect(none.missing.issue_to_merge_h).toEqual([{ reason: "issue_unresolved", count: 2 }]);
    const self = pr(4, { closingIssues: [issue(4, "2026-05-01T00:00:00Z")] });
    expect(lead(self)?.issue).toBeNull();
  });
  it("mergedAt < createdAt は invalid_time で除外", () => {
    const bad = pr(1, { mergedAt: "2026-05-31T00:00:00Z" });
    const report = rows(snap([bad, pr(2)]));
    expect(report.missing.pr_open_to_merge_h).toEqual([{ reason: "invalid_time", count: 1 }]);
    expect(report.lead_time.all.pr_open_to_merge_h.n).toBe(1);
  });
  it("複数の closing issue は createdAt 最早、同時刻は番号小。入力順に依存しない", () => {
    const a = issue(12, "2026-01-02T00:00:00Z");
    const b = issue(8, "2026-01-03T00:00:00Z");
    const c = issue(5, "2026-01-02T00:00:00Z");
    expect(lead(pr(1, { closingIssues: [b, a, c] }))?.issue).toBe(5);
    expect(lead(pr(1, { closingIssues: [c, a, b] }))?.issue).toBe(5);
  });
});

describe("CANDIDATE-U-MIGMET-008 分割・決定性・窓", () => {
  it("docs のみの PR と混在 PR を kind ごとに分ける", () => {
    const docs = pr(1, { files: ["docs/a.md"] });
    const mixed = pr(2, { files: ["docs/a.md", "src/a.ts"] });
    const r = rows(snap([docs, mixed]));
    expect(r.perPr.map((x) => x.kind)).toEqual(["docs", "non_docs"]);
    expect(
      [r.lead_time.all, r.lead_time.docs, r.lead_time.non_docs].map((s) => s.pr_open_to_merge_h.n),
    ).toEqual([2, 1, 1]);
  });
  it("classifies only the old and placed docs roots as docs-only", () => {
    const movedDocs = pr(3, { files: ["dev/docs/design/harness/L6-x.md"] });
    const mixed = pr(4, { files: ["dev/docs/a.md", "dev/tests/a.test.ts"] });
    const nearby = pr(5, { files: ["dev/docsish/a.md"] });
    const result = rows(snap([movedDocs, mixed, nearby]));

    expect(result.perPr.map((row) => row.kind)).toEqual(["docs", "non_docs", "non_docs"]);
  });
  it("同じ入力から bit 単位で同じ JSON を返す", () => {
    const s = snap([pr(2), pr(1)]);
    expect(JSON.stringify(rows(s))).toBe(JSON.stringify(rows(s)));
  });
  it("since > until と窓外の PR は invalid_window", () => {
    const bad = () =>
      computeMigrationMetrics(snap([pr(1)]), { since: WINDOW.until, until: WINDOW.since });
    expect(bad).toThrow(MetricsError);
    const outside = () =>
      computeMigrationMetrics(snap([pr(1)]), {
        since: "2027-01-01T00:00:00Z",
        until: "2027-02-01T00:00:00Z",
      });
    expect(outside).toThrow(/outside the window/);
  });
});
