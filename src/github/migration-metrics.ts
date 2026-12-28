import { dualRootDirs } from "../shared/dual-root-docs.ts";
import { summarize } from "./migration-metrics-aggregate.ts";
import { resolveIssue } from "./migration-metrics-issue.ts";
import { computeRemoval } from "./migration-metrics-removal.ts";
import type {
  ItemStats,
  Kind,
  MetricKey,
  MetricsOptions,
  MetricsReport,
  MetricsSnapshot,
  MissingReason,
  PerPrRow,
  PrSnapshot,
  ReceiptRef,
} from "./migration-metrics-types.ts";
import {
  KINDS,
  LEAD_ITEMS,
  METRIC_KEYS,
  MetricsError,
  REWORK_ITEMS,
} from "./migration-metrics-types.ts";

const HOUR_MS = 3_600_000;
const MAIN_MERGE = /^Merge (?:branch 'main'|remote-tracking branch)/;

type Row = PerPrRow;
type Misses = Partial<Record<MetricKey, MissingReason>>;
interface Acc {
  row: Row;
  miss: Misses;
}

function isDocsOnly(pr: PrSnapshot): boolean {
  const roots = dualRootDirs("docs");
  return (
    pr.files.length > 0 &&
    pr.files.every((file) => roots.some((root) => file.startsWith(`${root}/`)))
  );
}

function reworkOf(pr: PrSnapshot, receipts: ReceiptRef[] | null, acc: Acc): void {
  const { row, miss } = acc;
  if (pr.runs === null) {
    for (const k of ["ci_runs", "failed_runs", "distinct_heads"] as const) miss[k] = "fetch_failed";
  } else {
    const oids = new Set(pr.commits.map((c) => c.oid));
    const runs = new Map(pr.runs.filter((r) => oids.has(r.headSha)).map((r) => [r.databaseId, r]));
    row.ci_runs = runs.size;
    row.failed_runs = [...runs.values()].filter(
      (r) => r.conclusion === "failure" || r.conclusion === "cancelled",
    ).length;
    row.distinct_heads = new Set([...runs.values()].map((r) => r.headSha)).size;
  }
  if (receipts === null) {
    miss.flag_receipts = "fetch_failed";
  } else {
    const mine = receipts.filter((r) => r.pr === pr.number);
    if (mine.length === 0) {
      miss.flag_receipts = "receipt_absent";
    } else {
      const flags = mine.filter((r) => r.verdict === "FLAG");
      row.flag_receipts = new Set(flags.map((r, i) => r.reviewRevision ?? `\0${i}`)).size;
    }
  }
  if (pr.timeline === null) {
    miss.rechain = "fetch_failed";
  } else {
    const merges = pr.commits.filter((c) => c.parents === 2 && MAIN_MERGE.test(c.message)).length;
    row.rechain = pr.timeline.forcePushed + pr.timeline.baseChanged + merges;
  }
}

function leadOf(pr: PrSnapshot, snapshot: MetricsSnapshot, acc: Acc): void {
  const { row, miss } = acc;
  const created = Date.parse(pr.createdAt);
  const merged = Date.parse(pr.mergedAt);
  if (!(merged >= created)) {
    miss.pr_open_to_merge_h = "invalid_time";
    miss.issue_to_merge_h = "invalid_time";
    return;
  }
  row.pr_open_to_merge_h = (merged - created) / HOUR_MS;
  const issue = resolveIssue(pr, snapshot);
  row.issue = issue?.number ?? null;
  if (!issue) {
    miss.issue_to_merge_h = "issue_unresolved";
    return;
  }
  const hours = (merged - Date.parse(issue.createdAt)) / HOUR_MS;
  if (Number.isNaN(hours) || hours < 0) miss.issue_to_merge_h = "invalid_time";
  else row.issue_to_merge_h = hours;
}

function emptyRow(pr: PrSnapshot): Row {
  return {
    number: pr.number,
    kind: isDocsOnly(pr) ? "docs" : "non_docs",
    issue: null,
    ci_runs: null,
    failed_runs: null,
    distinct_heads: null,
    flag_receipts: null,
    rechain: null,
    pr_open_to_merge_h: null,
    issue_to_merge_h: null,
  };
}

function stats<K extends string>(rows: Row[], items: readonly K[], kind: Kind): ItemStats<K> {
  const scoped = kind === "all" ? rows : rows.filter((r) => r.kind === kind);
  const out = {} as ItemStats<K>;
  for (const item of items) {
    const values = scoped.map((r) => (r as unknown as Record<K, number | null>)[item]);
    out[item] = summarize(values.filter((v): v is number => v !== null));
  }
  return out;
}

function roundRow(row: Row): Row {
  const r2 = (v: number | null): number | null => (v === null ? null : Math.round(v * 100) / 100);
  return {
    ...row,
    pr_open_to_merge_h: r2(row.pr_open_to_merge_h),
    issue_to_merge_h: r2(row.issue_to_merge_h),
  };
}

function checkWindow(snapshot: MetricsSnapshot, options: MetricsOptions): void {
  const since = Date.parse(options.since);
  const until = Date.parse(options.until);
  if (Number.isNaN(since) || Number.isNaN(until) || since > until) {
    throw new MetricsError(
      "invalid_window",
      `invalid window: ${options.since} .. ${options.until}`,
    );
  }
  for (const pr of snapshot.prs) {
    const merged = Date.parse(pr.mergedAt);
    if (!(merged >= since && merged <= until)) {
      throw new MetricsError("invalid_window", `PR #${pr.number} is outside the window`);
    }
  }
}

/**
 * 3 指標の集計 (純関数)。I/O・現在時刻・環境変数に触れない。欠測は 0 にせず、指標ごとに
 * `n + Σ missing[指標].count = prCount` を保つ。
 */
export function computeMigrationMetrics(
  snapshot: MetricsSnapshot,
  options: MetricsOptions,
): MetricsReport {
  checkWindow(snapshot, options);
  const prs = [...snapshot.prs].sort((a, b) => a.number - b.number);
  const rows: Row[] = [];
  const missing = {} as MetricsReport["missing"];
  for (const key of METRIC_KEYS) missing[key] = [];
  for (const pr of prs) {
    const row = emptyRow(pr);
    const miss: Misses = {};
    reworkOf(pr, snapshot.receipts, { row, miss });
    leadOf(pr, snapshot, { row, miss });
    for (const key of METRIC_KEYS) {
      const reason = miss[key];
      if (!reason) continue;
      const entry = missing[key].find((m) => m.reason === reason);
      if (entry) entry.count++;
      else missing[key].push({ reason, count: 1 });
    }
    rows.push(row);
  }
  for (const key of METRIC_KEYS) missing[key].sort((a, b) => a.reason.localeCompare(b.reason));
  const rework = {} as MetricsReport["rework"];
  const lead = {} as MetricsReport["lead_time"];
  for (const kind of KINDS) {
    rework[kind] = stats(rows, REWORK_ITEMS, kind);
    lead[kind] = stats(rows, LEAD_ITEMS, kind);
  }
  return {
    schemaVersion: 1,
    window: { since: options.since, until: options.until, prCount: prs.length },
    removal: computeRemoval(prs),
    rework,
    lead_time: lead,
    missing,
    perPr: rows.map(roundRow),
  };
}
