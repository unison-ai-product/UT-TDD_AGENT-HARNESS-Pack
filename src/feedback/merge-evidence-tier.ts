/**
 * merge 結果 receipt の evidence tier (Issue #2473, AC-067 (b))。
 * 設計: dev/docs/design/harness/L6-function-design/merge-receipt-evidence-tier.md
 */

import { authorFamiliesOf, isReviewFamily } from "../shared/review-family.ts";

export type EvidenceTier = "cross_agent" | "intra_runtime_subagent";

export interface EvidenceTierEntry {
  authorFamily?: string;
  coAuthorFamilies?: readonly string[];
  reviewerFamily?: string;
}

/** 族は大文字小文字を区別しない。既知でなければ null (別の族へ寄せない)。 */
function normalizeFamily(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const lowered = value.toLowerCase();
  return isReviewFamily(lowered) ? lowered : null;
}

/**
 * author と reviewer の族から tier を導く。族が既知の値でなければ null (fail-closed)。
 * 著者のどの族とも違えば cross_agent、同族 (AI blind lane による代替) なら intra_runtime_subagent。
 * human は機械の証跡から導けないため返さない。
 */
export function deriveEvidenceTier(
  entry: EvidenceTierEntry | null | undefined,
): EvidenceTier | null {
  const authors = authorFamiliesOf(entry ?? {}).map(normalizeFamily);
  const reviewer = normalizeFamily(entry?.reviewerFamily);
  if (authors.includes(null) || reviewer === null) return null;
  return authors.includes(reviewer) ? "intra_runtime_subagent" : "cross_agent";
}

/**
 * tier と自己 admission の印の組み合わせを検査する。deny 理由、または通過なら null。
 * tier を導けなければ deny する。同族 (intra_runtime_subagent) の merge は印を boolean で残す。
 */
export function checkEvidenceMark(
  tier: EvidenceTier | null,
  mark: { selfAdmission: boolean | "unknown" },
): string | null {
  if (tier === null) return "evidence_tier_unresolved";
  if (tier === "intra_runtime_subagent" && typeof mark.selfAdmission !== "boolean") {
    return "self_admission_mark_missing";
  }
  return null;
}
