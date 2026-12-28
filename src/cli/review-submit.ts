import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Command } from "commander";
import { resolveRepositoryRoot } from "../feedback/repository-root.ts";
import { homeOf } from "../feedback/review-context-namespace.ts";
import {
  prepareReviewSubmission,
  type ReviewRequestCandidate,
  type ReviewSubmission,
  SUBMITTED_REVIEW_ROLE,
  submitReviewVerdict,
} from "../feedback/review-submit.ts";
import { reviewOutputContract } from "../feedback/review-verdict-contract.ts";
import { reviewIdentityDigest } from "../feedback/review-verdict-custody.ts";
import { extractPolicyJudgement } from "../github/policy-guard-review.ts";
import { resolveReviewerSession } from "../runtime/reviewer-session.ts";
import { authorFamiliesOf } from "../shared/review-family.ts";
import type { LiveReviewCommandDeps } from "./review-live.ts";
import {
  createGhReviewPolicyPorts,
  finalizeReviewPolicy,
  type ReviewPolicyContext,
  reviewPolicyForCli,
} from "./review-policy.ts";

// `ut-tdd review submit`: 開いている GUI セッションが、自分の審査の判定を 1 回で custody へ入れる (#907)。
// Issue #907

interface SubmitOptions {
  readonly pr: string;
  readonly head: string;
  readonly verdictFile?: string;
  readonly request?: string;
  readonly json?: boolean;
}

type SubmitDeps = Pick<
  LiveReviewCommandDeps,
  "repoRoot" | "validateReviewSubject" | "publishReceipt"
>;

export function reviewSubmitCommand(pr: number, head: string, requestId?: string): string {
  const command = `ut-tdd review submit --pr ${pr} --head ${head}`;
  return requestId ? `${command} --request ${requestId}` : command;
}

/** 候補を選ぶための行。後に出た依頼の PASS は、同じ memory の前の依頼を置き換える。 */
function candidateLines(candidates: readonly ReviewRequestCandidate[]): string[] {
  return candidates.map(
    ({ digest, request }) =>
      `  --request ${digest}  author=${authorFamiliesOf(request).join(",")} author_model=${request.authorModel ?? "-"} memory=${request.memoryId} requested_at=${request.requestedAt}`,
  );
}

/** 受け取った依頼の出力契約と、提出に使う command。何も書かない。 */
function submissionGuide(
  submission: ReviewSubmission,
  policy: ReviewPolicyContext | undefined,
): string {
  const { request, reviewer } = submission;
  const digest = reviewIdentityDigest(request);
  const draft = join(tmpdir(), `ut-tdd-review-${digest.slice(0, 16)}.txt`);
  return [
    `review request: pr=${request.pr} head=${request.exactHead} memory=${request.memoryId}`,
    `reviewer: ${reviewer.provider} ${reviewer.model} (session ${reviewer.sessionId})`,
    ...(policy ? [policy.section] : []),
    reviewOutputContract(draft, undefined, SUBMITTED_REVIEW_ROLE),
    // 再送が別の未終端の依頼へ届かないように、選んだ依頼を固定する。
    `next: ${reviewSubmitCommand(request.pr, request.exactHead, digest)} --verdict-file "${draft}"`,
  ].join("\n\n");
}

function submit(input: {
  readonly deps: SubmitDeps;
  readonly repoRoot: string;
  readonly submission: ReviewSubmission;
  readonly policy: ReviewPolicyContext | undefined;
  readonly verdictText: string;
}) {
  const { policy, verdictText } = input;
  if (policy) {
    const judgement = extractPolicyJudgement(verdictText, policy.config, policy.policyIds);
    if (!judgement.ok) throw new Error(judgement.reasons[0] ?? "policy_judgement_absent");
  }
  const result = submitReviewVerdict({
    submission: input.submission,
    verdictText,
    now: () => new Date().toISOString(),
  });
  if (!result.ok) throw new Error(result.reason);
  const final =
    policy &&
    finalizeReviewPolicy({
      context: policy,
      verdictFile: result.verdictFile,
      ports: createGhReviewPolicyPorts(),
    });
  try {
    input.deps.publishReceipt(input.repoRoot, result);
  } catch {
    // receipt は確定済み。写しの失敗で判定を取り消さない。
    process.stderr.write("review submit: warning derived_verdict_publish_failed\n");
  }
  return { result, policyPosted: final?.posted !== false };
}

/** 判定を記録し、終了コードを返す。harness-policy の status を投稿できなければ合流できないので 1。 */
function runSubmit(opts: SubmitOptions, json: boolean, deps: SubmitDeps): 0 | 1 {
  const repoRoot = resolveRepositoryRoot(deps.repoRoot());
  const pr = Number(opts.pr);
  const head = opts.head.toLowerCase();
  const requestId = opts.request?.toLowerCase();
  if (requestId !== undefined && !/^[0-9a-f]{8,64}$/.test(requestId))
    throw new Error("review_request_id_invalid");
  const prepared = prepareReviewSubmission({
    repoRoot,
    pr,
    head,
    requestId,
    env: process.env,
    validateSubject: () => deps.validateReviewSubject(repoRoot, pr, head),
    resolveReviewer: () =>
      resolveReviewerSession({ env: process.env, homeDir: homeOf(process.env) }),
  });
  if (!prepared.ok)
    throw new Error([prepared.reason, ...candidateLines(prepared.candidates ?? [])].join("\n"));
  const { submission } = prepared;
  const policy = reviewPolicyForCli(submission.root, submission.request, SUBMITTED_REVIEW_ROLE);
  if (opts.verdictFile === undefined) {
    process.stdout.write(`${submissionGuide(submission, policy)}\n`);
    return 0;
  }
  const verdictText = readFileSync(opts.verdictFile, "utf8");
  const { result, policyPosted } = submit({ deps, repoRoot, submission, policy, verdictText });
  const { receipt } = result;
  process.stdout.write(
    json
      ? `${JSON.stringify(result, null, 2)}\n`
      : `review submit: recorded ${receipt.verdict} pr=${receipt.pr} head=${receipt.head} reviewer=${receipt.reviewerFamily} receipt=${result.digest}\n`,
  );
  return policyPosted ? 0 : 1;
}

export function registerReviewSubmit(review: Command, deps: SubmitDeps): void {
  review
    .command("submit")
    .description(
      "record the verdict of the current Claude, Codex, or Antigravity session for a review request",
    )
    .requiredOption("--pr <number>", "pull request number")
    .requiredOption("--head <sha>", "exact reviewed HEAD")
    .option("--verdict-file <path>", "verdict text; omit it to print the output contract")
    .option("--request <digest>", "choose one request when several are open for the same head")
    .option("--json", "JSON output")
    .action((opts: SubmitOptions, command: Command) => {
      try {
        const json = Boolean(command.optsWithGlobals<{ json?: boolean }>().json);
        process.exitCode = runSubmit(opts, json, deps);
      } catch (error) {
        process.stderr.write(
          `review submit: ${error instanceof Error ? error.message : String(error)}\n`,
        );
        process.exitCode = 1;
      }
    });
}
