import type { HoldFacts } from "../../src/feedback/merge-hold.ts";
import type { MergeGateFacts } from "../../src/feedback/review-merge-gate.ts";

/** hold ラベルが一切無い事実 (#2477)。pr merge の fake ports が必須の readHoldFacts に使う。 */
export const noHoldFacts = (): HoldFacts => ({
  prLabels: [],
  issues: [],
  unreadable: [],
  labelsReadable: true,
});

/** open で checks green の PR の観測。 */
export function openPrFacts(pr: number, head: string): MergeGateFacts {
  return { pr, headSha: head, evaluatedHeadSha: head, state: "OPEN", checksGreen: true };
}
