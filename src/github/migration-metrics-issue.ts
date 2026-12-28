import type { IssueRef, MetricsSnapshot, PrSnapshot } from "./migration-metrics-types.ts";

const BODY_REF = /\b(?:closes|closed|fixes|fixed|resolves|resolved|refs)\s+#(\d+)/i;

/** PR 本文の `Closes|Fixes|Resolves|Refs #N` の最初の 1 件。無ければ null。 */
export function firstBodyIssueRef(body: string): number | null {
  const m = BODY_REF.exec(body);
  return m?.[1] ? Number(m[1]) : null;
}

/**
 * Issue の紐付け (L6 §2.3)。closingIssuesReferences を優先し、複数なら createdAt が最も早い
 * (同時刻は番号の小さい方)。空のときだけ本文の最初の 1 件。自 PR と PR 番号は対象外。
 */
export function resolveIssue(pr: PrSnapshot, snapshot: MetricsSnapshot): IssueRef | null {
  const prNumbers = new Set(snapshot.prs.map((p) => p.number));
  const isPr = (ref: IssueRef): boolean => ref.isPullRequest === true || prNumbers.has(ref.number);
  const candidates = pr.closingIssues
    .filter((ref) => ref.number !== pr.number && !isPr(ref))
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.number - b.number);
  if (candidates[0]) return candidates[0];
  const n = firstBodyIssueRef(pr.body);
  if (n === null || n === pr.number) return null;
  const ref = snapshot.issueIndex[String(n)];
  return ref && !isPr(ref) ? ref : null;
}
