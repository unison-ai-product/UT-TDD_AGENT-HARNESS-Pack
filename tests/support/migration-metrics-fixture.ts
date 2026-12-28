import type { MetricsSnapshot, PrSnapshot } from "../../src/github/migration-metrics-types.ts";

export const WINDOW = { since: "2026-01-01T00:00:00Z", until: "2026-12-31T23:59:59Z" };

/** 最小の PR。mergedAt は createdAt の 2 時間後。 */
export function pr(number: number, over: Partial<PrSnapshot> = {}): PrSnapshot {
  return {
    number,
    createdAt: "2026-06-01T00:00:00Z",
    mergedAt: "2026-06-01T02:00:00Z",
    body: "",
    files: ["src/a.ts"],
    commits: [{ oid: `c${number}`, parents: 1, message: "feat: x" }],
    runs: [],
    timeline: { forcePushed: 0, baseChanged: 0 },
    closingIssues: [],
    removal: { entries: [], before: {}, after: {} },
    ...over,
  };
}

export function snap(prs: PrSnapshot[], over: Partial<MetricsSnapshot> = {}): MetricsSnapshot {
  return { prs, receipts: [], issueIndex: {}, ...over };
}
