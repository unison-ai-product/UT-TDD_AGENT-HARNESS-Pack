import type { ReviewChecklist } from "../gate/review-tier.ts";
import { loadReviewChecklistIfPresent } from "../gate/review-tier.ts";
import type { ExecutionMode } from "../runtime/detect.ts";

/**
 * `gate` command の mode 解決。`--mode` 宣言時だけ検出 mode を `detectedMode` として返す
 * (AC-034 (b): hybrid 検出下の single-runtime 宣言を evaluateGateReview が拒否するため)。
 */
export function resolveGateModes(
  declared: ExecutionMode | undefined,
  detect: () => ExecutionMode,
): { mode: ExecutionMode; detectedMode: ExecutionMode | undefined } {
  const detected = detect();
  return { mode: declared ?? detected, detectedMode: declared ? detected : undefined };
}

/** checklist の読み込み失敗は例外にせず violation message として返す。 */
export function loadGateChecklist(path: string | undefined): {
  checklist: ReviewChecklist | null;
  checklistMessages: string[];
} {
  try {
    return { checklist: loadReviewChecklistIfPresent(path), checklistMessages: [] };
  } catch (e) {
    return {
      checklist: null,
      checklistMessages: [`review checklist - violation: could not load checklist (${String(e)})`],
    };
  }
}
