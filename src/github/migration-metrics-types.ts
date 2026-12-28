/** v4 移行の進み具合の 3 指標 (#947) の型。L6 migration-progress-metrics.md §4 が正本。 */

export type Unit = "design_topic" | "doctor_check" | "cli_command";
export const UNITS: readonly Unit[] = ["design_topic", "doctor_check", "cli_command"];

export type Kind = "all" | "docs" | "non_docs";
export const KINDS: readonly Kind[] = ["all", "docs", "non_docs"];

export type ReworkItem = "ci_runs" | "failed_runs" | "distinct_heads" | "flag_receipts" | "rechain";
export type LeadItem = "pr_open_to_merge_h" | "issue_to_merge_h";
export type MetricKey = ReworkItem | LeadItem;
export const REWORK_ITEMS: readonly ReworkItem[] = [
  "ci_runs",
  "failed_runs",
  "distinct_heads",
  "flag_receipts",
  "rechain",
];
export const LEAD_ITEMS: readonly LeadItem[] = ["pr_open_to_merge_h", "issue_to_merge_h"];
export const METRIC_KEYS: readonly MetricKey[] = [...REWORK_ITEMS, ...LEAD_ITEMS];

export type MissingReason = "fetch_failed" | "receipt_absent" | "invalid_time" | "issue_unresolved";

export interface DiffEntry {
  status: "A" | "D" | "M" | "R";
  path: string;
  /** status R のときの旧 path。 */
  oldPath?: string;
}

export interface PrRemovalInput {
  entries: DiffEntry[];
  /** first parent 側の内容 (key = path)。無いファイルは key 無し。 */
  before: Record<string, string>;
  /** merge commit 側の内容 (key = path)。 */
  after: Record<string, string>;
}

export interface RunRef {
  databaseId: number;
  headSha: string;
  conclusion: string | null;
}

export interface CommitRef {
  oid: string;
  parents: number;
  message: string;
}

export interface IssueRef {
  number: number;
  createdAt: string;
  isPullRequest?: boolean;
}

export interface ReceiptRef {
  pr: number;
  verdict: string;
  reviewRevision?: string;
}

export interface PrSnapshot {
  number: number;
  createdAt: string;
  mergedAt: string;
  body: string;
  /** diff の全 path (docs のみの PR 判定に使う)。 */
  files: string[];
  commits: CommitRef[];
  /** null = 取得失敗 (再試行後)。 */
  runs: RunRef[] | null;
  /** null = 取得失敗。 */
  timeline: { forcePushed: number; baseChanged: number } | null;
  closingIssues: IssueRef[];
  removal: PrRemovalInput;
}

export interface MetricsSnapshot {
  prs: PrSnapshot[];
  /** null = receipt の読み取り失敗。 */
  receipts: ReceiptRef[] | null;
  /** 本文参照の Issue の解決結果 (key = 番号)。 */
  issueIndex: Record<string, IssueRef>;
}

export interface BaselineRef {
  ci_runs: number;
  failed_runs: number;
  flag_receipts: number;
  pr_open_to_merge_h: number;
  issue_to_merge_h: number;
}

export interface MetricsOptions {
  since: string;
  until: string;
  /** 表示側 (CLI) が差を併記するための参照値。集計には使わない。 */
  baseline?: BaselineRef;
}

export interface Stats {
  n: number;
  median: number | null;
  p75: number | null;
  p90: number | null;
  max: number | null;
  sum: number | null;
}

export type ItemStats<K extends string> = Record<K, Stats>;

export interface RemovalReport {
  added: Record<Unit, number>;
  removed: Record<Unit, number>;
  moved: number;
  meets_freeze_condition: boolean;
  extract_empty: string[];
}

export interface PerPrRow {
  number: number;
  kind: Exclude<Kind, "all">;
  issue: number | null;
  ci_runs: number | null;
  failed_runs: number | null;
  distinct_heads: number | null;
  flag_receipts: number | null;
  rechain: number | null;
  pr_open_to_merge_h: number | null;
  issue_to_merge_h: number | null;
}

export interface MetricsReport {
  schemaVersion: 1;
  window: { since: string; until: string; prCount: number };
  removal: RemovalReport;
  rework: Record<Kind, ItemStats<ReworkItem>>;
  lead_time: Record<Kind, ItemStats<LeadItem>>;
  missing: Record<MetricKey, { reason: MissingReason; count: number }[]>;
  perPr: PerPrRow[];
}

export class MetricsError extends Error {
  readonly code: "invalid_window";
  constructor(code: "invalid_window", message: string) {
    super(message);
    this.code = code;
  }
}
