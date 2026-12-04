/**
 * 滞留の検出の取得・キャッシュ・表示の組み立て (UTV4-FR-083、L6 stall-detection.md §8.1)。
 *
 * GitHub の取得、repo の記録の読み、キャッシュの読み書きは port として受け取り、この module は
 * 副作用を持たない。`loadStalls` は例外を投げない (session を止めず、取得の失敗で exit を失敗にしない)。
 */
import type { ReviewReceipt, ReviewRequest } from "../feedback/review-dispatch.ts";
import { parseZonedTimestamp } from "../feedback/review-receipt-match.ts";
import {
  detectStalls,
  formatStallLines,
  type StallInput,
  type StallIssue,
  type StallItem,
  type StallPr,
} from "./stall-detection.ts";

/** GitHub の取得全体の予算 (GH_COMMAND_TIMEOUT_MS と同じ 30 秒)。 */
export const STALL_FETCH_TIMEOUT_MS = 30_000;
/** 取得に失敗したときに使えるキャッシュの最大の古さ (仮の値。L6 §8.1、§10 Q4)。 */
export const STALL_CACHE_MAX_AGE_MIN = 180;

const MS_PER_MIN = 60_000;

export interface StallGithubSnapshot {
  prs: StallPr[];
  issues: StallIssue[];
}

/** 入力のスナップショットと取得時刻。出力 (items) はキャッシュしない。 */
export interface StallCache {
  fetchedAt: string;
  github: StallGithubSnapshot;
}

export interface StallReviewRecords {
  reviewRequests: ReviewRequest[];
  reviewReceipts: ReviewReceipt[];
}

export interface StallLoadPorts {
  /** 失敗・打ち切り・不完全な取得 (ページの取りこぼし) は throw する。 */
  fetchGithub: (timeoutMs: number) => StallGithubSnapshot;
  /** repo の記録。毎回読み、キャッシュしない。読めなければ throw する。 */
  readReviewRecords: () => StallReviewRecords;
  /** 無い・読めない・形が違うときは undefined。 */
  readCache: () => StallCache | undefined;
  writeCache: (cache: StallCache) => void;
}

export type StallLoadResult =
  | { items: StallItem[]; fetchedAt: string; stale: boolean }
  | { unavailable: true };

const UNAVAILABLE: StallLoadResult = { unavailable: true };

function compose(github: StallGithubSnapshot, records: StallReviewRecords): StallInput {
  return {
    prs: github.prs,
    issues: github.issues,
    reviewRequests: records.reviewRequests,
    reviewReceipts: records.reviewReceipts,
  };
}

function isSnapshot(value: unknown): value is StallGithubSnapshot {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<StallGithubSnapshot>;
  return Array.isArray(candidate.prs) && Array.isArray(candidate.issues);
}

function fromCache(
  ports: StallLoadPorts,
  records: StallReviewRecords,
  nowMs: number,
): StallLoadResult {
  const cache = ports.readCache();
  if (cache === undefined || !isSnapshot(cache.github)) return UNAVAILABLE;
  const fetchedMs = parseZonedTimestamp(cache.fetchedAt);
  if (fetchedMs === undefined || fetchedMs > nowMs) return UNAVAILABLE;
  if (nowMs - fetchedMs > STALL_CACHE_MAX_AGE_MIN * MS_PER_MIN) return UNAVAILABLE;
  return {
    items: detectStalls(compose(cache.github, records), nowMs),
    fetchedAt: cache.fetchedAt,
    stale: true,
  };
}

/** L6 §8.1。取得に成功すれば最新、失敗すれば 180 分以内のキャッシュ (stale)、無ければ unavailable。 */
export function loadStalls(ports: StallLoadPorts, nowMs: number): StallLoadResult {
  try {
    const fetchedAt = new Date(nowMs).toISOString();
    const records = ports.readReviewRecords();
    let github: StallGithubSnapshot;
    try {
      github = ports.fetchGithub(STALL_FETCH_TIMEOUT_MS);
    } catch {
      return fromCache(ports, records, nowMs);
    }
    try {
      ports.writeCache({ fetchedAt, github });
    } catch {
      // キャッシュの書き込みの失敗は、今回の結果に影響させない。
    }
    return { items: detectStalls(compose(github, records), nowMs), fetchedAt, stale: false };
  } catch {
    return UNAVAILABLE;
  }
}

/** L6 §8.1。session の開始の digest と `roadmap next` が同じ行を表示するための関数。 */
export function formatStallSection(result: StallLoadResult): string[] {
  if ("unavailable" in result) return ["stalls: unavailable (GitHub を読めない)"];
  const lines = result.stale ? [`stalls: stale snapshot (fetchedAt=${result.fetchedAt})`] : [];
  if (result.items.length === 0) return [...lines, "stalls: none"];
  return [...lines, ...formatStallLines(result.items)];
}
