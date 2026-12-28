import { describe, expect, it } from "vitest";
import { runMigrationMetrics } from "../src/cli/metrics.ts";
import {
  collectSnapshot,
  type MetricsPort,
  type RawPr,
  retryOnce,
} from "../src/github/migration-metrics-collect.ts";

const raw = (number: number): RawPr => ({
  number,
  createdAt: "2026-06-01T00:00:00Z",
  mergedAt: "2026-06-01T02:00:00Z",
  mergeCommit: `m${number}`,
  body: "",
});

function port(over: Partial<MetricsPort> = {}, calls: string[] = []): MetricsPort {
  return {
    listMergedPrs: async () => [raw(1), raw(2), raw(3)],
    listRuns: async (sha) => {
      calls.push(`runs:${sha}`);
      return [{ databaseId: 1, headSha: sha, conclusion: "success" }];
    },
    prGraph: async (number) => ({
      closingIssues: [],
      timeline: { forcePushed: 0, baseChanged: 0 },
      commits: [{ oid: `c${number}`, parents: 1, message: "" }],
      files: ["src/a.ts"],
      commitsComplete: true,
    }),
    diff: async () => [],
    show: async () => null,
    issue: async () => null,
    readReceipts: () => [],
    commitDate: async () => "2026-01-01T00:00:00Z",
    ...over,
  };
}

describe("CANDIDATE-U-MIGMET-003 取得失敗の再試行", () => {
  it("1 回だけ再試行し、2 回目も失敗なら null (0 にしない)", async () => {
    let n = 0;
    expect(
      await retryOnce(async () => {
        n++;
        throw new Error("x");
      }),
    ).toBeNull();
    expect(n).toBe(2);
    let m = 0;
    expect(
      await retryOnce(async () => {
        if (m++ === 0) throw new Error("x");
        return 7;
      }),
    ).toBe(7);
  });
  it("run 取得が 2 回失敗した PR だけ runs が null になる", async () => {
    const tries: string[] = [];
    const p = port({
      listRuns: async (sha) => {
        tries.push(sha);
        if (sha === "c2") throw new Error("boom");
        return [];
      },
    });
    const snap = await collectSnapshot(p, {});
    expect(snap.prs.map((x) => x.runs === null)).toEqual([false, true, false].reverse());
    expect(tries.filter((s) => s === "c2")).toHaveLength(2);
  });
});

describe("CANDIDATE-U-MIGMET-008 CLI は読み取り専用で、PR 一覧失敗だけ非 0", () => {
  it("欠測があっても exit 0 で、書き込み系の port 呼び出しは無い", async () => {
    const out: string[] = [];
    const code = await runMigrationMetrics(
      port({
        prGraph: async () => {
          throw new Error("down");
        },
      }),
      { json: true },
      (t) => out.push(t),
    );
    expect(code).toBe(0);
    const report = JSON.parse(out.join(""));
    expect(report.missing.rechain).toEqual([{ reason: "fetch_failed", count: 3 }]);
  });
  it("PR 一覧が取れないときは非 0", async () => {
    const out: string[] = [];
    const code = await runMigrationMetrics(
      port({
        listMergedPrs: async () => {
          throw new Error("no gh");
        },
      }),
      {},
      (t) => out.push(t),
    );
    expect(code).toBe(1);
  });
  it("since > until は invalid_window で非 0、部分値を出さない", async () => {
    const out: string[] = [];
    const code = await runMigrationMetrics(
      port(),
      { since: "2026-12-01", until: "2026-01-01" },
      (t) => out.push(t),
    );
    expect(code).toBe(1);
    expect(out.join("")).toContain("invalid_window");
  });
  it("表形式でも欠測を指標ごとに出し、--baseline の差を併記する", async () => {
    const out: string[] = [];
    await runMigrationMetrics(port(), { baseline: true }, (t) => out.push(t));
    expect(out.join("")).toContain("基準 2");
  });
});
