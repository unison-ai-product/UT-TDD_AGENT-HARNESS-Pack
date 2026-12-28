import type { Stats } from "./migration-metrics-types.ts";

/** nearest-rank 百分位 (昇順、ceil(p/100*n) 番目、1 始まり)。n=0 は null。 */
export function percentile(sorted: readonly number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[rank - 1] ?? null;
}

/** 中央値。偶数件は中央 2 値の平均。n=0 は null。 */
export function median(sorted: readonly number[]): number | null {
  const n = sorted.length;
  if (n === 0) return null;
  const mid = n >> 1;
  if (n % 2 === 1) return sorted[mid] ?? null;
  return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

/** 出力の直前だけで使う 2 桁丸め。 */
export function round2(value: number | null): number | null {
  return value === null ? null : Math.round(value * 100) / 100;
}

/** 値の列から集計を作る。平均は出さない。丸めは最後に 1 回だけ。 */
export function summarize(values: readonly number[]): Stats {
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    n: sorted.length,
    median: round2(median(sorted)),
    p75: round2(percentile(sorted, 75)),
    p90: round2(percentile(sorted, 90)),
    max: round2(sorted.length === 0 ? null : (sorted[sorted.length - 1] ?? null)),
    sum: sorted.length === 0 ? null : round2(sum),
  };
}
