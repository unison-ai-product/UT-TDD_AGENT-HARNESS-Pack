import { MODEL_IDS } from "./model-policy.ts";

type Family = "codex" | "claude";

/**
 * live review の author model (自己申告、#2480) の検査。reason は不在・family 不一致・未知の 3 種。
 * 継承キー ("toString" 等) は model ID の一覧に無いので未知として拒否される。
 */
export function authorModelDenial(authorFamily: Family, authorModel: unknown): string | undefined {
  if (typeof authorModel !== "string" || !authorModel.trim()) return "review_author_model_required";
  const idsOf = (family: Family): readonly string[] => Object.values(MODEL_IDS[family]);
  if (idsOf(authorFamily).includes(authorModel)) return undefined;
  const other: Family = authorFamily === "codex" ? "claude" : "codex";
  return idsOf(other).includes(authorModel)
    ? "review_author_model_family_mismatch"
    : "review_author_model_unknown";
}
