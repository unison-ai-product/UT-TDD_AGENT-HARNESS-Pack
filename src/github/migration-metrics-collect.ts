import { firstBodyIssueRef } from "./migration-metrics-issue.ts";
import { codeUnitOf } from "./migration-metrics-removal.ts";
import type {
  CommitRef,
  DiffEntry,
  IssueRef,
  MetricsSnapshot,
  PrSnapshot,
  ReceiptRef,
  RunRef,
} from "./migration-metrics-types.ts";

/** gh の merged PR 一覧の 1 行 (収集 port が返す)。 */
export interface RawPr {
  number: number;
  createdAt: string;
  mergedAt: string;
  mergeCommit: string;
  body: string;
}

export interface PrGraph {
  closingIssues: IssueRef[];
  timeline: { forcePushed: number; baseChanged: number } | null;
  commits: CommitRef[];
  /** diff の全 path (docs のみの PR 判定に使う)。 */
  files: string[];
  /** commits が全件か (100 件超は false。run の帰属が確定しないので runs を欠測にする)。 */
  commitsComplete: boolean;
}

/** 読み取り専用の収集 port。失敗は reject / throw で表す。 */
export interface MetricsPort {
  /** `range` は gh の `merged:` 検索の値 (例 `2026-12-01..2026-12-10`)。 */
  listMergedPrs(limit: number, range?: string): Promise<RawPr[]>;
  listRuns(sha: string): Promise<RunRef[]>;
  prGraph(number: number): Promise<PrGraph>;
  diff(mergeCommit: string): Promise<DiffEntry[]>;
  show(rev: string, path: string): Promise<string | null>;
  issue(number: number): Promise<IssueRef | null>;
  readReceipts(): ReceiptRef[];
  /** SHA の committer 日時 (ISO)。窓の端を SHA で与えたときに使う。 */
  commitDate(rev: string): Promise<string>;
}

export interface CollectWindow {
  since?: string;
  until?: string;
  /** 窓が与えられないときの直近 N 本 (既定 40)。 */
  limit?: number;
}

export const DEFAULT_WINDOW_PRS = 40;
/** 窓あり取得の上限。到達したら取りこぼしを避けるため窓を狭めさせる。 */
export const FETCH_LIMIT = 200;

/** 失敗した呼び出しは 1 回だけ再試行し、なお失敗なら null (欠測)。0 に丸めない。 */
export async function retryOnce<T>(call: () => Promise<T>): Promise<T | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await call();
    } catch {
      // 2 回目も失敗したら null を返す。
    }
  }
  return null;
}

/** 同時実行数を絞った map。結果は入力順。 */
export async function mapLimited<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

async function collectRuns(port: MetricsPort, shas: readonly string[]): Promise<RunRef[] | null> {
  const lists = await Promise.all(shas.map((sha) => retryOnce(() => port.listRuns(sha))));
  if (lists.some((l) => l === null)) return null;
  return lists.flatMap((l) => l ?? []);
}

async function collectRemoval(port: MetricsPort, raw: RawPr): Promise<PrSnapshot["removal"]> {
  const entries = await port.diff(raw.mergeCommit);
  const before: Record<string, string> = {};
  const after: Record<string, string> = {};
  for (const e of entries) {
    if (!codeUnitOf(e.path)) continue;
    if (e.status !== "A") {
      const old = e.oldPath ?? e.path;
      const text = await port.show(`${raw.mergeCommit}^1`, old);
      if (text !== null) before[old] = text;
    }
    if (e.status !== "D") {
      const text = await port.show(raw.mergeCommit, e.path);
      if (text !== null) after[e.path] = text;
    }
  }
  return { entries, before, after };
}

async function collectPr(port: MetricsPort, raw: RawPr): Promise<PrSnapshot> {
  const graph = await retryOnce(() => port.prGraph(raw.number));
  const commits = graph?.commits ?? [];
  const [runs, removal] = await Promise.all([
    graph?.commitsComplete
      ? collectRuns(
          port,
          commits.map((c) => c.oid),
        )
      : Promise.resolve(null),
    collectRemoval(port, raw),
  ]);
  return {
    number: raw.number,
    createdAt: raw.createdAt,
    mergedAt: raw.mergedAt,
    body: raw.body,
    files: graph?.files ?? [],
    commits,
    runs,
    timeline: graph?.timeline ?? null,
    closingIssues: graph?.closingIssues ?? [],
    removal,
  };
}

function inWindow(raw: RawPr, window: CollectWindow): boolean {
  const merged = Date.parse(raw.mergedAt);
  if (window.since && merged < Date.parse(window.since)) return false;
  if (window.until && merged > Date.parse(window.until)) return false;
  return true;
}

/**
 * snapshot を作る。PR 一覧の取得失敗と diff の取得失敗は例外 (全面失敗)。run・timeline・receipt の
 * 失敗は該当項目だけ null にして欠測として運ぶ。GitHub への書き込みは行わない。
 */
export async function collectSnapshot(
  port: MetricsPort,
  window: CollectWindow,
): Promise<MetricsSnapshot> {
  const windowed = Boolean(window.since || window.until);
  const want = window.limit ?? DEFAULT_WINDOW_PRS;
  const from = window.since?.slice(0, 10);
  const to = window.until?.slice(0, 10);
  const range = from && to ? `${from}..${to}` : from ? `>=${from}` : to ? `<=${to}` : undefined;
  const listed = await port.listMergedPrs(windowed ? FETCH_LIMIT : want, range);
  if (windowed && listed.length >= FETCH_LIMIT) {
    throw new Error(`window has ${FETCH_LIMIT}+ merged PRs; narrow --since/--until`);
  }
  const raws = listed
    .filter((raw) => inWindow(raw, window))
    .sort((a, b) => b.number - a.number)
    .slice(0, windowed ? undefined : want);
  const prs = await mapLimited(raws, 4, (raw) => collectPr(port, raw));
  const issueIndex: Record<string, IssueRef> = {};
  for (const pr of prs) {
    const n = firstBodyIssueRef(pr.body);
    if (n === null || issueIndex[String(n)]) continue;
    const ref = await retryOnce(() => port.issue(n));
    if (ref) issueIndex[String(n)] = ref;
  }
  let receipts: ReceiptRef[] | null = null;
  try {
    receipts = port.readReceipts();
  } catch {
    receipts = null;
  }
  return { prs, receipts, issueIndex };
}
