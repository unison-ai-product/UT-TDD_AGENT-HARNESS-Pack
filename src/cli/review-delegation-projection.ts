import { resolveRepositoryRoot } from "../feedback/repository-root.ts";
import { projectReviewVerdict } from "../feedback/review-attestation.ts";
import {
  resolveReviewContextNamespaces,
  strictReviewerDenial,
} from "../feedback/review-context-namespace.ts";
import {
  cleanupReviewAttempt,
  isStrictReviewRequest,
  reviewIdentityDigest,
} from "../feedback/review-verdict-custody.ts";
import type { AdapterPlan } from "../runtime/adapter.ts";
import { isIndependentReviewer } from "../shared/review-family.ts";
import type { AdapterExecutionInput, AdapterExecutionResult } from "./delegation.ts";
import { adapterExecutionEnv } from "./delegation-support.ts";

type DelegatedReview = NonNullable<AdapterExecutionInput["review"]>;

/**
 * strict の review で、author と reviewer の private memory の保存先が共有か解決不能なら、
 * reviewer の子 process を起動しない (AC-063 c、L6 self-review-denial §4.3)。族の拒否が先なので、
 * 同 family の宛先はここでは扱わず projectReviewVerdict の `same_family_reviewer_denied` に任せる。
 */
export function namespaceRefusal(
  plan: AdapterPlan,
  input: AdapterExecutionInput,
): AdapterExecutionResult | undefined {
  const review = input.review;
  if (!review || !isStrictReviewRequest(review.request)) return undefined;
  if (!isIndependentReviewer(review.request, plan.provider)) return undefined;
  const namespaces = resolveReviewContextNamespaces({
    authorFamily: review.request.authorFamily,
    reviewerFamily: plan.provider,
    repoRoot: resolveRepositoryRoot(process.cwd()),
    authorEnv: process.env,
    reviewerEnv: adapterExecutionEnv(plan.provider, plan.env),
  });
  const reason = strictReviewerDenial(review.request, { provider: plan.provider, ...namespaces });
  if (!reason) return undefined;
  process.stderr.write(`${reason}\n`);
  input.runtime?.finish({ status: 1 });
  return { executed: false, exit_code: 1, signal: null, review: { ok: false, reason } };
}

/** 子 process の終了後に verdict を projection し、strict なら attempt の作業 file を片付ける。 */
export function projectDelegatedReview(input: {
  readonly plan: AdapterPlan;
  readonly review: DelegatedReview;
  readonly reviewRole: string;
  readonly repoRoot: string;
  readonly childEnv: NodeJS.ProcessEnv;
  readonly childStatus: number;
  readonly now: () => string;
}): ReturnType<typeof projectReviewVerdict> {
  const { plan, review, repoRoot } = input;
  try {
    const namespaces = resolveReviewContextNamespaces({
      authorFamily: review.request.authorFamily,
      reviewerFamily: plan.provider,
      repoRoot,
      authorEnv: process.env,
      reviewerEnv: input.childEnv,
    });
    const result = projectReviewVerdict({
      repoRoot,
      request: review.request,
      attestation: {
        provider: plan.provider,
        role: input.reviewRole,
        model: plan.model ?? "unknown",
        pr: review.request.pr,
        head: review.request.exactHead,
        reviewRevision: review.request.reviewRevision,
        startedAt: review.startedAt,
        completedAt: input.now(),
        exitCode: input.childStatus,
        attempt: review.attempt,
        invocationNonce: review.request.invocationNonce,
        ...namespaces,
      },
      verdictFile: review.verdictFile,
    });
    if (result.ok && isStrictReviewRequest(review.request)) {
      cleanupReviewAttempt({
        repoRoot,
        requestDigest: reviewIdentityDigest(review.request),
        attempt: review.attempt,
        verdictPath: review.verdictFile,
        receiptDigest: result.digest,
        exactHead: review.request.exactHead,
        now: input.now(),
      });
    }
    return result;
  } catch {
    return { ok: false, reason: "review_custody_cleanup_failed" };
  }
}
