/**
 * markdown セル中の HTML comment / tag を、文字を 1 つずつ積む reducer で畳み込む (#2527)。
 * replace / 正規表現による markup 除去を使わない。comment / tag が閉じた時点で積んだ文字列から
 * その範囲を切り落とすので、除去結果が新しい comment / tag を作る入力 (`<!<!---->--x-->`) も
 * 同じ走査の中で畳まれる。戻り値は `<` `>` を含まない可視候補文字列。
 */
const COMMENT_OPEN = "<!--";
const COMMENT_CLOSE = "-->";

function isBrTagTail(out: string): number {
  const lt = out.lastIndexOf("<");
  if (lt < 0) return -1;
  const body = out.slice(lt + 1).toLowerCase();
  if (!body.startsWith("br")) return -1;
  const rest = body.slice(2);
  const trimmed = rest.endsWith("/") ? rest.slice(0, -1) : rest;
  for (const ch of trimmed) {
    if (ch.trim() !== "") return -1;
  }
  return lt;
}

/** `<` の直後から `>` 直前までが、引用符の閉じた tag 本体か。 */
function isTagBody(body: string): boolean {
  if (body.length === 0) return false;
  let i = 0;
  while (i < body.length) {
    const ch = body[i];
    if (ch === ">") return false;
    if (ch === '"' || ch === "'") {
      const close = body.indexOf(ch, i + 1);
      if (close < 0) return false;
      i = close + 1;
    } else {
      i += 1;
    }
  }
  return true;
}

function reduceOnGreaterThan(out: string, deferInComment: boolean): string {
  // 1. comment (閉じは開き + 4 以降に必要)。comment の中の `>` は何も閉じない。
  if (out.endsWith(COMMENT_CLOSE)) {
    const start = out.indexOf(COMMENT_OPEN);
    if (start >= 0 && start + COMMENT_OPEN.length <= out.length - COMMENT_CLOSE.length) {
      return out.slice(0, start);
    }
  }
  // 開いた comment がある間は tag 畳みを保留する。閉じ無しで終わった場合だけ 2 周目で畳む。
  if (deferInComment && out.includes(COMMENT_OPEN)) return out;
  // 2. `<br>` / `<br/>` は一般 tag より先に 1 つだけ畳む
  const br = isBrTagTail(out.slice(0, -1));
  if (br >= 0) return out.slice(0, br);
  // 3. 一般 tag: 最も左の `<` から、閉じた tag 本体になる位置を探す
  const inner = out.slice(0, -1);
  let lt = inner.indexOf("<");
  while (lt >= 0) {
    if (isTagBody(inner.slice(lt + 1))) return out.slice(0, lt);
    lt = inner.indexOf("<", lt + 1);
  }
  return out;
}

function reducePass(input: string, deferInComment: boolean): string {
  let out = "";
  for (const ch of input) {
    out += ch;
    if (ch === ">") out = reduceOnGreaterThan(out, deferInComment);
  }
  return out;
}

export function reduceMarkdownCellMarkup(input: string): string {
  let out = reducePass(input, true);
  // 閉じ無し comment (`<!-- a > b`) は従来どおり `<!-- a >` を一般 tag として畳む (可視文字を残す側)。
  if (out.includes(COMMENT_OPEN)) out = reducePass(out, false);
  let visible = "";
  for (const ch of out) {
    if (ch !== "<" && ch !== ">") visible += ch;
  }
  return visible;
}
