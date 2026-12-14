import { authorModelDenial } from "../team/author-model.ts";
import { isReviewFloorModel } from "../team/model-policy.ts";
import { reviewerTierAtLeastAuthor } from "../team/reviewer-tier.ts";

// 入口の検査 (族分離・model の下限・author 以上の tier) の共有述語 (#1600, #2480)。request を書く前の
// 受理検査と beginReviewAttempt が同じ判定を使い、判定を分岐させない。
// `authorModel` は任意で、指定がある呼び出しだけ tier の比較を行う (無ければ従来の挙動)。
export function reviewerAdmissionDenial(input: {
  authorFamily: "codex" | "claude";
  provider: "codex" | "claude";
  model: string;
  authorModel?: string;
}): string | undefined {
  const expectedProvider = input.authorFamily === "codex" ? "claude" : "codex";
  if (input.provider !== expectedProvider) return "same_family_reviewer_denied";
  if (typeof input.model !== "string" || !input.model.trim()) return "invalid_attempt_outcome";
  if (!isReviewFloorModel(input.provider, input.model)) return "reviewer_model_below_floor";
  if (input.authorModel === undefined) return undefined;
  const modelDenial = authorModelDenial(input.authorFamily, input.authorModel);
  if (modelDenial) return modelDenial;
  if (!reviewerTierAtLeastAuthor(input.authorModel, input.model))
    return "reviewer_tier_below_author";
  return undefined;
}
