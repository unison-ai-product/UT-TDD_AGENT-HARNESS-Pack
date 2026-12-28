/**
 * `hold` ラベルによる `ut-tdd pr merge` の deny (#2477、UTV4-AC-049 (b) / AC-060 (b))。
 * 契約は dev/docs/design/harness/L6-function-design/label-control-hold-backflow.md §2。
 * 純粋関数だけを持つ。gh の取得は merge-hold-github.ts。
 */

export interface HoldIssueFact {
  number: number;
  state: "OPEN" | "CLOSED";
  labels: string[];
}

export interface HoldFacts {
  prLabels: string[];
  /** PR が Closes / Refs する Issue。読めた分だけ。 */
  issues: HoldIssueFact[];
  /** 取得に失敗した参照 Issue。非空なら deny。 */
  unreadable: number[];
  /** PR のラベルを読めたか。 */
  labelsReadable: boolean;
}

export interface HoldDecision {
  deny: boolean;
  reasons: string[];
}

const HOLD_LABEL = "hold";
const REF_PATTERN =
  /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|refs?)\s*:?\s+#(\d+)((?:\s*(?:,|\band\b|\/)\s*#\d+)*)/gi;

/** fenced code block・inline code・引用行を空白に置き換える。 */
function stripNonProse(body: string): string {
  return body
    .replace(/(```|~~~)[\s\S]*?(?:\1|$)/g, " ")
    .replace(/`[^`\n]*`/g, " ")
    .split(/\r?\n/)
    .filter((line) => !line.trimStart().startsWith(">"))
    .join("\n");
}

/** キーワード (Closes / Fixes / Resolves / Refs) の直後の `#N` を昇順・重複なしで返す。 */
export function extractIssueRefs(body: string): number[] {
  const found = new Set<number>();
  for (const match of stripNonProse(body).matchAll(REF_PATTERN)) {
    found.add(Number(match[1]));
    for (const extra of (match[2] ?? "").matchAll(/#(\d+)/g)) found.add(Number(extra[1]));
  }
  return [...found].sort((a, b) => a - b);
}

export function evaluateHold(facts: HoldFacts): HoldDecision {
  const reasons: string[] = [];
  for (const issue of [...facts.issues].sort((a, b) => a.number - b.number)) {
    if (issue.state === "OPEN" && issue.labels.includes(HOLD_LABEL)) {
      reasons.push(`hold_issue:#${issue.number}`);
    }
  }
  if (facts.prLabels.includes(HOLD_LABEL)) reasons.push("hold_pr_label");
  if (!facts.labelsReadable || facts.unreadable.length > 0) reasons.push("hold_labels_unreadable");
  return { deny: reasons.length > 0, reasons };
}

/** deny の reason を返す。通すなら null。ポートが無い (型を迂回した注入) ときも deny (fail-close)。 */
export function holdDenyReason(
  readHoldFacts: ((pr: number) => HoldFacts) | undefined,
  pr: number,
): string | null {
  if (readHoldFacts === undefined) return "hold_labels_unreadable";
  let facts: HoldFacts;
  try {
    facts = readHoldFacts(pr);
  } catch {
    return "hold_labels_unreadable";
  }
  const decision = evaluateHold(facts);
  return decision.deny ? decision.reasons.join(",") : null;
}
