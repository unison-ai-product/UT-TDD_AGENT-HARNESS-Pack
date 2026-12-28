import { modelTierKey } from "./canonical-model-id.ts";
import { isReviewFloorModel, MODEL_CAPABILITY_RANK, MODEL_IDS } from "./model-policy.ts";

type Family = "codex" | "claude";

/** 継承キー ("toString" / "__proto__") を rank として扱わない: own property かつ数値だけを通す。 */
function rankOf(model: string): number | undefined {
  const id = modelTierKey(model);
  if (!Object.hasOwn(MODEL_CAPABILITY_RANK, id)) return undefined;
  const rank = MODEL_CAPABILITY_RANK[id];
  return typeof rank === "number" ? rank : undefined;
}

/** reviewer の tier が author 以上か (AC-063 e)。rank 表に無い model は通さない。 */
export function reviewerTierAtLeastAuthor(authorModel: string, reviewerModel: string): boolean {
  const author = rankOf(authorModel);
  const reviewer = rankOf(reviewerModel);
  if (author === undefined || reviewer === undefined) return false;
  return reviewer >= author;
}

/**
 * author の model に対する reviewer の model を選ぶ (#2480)。reviewer の family の model のうち、
 * 判断ゲートの下限 (`isReviewFloorModel`) を満たし、rank が author 以上で最小のものを返す。
 * Sol 著なら Fable、luna 著なら opus、Claude 著なら Sol。該当が無ければ undefined。
 * 利用上限などで止まっても別の model へ降格しない (呼び出し側が失敗をそのまま返す)。
 */
export function selectReviewerModel(authorFamily: Family, authorModel: string): string | undefined {
  const author = rankOf(authorModel);
  if (author === undefined) return undefined;
  const reviewerFamily: Family = authorFamily === "codex" ? "claude" : "codex";
  const ids: readonly string[] = [...new Set(Object.values(MODEL_IDS[reviewerFamily]))];
  const candidates = ids
    .filter((model) => isReviewFloorModel(reviewerFamily, model))
    .map((model) => ({ model, rank: rankOf(model) ?? -1 }))
    .filter((c) => c.rank >= author)
    .sort((x, y) => x.rank - y.rank);
  return candidates[0]?.model;
}

/** 複数の model が書いた PR の author model: 最上位の rank の model。未知を含めば undefined。 */
export function highestRankModel(models: readonly string[]): string | undefined {
  let best: { model: string; rank: number } | undefined;
  for (const model of models) {
    const rank = rankOf(model);
    if (rank === undefined) return undefined;
    if (!best || rank > best.rank) best = { model, rank };
  }
  return best?.model;
}
