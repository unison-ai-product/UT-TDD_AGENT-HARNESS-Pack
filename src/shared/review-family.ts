/**
 * review の family (実際に動いた model の提供元) と、著者と審査者の分離の規則 (Issue #2274)。
 * Issue #2274
 *
 * 依存を持たない純粋な module。family の列挙と「著者と違う family」の判定はここだけに置く。
 * family は起動した runtime の名前ではない。Antigravity の中で動いた Claude の family は claude である。
 */
export const REVIEW_FAMILIES = ["codex", "claude", "gemini"] as const;
export type ReviewFamily = (typeof REVIEW_FAMILIES)[number];

export function isReviewFamily(value: unknown): value is ReviewFamily {
  return (REVIEW_FAMILIES as readonly unknown[]).includes(value);
}

export interface ReviewAuthorship {
  readonly authorFamily: ReviewFamily;
  /** 主の著者のほかに成果物を書いた family。無ければ欄ごと省く。順は `REVIEW_FAMILIES` に固定する。 */
  readonly coAuthorFamilies?: readonly ReviewFamily[];
}

/** 型の決まらない記録 (JSON) からも呼べる形。 */
type AuthorshipLike = { readonly authorFamily?: unknown; readonly coAuthorFamilies?: unknown };

export function authorFamiliesOf(value: AuthorshipLike): readonly unknown[] {
  return [
    value.authorFamily,
    ...(Array.isArray(value.coAuthorFamilies) ? value.coAuthorFamilies : []),
  ];
}

/** 著者の欄だけを写す。共著が無ければ欄ごと省く。 */
export function pickReviewAuthorship(value: ReviewAuthorship): ReviewAuthorship {
  const { authorFamily, coAuthorFamilies } = value;
  return coAuthorFamilies ? { authorFamily, coAuthorFamilies } : { authorFamily };
}

/** 主の著者と共著の family がどちらも同じか。片方だけに共著があれば違う。 */
export function sameReviewAuthorship(left: AuthorshipLike, right: AuthorshipLike): boolean {
  return JSON.stringify(authorFamiliesOf(left)) === JSON.stringify(authorFamiliesOf(right));
}

/** 主の著者が既知で、共著の欄が無いか正規形 (空でない・重複なし・主を含まない・順が固定)。 */
export function isReviewAuthorship(value: AuthorshipLike): boolean {
  if (!isReviewFamily(value.authorFamily)) return false;
  const co = value.coAuthorFamilies;
  if (co === undefined) return true;
  if (!Array.isArray(co) || co.length === 0) return false;
  const canonical = REVIEW_FAMILIES.filter(
    (family) => family !== value.authorFamily && co.includes(family),
  );
  return canonical.length === co.length && canonical.every((family, index) => family === co[index]);
}

/** `codex` か `claude,codex` (先頭が主の著者)。未知・重複・空の要素があれば null (推測しない)。 */
export function parseReviewAuthorship(text: string): ReviewAuthorship | null {
  const families = text.split(",");
  if (!families.every(isReviewFamily) || new Set(families).size !== families.length) return null;
  const [authorFamily, ...rest] = families as [ReviewFamily, ...ReviewFamily[]];
  return rest.length === 0
    ? { authorFamily }
    : { authorFamily, coAuthorFamilies: REVIEW_FAMILIES.filter((f) => rest.includes(f)) };
}

/**
 * request の `authorFamily` を解決する。
 *
 * **provider (レビュアー族) を引数に取らないことが本質である。** 「著者族 = レビュアー族の反対」
 * と導出すると、D1 の同族レビュー検出
 * (`receipt.reviewerFamily === request.authorFamily`、`review-dispatch.ts`) が**恒偽**になり、
 * 「Claude が書いた成果物を Claude がレビューした」場合でも機構が発火しない。
 * 強制しているように見えて実際には検出不能という fail-open になる。
 *
 * よって著者族は provider から**独立した事実**、すなわち委譲を実行している runtime から取る。
 * 判別できない場合は `null` を返し、呼び出し側で fail-close させる (推測しない)。
 */
export function resolveReviewAuthorship(input: {
  explicit?: string;
  currentRuntime: "codex" | "claude" | null;
}): ReviewAuthorship | null {
  if (input.explicit !== undefined) return parseReviewAuthorship(input.explicit);
  return input.currentRuntime && { authorFamily: input.currentRuntime };
}

/** 審査者は、成果物を書いたどの family とも違う。著者か審査者が未知なら独立とみなさない。 */
export function isIndependentReviewer(author: AuthorshipLike, reviewer: unknown): boolean {
  return (
    isReviewAuthorship(author) &&
    isReviewFamily(reviewer) &&
    !authorFamiliesOf(author).includes(reviewer)
  );
}

/** 依頼を先に渡す順。先頭は 2 family のときの割り当てと同じで、後ろは止まったときの代わり。 */
const REVIEWER_PREFERENCE: Readonly<Record<ReviewFamily, readonly ReviewFamily[]>> = {
  codex: ["claude", "gemini"],
  claude: ["codex", "gemini"],
  gemini: ["claude", "codex"],
};

export function reviewerCandidates(author: AuthorshipLike): readonly ReviewFamily[] {
  if (!isReviewFamily(author.authorFamily)) return [];
  return REVIEWER_PREFERENCE[author.authorFamily].filter((family) =>
    isIndependentReviewer(author, family),
  );
}

/** その family の審査を担う常駐 lane の名前。 */
export function reviewLaneName(family: ReviewFamily): "claude" | "codex" | "antigravity" {
  return family === "gemini" ? "antigravity" : family;
}
