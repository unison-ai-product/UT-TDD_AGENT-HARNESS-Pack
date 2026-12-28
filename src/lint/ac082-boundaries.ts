/**
 * 旧語の一致の境界と許容の範囲 (OVB r4、Issue #2419)。
 * 契約: dev/docs/design/harness/L6-function-design/old-vocabulary-boundary.md §2.3・§2.4
 */

const NAME_POSITION_LAYER = "L7";
const NAME_FOLLOWERS = /^[ \u3000]*(?:$|スプリント|sprint|工程|層|[)）」\]*|、,/→←+])/i;
const LEADING_MARKERS = /^(?:[|#\-*>\s]|\d+\.)*$/;

/** L7 の組の語は、層の名前の位置にあるときだけ当てる (§2.3)。ほかの層には制限が無い。 */
export function isLayerNamePosition(
  layer: string,
  unit: string,
  term: { start: number; end: number; form: "after-token" | "before-token" },
): boolean {
  if (layer !== NAME_POSITION_LAYER) return true;
  return term.form === "after-token"
    ? NAME_FOLLOWERS.test(unit.slice(term.end))
    : LEADING_MARKERS.test(unit.slice(0, term.start));
}

const NOT_PATH = "\\s`|()\\[\\]\"',、。";
// 層の token にも語にも区切りにもならない文字。長さを変えないので列がずれない。
const MASK = "\uFFFF";

/**
 * 経過措置の行の path の文字列を照合から外す (§2.3)。dir の行 (`/` で終わる) は続く path の
 * 文字まで、file の行はその path だけを外す。`dev/docs/…` のように別の path の途中に現れる
 * 同じ文字列は、行の path ではないので外さない。
 */
export function maskTransitionalPaths(
  unit: string,
  rowPaths: readonly string[],
): { text: string; masked: string[] } {
  const masked: string[] = [];
  if (!rowPaths.length) return { text: unit, masked };
  const rows = rowPaths.map((path) => {
    const literal = path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return path.endsWith("/") ? `${literal}[^${NOT_PATH}]*` : `${literal}(?![^${NOT_PATH}])`;
  });
  const pattern = new RegExp(`(?<![^${NOT_PATH}])(?:${rows.join("|")})`, "g");
  const text = unit.replace(pattern, (path) => {
    masked.push(path);
    return MASK.repeat(path.length);
  });
  return { text, masked };
}

const RECORD_DIRS = ["docs/handover/", "docs/migration/", "docs/research/"].flatMap((dir) => [
  dir,
  `dev/${dir}`,
]);
const RECORD_FILES = new Set([
  "docs/improvement-backlog.md",
  "dev/docs/improvement-backlog.md",
  "dev/docs/governance/candidates/v4-decision-ledger.json",
]);

/** 過去の時点の記録の場所 (§2.4)。`.ut-tdd/` の audit と evidence は呼び出し側が別に数える。 */
export function isPastRecordPath(path: string): boolean {
  return RECORD_FILES.has(path) || RECORD_DIRS.some((dir) => path.startsWith(dir));
}

/** 行の中の半開区間 (0 始まり)。 */
export interface TextRange {
  start: number;
  end: number;
}

const trimmedRange = (text: string, offset: number): TextRange => {
  const start = offset + text.length - text.trimStart().length;
  return { start, end: start + text.trim().length };
};

/** `ZIP-DOC-<数字>` の直後の半角空白 1 つの後から、次の空白までの 1 語。 */
function wordsAfterZipDoc(text: string, offset: number): TextRange[] {
  return [...text.matchAll(/(?<![A-Za-z0-9_-])(ZIP-DOC-\d+ )(\S+)/g)].map((match) => {
    const start = offset + match.index + match[1].length;
    return { start, end: start + match[2].length };
  });
}

/** 外部の移植元の文書名が入る範囲 (§2.4 の 3)。行の全体は許容にしない。 */
export function sourceNameRanges(
  line: string,
  cells: readonly { text: string; offset: number }[] | undefined,
): TextRange[] {
  if (cells) {
    return cells.flatMap(({ text, offset }, index) => {
      if (!/^ZIP-DOC-\d+$/.test(text.trim())) return wordsAfterZipDoc(text, offset);
      const next = cells[index + 1];
      return next ? [trimmedRange(next.text, next.offset)] : [];
    });
  }
  const entry = /(?<![A-Za-z0-9_-])zip_entry:\s*/.exec(line);
  if (!entry) return wordsAfterZipDoc(line, 0);
  const start = entry.index + entry[0].length;
  const quote = line[start];
  if (quote === '"' || quote === "'") {
    const end = line.indexOf(quote, start + 1);
    return end < 0 ? [] : [{ start: start + 1, end }];
  }
  return [{ start, end: start + (/^\S*/.exec(line.slice(start))?.[0].length ?? 0) }];
}

/** 導入先へ届く名前を機械が読む列 (§2.4 の 5)。値は v3.1 の番号のままで、引用を書けない。 */
const CONSUMER_PATH_FILE = "dev/docs/governance/vmodel-document-catalog.md";
const CONSUMER_PATH_COLUMN = "authoring_source_path";
const CONSUMER_PATH_VALUE = /^`docs\/test-design\/harness\/L\d+-[a-z0-9-]+\.md`$/;

/** 導入先へ届く名前の path 1 つだけを値に持つセルか。file・列・値の形がそろうときだけ真。 */
export function isConsumerPathCell(
  { path, lines }: { path: string; lines: readonly string[] },
  { line, cell }: { line: number; cell: number },
): boolean {
  if (path !== CONSUMER_PATH_FILE) return false;
  const cellAt = (row: string) => row.split("|")[cell + 1]?.trim() ?? "";
  if (!lines[line].startsWith("|") || !CONSUMER_PATH_VALUE.test(cellAt(lines[line]))) return false;
  const columns = (row: string) => row.trim().replace(/\|$/, "").split("|").length;
  let header = line;
  while (header > 0 && lines[header - 1].startsWith("|")) header--;
  return (
    line > header + 1 &&
    /^\|(?:\s*:?-{3,}:?\s*\|)+\s*$/.test(lines[header + 1]) &&
    columns(lines[header + 1]) === columns(lines[header]) &&
    cellAt(lines[header]).replaceAll("`", "") === CONSUMER_PATH_COLUMN
  );
}

const HEADER_NOTE = "層名と層番号は v3.1 のもの";

/**
 * file の冒頭 (最初の `## ` 見出しの行より前) に注記があるか (§2.4 の 2)。
 * `## ` が無い file は冒頭の範囲が決まらないので、注記が無いものとして扱う。
 */
export function hasHeaderNote(text: string): boolean {
  const heading = /^## /m.exec(text);
  return heading !== null && text.slice(0, heading.index).includes(HEADER_NOTE);
}
