/**
 * UTV4-AC-022 (e): 受領の無い依頼 / 依頼に対応しない受領を doctor の warning として出す。
 * 検出の規則は `analyzeReviewDispatch` だけが持つ。ここは呼び出しの adapter (L6 review-dispatch-orphan-check.md)。
 */

import { readReviewInputs } from "./post-merge-backstop.ts";
import { analyzeReviewDispatch } from "./review-dispatch.ts";

const CHECK_ID = "review-dispatch-orphan";
const MAX_LISTED = 10;

function listed(lines: string[]): string[] {
  const head = lines.slice(0, MAX_LISTED);
  return lines.length > MAX_LISTED ? [...head, `ほか ${lines.length - MAX_LISTED} 件`] : head;
}

export function checkReviewDispatchOrphans(
  repoRoot: string,
  now: string = new Date().toISOString(),
): { ok: true; messages: string[] } {
  let result: ReturnType<typeof analyzeReviewDispatch>;
  try {
    // JSON として正しくても形が違う入力 (null など) は判定中に投げるので、読み込みと判定を同じ try に置く。
    result = analyzeReviewDispatch({ ...readReviewInputs(repoRoot), prs: [], now });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { ok: true, messages: [`${CHECK_ID} — warn: 入力を読めない (${reason})`] };
  }
  const unanswered = result.entries
    .filter((entry) => entry.state === "requested")
    .map(
      (entry) =>
        `受領の無い依頼: PR #${entry.pr} ${entry.memoryId}@${entry.reviewRevision}#${entry.exactHead}`,
    );
  const orphans = result.diagnostics
    .filter((diagnostic) => diagnostic.startsWith("orphan_receipt:"))
    .map((diagnostic) => `依頼に対応しない受領: ${diagnostic}`);
  if (unanswered.length === 0 && orphans.length === 0) {
    return { ok: true, messages: [`${CHECK_ID} — OK`] };
  }
  return {
    ok: true,
    messages: [
      `${CHECK_ID} — warn: 受領の無い依頼 ${unanswered.length} 件、依頼に対応しない受領 ${orphans.length} 件`,
      ...listed(unanswered).map((line) => `${CHECK_ID} — ${line}`),
      ...listed(orphans).map((line) => `${CHECK_ID} — ${line}`),
    ],
  };
}
