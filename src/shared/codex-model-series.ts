/**
 * Codex の系列の表と、世代付き ID の解析・版の比較 (Issue #2939)。
 * 契約: dev/docs/design/harness/L6-function-design/codex-model-series-resolution.md §3
 *
 * 依存を持たない純粋な module。系列の列挙はこの表だけに置く。新しい系列は 1 行足し、
 * 新しい世代では何も変えない (世代付き ID をここに書かない)。
 */
export const CODEX_MODEL_SERIES = {
  astra: { rank: 5 },
  sol: { rank: 4 },
  terra: { rank: 3 },
  luna: { rank: 2 },
} as const satisfies Readonly<Record<string, { readonly rank: number }>>;

export type CodexModelSeries = keyof typeof CODEX_MODEL_SERIES;

export const CODEX_MODEL_SERIES_NAMES = Object.keys(
  CODEX_MODEL_SERIES,
) as readonly CodexModelSeries[];

export interface CodexModelId {
  readonly series: CodexModelSeries;
  /** 数字の組。`6.10` は `[6, 10]`。 */
  readonly version: readonly number[];
}

/** 一覧の 1 項目のうち、選択に使う部分。 */
export interface CodexModelListEntry {
  readonly id: string;
  readonly visibility?: string;
  readonly retirementAt?: string;
}

/** 継承キー (`toString` など) を系列として通さない。 */
export function isCodexModelSeries(value: string): value is CodexModelSeries {
  return Object.hasOwn(CODEX_MODEL_SERIES, value);
}

/** `gpt-<版>-<系列>` の完全一致だけを受ける。それ以外は undefined。 */
export function parseCodexModelId(id: string): CodexModelId | undefined {
  const match = /^gpt-(\d+(?:\.\d+)*)-([A-Za-z]+)$/.exec(id);
  if (!match) return undefined;
  const [, version, series] = match as unknown as [string, string, string];
  if (!isCodexModelSeries(series)) return undefined;
  return { series, version: version.split(".").map(Number) };
}

/** 系列名または世代付き ID から系列を得る。どちらでもなければ undefined。 */
export function codexModelSeriesOf(model: string): CodexModelSeries | undefined {
  return isCodexModelSeries(model) ? model : parseCodexModelId(model)?.series;
}

/** 数字の組として左から比べる。足りない桁は 0。負なら left が古い。 */
export function compareCodexModelVersion(
  left: readonly number[],
  right: readonly number[],
): number {
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** 同じ系列の世代付き ID のうち、版が最大のもの。別の系列や形の違う ID は無視する。 */
export function newestCodexModelId(
  ids: readonly string[],
  series: CodexModelSeries,
): string | undefined {
  let best: { id: string; version: readonly number[] } | undefined;
  for (const id of ids) {
    const parsed = parseCodexModelId(id);
    if (parsed?.series !== series) continue;
    if (!best || compareCodexModelVersion(parsed.version, best.version) > 0) {
      best = { id, version: parsed.version };
    }
  }
  return best?.id;
}

/** 提供終了日が過ぎているか。日付として読めない値は、提供中と示せないので過ぎた扱いにする。 */
export function isCodexModelRetired(retirementAt: string | null | undefined, now: Date): boolean {
  if (retirementAt === null || retirementAt === undefined) return false;
  const at = Date.parse(retirementAt);
  return Number.isNaN(at) || at <= now.getTime();
}

/** 表示中で提供終了していない項目のうち、系列内で版が最大の ID (L6 §4.3)。 */
export function selectLatestCodexModel(
  entries: readonly CodexModelListEntry[],
  series: CodexModelSeries,
  now: Date,
): string | undefined {
  const offered = entries.filter(
    (entry) => entry.visibility === "list" && !isCodexModelRetired(entry.retirementAt, now),
  );
  return newestCodexModelId(
    offered.map((entry) => entry.id),
    series,
  );
}
