/**
 * 進捗語 (progress statement) の判定 (UTV4-AC-028 (b), issue #2475)。
 *
 * 進捗・状況報告は GitHub の Issue / PR コメントに書く。memory には次回以降も効く教訓・参照だけを残す。
 * 判定は行頭固定の機械規則に限る (語の出現だけでは見ない。引用された教訓を止めないため)。
 * 既存 entry へは遡及しない。secret / raw log の判定は本モジュールの責務ではない。
 */
import type { MemoryKind } from "./index.ts";

/** 進捗語の判定を免除できる書き手。閉じた列挙で、CLI からは指定できない。 */
export const MEMORY_WRITERS = ["review-receipt"] as const;
export type MemoryWriter = (typeof MEMORY_WRITERS)[number];

export type ProgressStatementRule =
  | "state-phrase"
  | "state-label"
  | "wip-marker"
  | "ref-status-head"
  | "round-verdict-head"
  | "date-status-head";

export interface ProgressStatementInput {
  title: string;
  body: string;
}

/** line は title を 0、body の各行を 1 始まりとする。 */
export interface ProgressStatementMatch {
  rule: ProgressStatementRule;
  line: number;
}

/** 進捗語の判定を掛ける kind。project は対象外 (設計書 §5.1)。 */
const PROGRESS_GOVERNED_KINDS: ReadonlySet<MemoryKind> = new Set<MemoryKind>([
  "feedback",
  "user",
  "reference",
]);

export function isProgressGovernedKind(kind: MemoryKind): boolean {
  return PROGRESS_GOVERNED_KINDS.has(kind);
}

const REF = String.raw`(?:(?:PR|Issue)\s*#?\s*\d+|#\d+)`;
const REF_LIST = String.raw`(?:\s*(?:\band\b|と|、|,)\s*(?:(?:PR|Issue)\s*)?#?\d+)*`;
const STATE_WORD = "(?:merged|MERGED|merge 済み|マージ済み|push 済み|closed|CLOSED)(?![A-Za-z])";

const RULES: ReadonlyArray<readonly [ProgressStatementRule, RegExp]> = [
  ["state-phrase", /完了しました|着手します|着手しました|(?:対応|作業|実装|調査|修正)中です/],
  ["state-label", /^(?:status|状態|進捗)[:：]/i],
  ["wip-marker", /^(?:\[WIP\]|WIP[:：])/],
  [
    "ref-status-head",
    new RegExp(String.raw`^${REF}${REF_LIST}\s*[はが]?\s*[:：]?\s*${STATE_WORD}`),
  ],
  ["round-verdict-head", /^r\d+\s+(?:PASS|FLAG|FAIL)/],
  ["date-status-head", /^\d{4}-\d{2}-\d{2}(?:\s+\d{2}:\d{2})?\s*(?:時点|現在)/],
];

/** 前処理 (設計書 §2.1): 行頭の引用・箇条書きの記号を外し、行頭と行末の `**` を外して trim する。 */
function preprocess(line: string): string {
  return line
    .trim()
    .replace(/^(?:(?:>|[-*]|\d+\.)(?:\s+|$))+/, "")
    .replace(/^\*\*/, "")
    .replace(/\*\*$/, "")
    .trim();
}

/** title と body の各行を先頭から評価し、最初に当たった規則と行番号を返す (当たらなければ null)。 */
export function matchProgressStatement(
  input: ProgressStatementInput,
): ProgressStatementMatch | null {
  const lines = [input.title, ...input.body.split(/\r?\n/)];
  for (let index = 0; index < lines.length; index += 1) {
    const text = preprocess(lines[index] ?? "");
    for (const [rule, pattern] of RULES) {
      if (pattern.test(text)) return { rule, line: index };
    }
  }
  return null;
}
