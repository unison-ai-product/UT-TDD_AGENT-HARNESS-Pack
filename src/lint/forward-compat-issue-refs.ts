/**
 * AC-111 (c): `#N` だけの Issue 参照を拒否する lint (純関数)。
 * 契約は dev/docs/design/harness/L6-function-design/forward-compat-reservation.md §6。
 * file・process・時刻に触れず、入力を書き換えず、例外を投げない。
 */
export type IssueRefRule =
  | "issue-ref-bare"
  | "issue-ref-baseline-stale"
  | "issue-ref-baseline-grew";

export interface IssueRefFinding {
  rule: IssueRefRule;
  subject: string;
  line: number;
}

export interface IssueRefDoc {
  path: string;
  text: string;
}

export interface IssueRefConfig {
  /** `#N` だけの形を猶予する既存文書の path (縮小のみ)。 */
  grandfathered: readonly string[];
  /** 比較元の猶予一覧。null は導入 PR (増加の検査をしない)。 */
  previousGrandfathered: readonly string[] | null;
}

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
// 複数 backtick の inline code (同じ長さの backtick 列で閉じる)。
const INLINE_CODE = /(`+)(?!`)[^\n]*?[^`\n]\1(?!`)|(`+)(?!`)\2(?!`)/g;
const URL = /https?:\/\/\S+/g;
const ISSUE_REF = /#(\d+)(?![0-9A-Za-z_])/g;
const QUALIFIER = /[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
// link 先 `](...#N`: `](` の後に空白と `)` を挟まず `#` に届く。普通の括弧 `(#N)` は含まない。
const LINK_TARGET = /\]\([^)\s]*$/;
// 数字だけの 6 桁・8 桁は、色値の直前の文脈がある場合だけ色コードとして扱う。
const DIGIT_COLOR = /^(?:\d{6}|\d{8})$/;
// CSS の色値は直後だけ、border shorthand は幅と線種だけ、既存の明示ラベルも除外する。
const COLOR_VALUE_CONTEXT = /(?:\b(?:[a-z-]*color|background|fill)\s*:\s*|\bbg\s+|色コード\s+)$/i;
const BORDER_COLOR_CONTEXT =
  /\bborder\s*:\s*(?:(?:\d+(?:\.\d+)?px\s+)?(?:none|hidden|dotted|dashed|solid|double|groove|ridge|inset|outset)\s+|(?:none|hidden|dotted|dashed|solid|double|groove|ridge|inset|outset)\s+\d+(?:\.\d+)?px\s+)$/i;

const blank = (s: string): string => s.replace(/[^\n]/g, " ");

/** 開いている fence。閉じるのは同じ文字で、開きと同じか長い列だけの行 (CommonMark)。 */
function closesFence(line: string, open: { char: string; length: number }): boolean {
  const m = /^ {0,3}(`+|~+)\s*$/.exec(line);
  return m !== null && m[1][0] === open.char && m[1].length >= open.length;
}

/** 数えない場所 (fenced code、inline code、URL) を同じ長さの空白に置き換える。行番号と列は保つ。 */
function maskLines(text: string): string[] {
  let open: { char: string; length: number } | null = null;
  return text.split(/\r?\n/).map((line) => {
    if (open !== null) {
      if (closesFence(line, open)) open = null;
      return blank(line);
    }
    const fence = FENCE_OPEN.exec(line);
    if (fence !== null && !(fence[1][0] === "`" && line.slice(fence[0].length).includes("`"))) {
      open = { char: fence[1][0], length: fence[1].length };
      return blank(line);
    }
    return line.replace(INLINE_CODE, blank).replace(URL, blank);
  });
}

function bareRefsIn(doc: IssueRefDoc): IssueRefFinding[] {
  const findings: IssueRefFinding[] = [];
  maskLines(doc.text).forEach((line, index) => {
    for (const match of line.matchAll(ISSUE_REF)) {
      const at = match.index ?? 0;
      const before = line.slice(0, at);
      if (LINK_TARGET.test(before)) continue; // link 先の anchor: [x](#section)
      if (
        DIGIT_COLOR.test(match[1]) &&
        (COLOR_VALUE_CONTEXT.test(before) || BORDER_COLOR_CONTEXT.test(before))
      )
        continue;
      if (QUALIFIER.test(before)) continue; // owner/repo#N は正
      findings.push({ rule: "issue-ref-bare", subject: doc.path, line: index + 1 });
    }
  });
  return findings;
}

const byCodePoint = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export function checkIssueRefs(input: {
  docs: readonly IssueRefDoc[];
  config: IssueRefConfig;
}): IssueRefFinding[] {
  const { docs, config } = input;
  const grandfathered = new Set(config.grandfathered);
  const findings: IssueRefFinding[] = [];

  for (const doc of docs) {
    const bare = bareRefsIn(doc);
    if (!grandfathered.has(doc.path)) {
      findings.push(...bare);
    } else if (bare.length === 0) {
      findings.push({ rule: "issue-ref-baseline-stale", subject: doc.path, line: 0 });
    }
  }

  if (config.previousGrandfathered !== null) {
    const previous = new Set(config.previousGrandfathered);
    for (const path of config.grandfathered) {
      if (!previous.has(path)) {
        findings.push({ rule: "issue-ref-baseline-grew", subject: path, line: 0 });
      }
    }
  }

  return findings.sort(
    (a, b) => byCodePoint(a.subject, b.subject) || a.line - b.line || byCodePoint(a.rule, b.rule),
  );
}
