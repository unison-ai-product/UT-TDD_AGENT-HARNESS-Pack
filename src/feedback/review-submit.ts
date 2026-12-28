import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ReviewerSessionResult } from "../runtime/reviewer-session.ts";
import { isIndependentReviewer } from "../shared/review-family.ts";
import { reviewerAdmissionDenial } from "./review-admission-check.ts";
import {
  isValidReviewRequest,
  projectReviewVerdict,
  type ReviewAttestationRequest,
  type ReviewVerdictProjectionResult,
} from "./review-attestation.ts";
import {
  resolveReviewContextNamespaces,
  strictReviewerDenial,
} from "./review-context-namespace.ts";
import { reviewInputRoots } from "./review-input-roots.ts";
import { extractRoleVerdict } from "./review-verdict-contract.ts";
import {
  beginReviewAttempt,
  hasTerminalReviewReceipt,
  isStrictReviewRequest,
  REVIEW_VERDICT_SCHEMA_VERSION,
  reviewIdentityDigest,
} from "./review-verdict-custody.ts";

// 開いている GUI セッションの判定を custody へ入れる (#907)。custody の書き込みは既存の関数だけが行う。
// Issue #907

/** `live-consume` と同じ審査規則 (反証の無い PASS は PASS-WEAK)。 */
export const SUBMITTED_REVIEW_ROLE = "blind-reviewer";

type ReviewerSession = Extract<ReviewerSessionResult, { ok: true }>;
type Denied = {
  readonly ok: false;
  readonly reason: string;
  /** 依頼を 1 つに決められないときの候補。 */
  readonly candidates?: readonly ReviewRequestCandidate[];
};

export interface ReviewRequestCandidate {
  readonly digest: string;
  readonly request: ReviewAttestationRequest;
}

interface StoredReviewRequest {
  /** request を保存している worktree の root。verdict と receipt も同じ root に置く。 */
  readonly root: string;
  readonly request: ReviewAttestationRequest;
}

export interface ReviewSubmission extends StoredReviewRequest {
  readonly reviewer: ReviewerSession;
  readonly namespaces: ReturnType<typeof resolveReviewContextNamespaces>;
}

export type ReviewSubmissionPreparation =
  | { readonly ok: true; readonly submission: ReviewSubmission }
  | Denied;

function readRequests(root: string): ReviewAttestationRequest[] {
  const directory = join(root, ".ut-tdd", "review", "requests");
  if (!existsSync(directory)) return [];
  return readdirSync(directory)
    .filter((name) => name.endsWith(".json"))
    .map((name) => JSON.parse(readFileSync(join(directory, name), "utf8")));
}

interface RequestsForHead {
  readonly ok: true;
  readonly open: readonly (StoredReviewRequest & ReviewRequestCandidate)[];
  /** 判定が済んだ依頼。 */
  readonly finished: readonly ReviewRequestCandidate[];
}

/** この PR と head への依頼を、全 worktree から集める。 */
function collectRequests(input: {
  readonly repoRoot: string;
  readonly pr: number;
  readonly head: string;
}): RequestsForHead | Denied {
  let stored: StoredReviewRequest[];
  try {
    stored = reviewInputRoots(input.repoRoot).flatMap((root) =>
      readRequests(root)
        .filter((request) => request.pr === input.pr && request.exactHead === input.head)
        .map((request) => ({ root, request })),
    );
  } catch {
    // 読めない request を飛ばすと、別の依頼への判定になりうる。
    return { ok: false, reason: "review_request_unreadable" };
  }
  const strict = stored
    .filter(({ request }) => isValidReviewRequest(request) && isStrictReviewRequest(request))
    .map((entry) => ({ ...entry, digest: reviewIdentityDigest(entry.request) }));
  const finished = strict.filter(({ root, request }) => hasTerminalReviewReceipt(root, request));
  const finishedDigests = new Set(finished.map(({ digest }) => digest));
  return {
    ok: true,
    open: strict.filter(({ digest }) => !finishedDigests.has(digest)),
    finished,
  };
}

/**
 * 審査者が判定できる依頼 (著者が別 family) を 1 つに決める。著者 family を誤った依頼が残っていても、
 * 正しい依頼の審査を止めない。決まらなければ候補を返し、`--request` で選ばせる。推測して選ばない。
 */
function selectRequest(
  requests: RequestsForHead,
  reviewer: ReviewerSession,
  requestId: string | undefined,
): ({ readonly ok: true } & StoredReviewRequest) | Denied {
  const chosen = requests.open.filter(({ digest, request }) =>
    requestId === undefined
      ? isIndependentReviewer(request, reviewer.provider)
      : digest.startsWith(requestId),
  );
  const [first] = chosen;
  if (first) {
    const candidates = [...new Map(chosen.map((entry) => [entry.digest, entry])).values()];
    return candidates.length === 1
      ? { ok: true, root: first.root, request: first.request }
      : { ok: false, reason: "review_request_ambiguous", candidates };
  }
  if (requestId !== undefined) {
    const done = requests.finished.some(({ digest }) => digest.startsWith(requestId));
    return {
      ok: false,
      reason: done ? "review_receipt_already_exists" : "review_request_not_found",
    };
  }
  if (requests.finished.some(({ request }) => isIndependentReviewer(request, reviewer.provider)))
    return { ok: false, reason: "review_receipt_already_exists" };
  return {
    ok: false,
    reason:
      requests.open.length + requests.finished.length > 0
        ? "same_family_reviewer_denied"
        : "review_request_not_found",
  };
}

/** 依頼・head・審査者を確かめる。custody には何も書かない。 */
export function prepareReviewSubmission(input: {
  readonly repoRoot: string;
  readonly pr: number;
  readonly head: string;
  /** 依頼の digest の先頭。候補が複数のときだけ要る。 */
  readonly requestId?: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly validateSubject: () => { readonly ok: true } | Denied;
  readonly resolveReviewer: () => ReviewerSessionResult;
}): ReviewSubmissionPreparation {
  const requests = collectRequests(input);
  if (!requests.ok) return requests;
  const reviewer = input.resolveReviewer();
  if (!reviewer.ok) return reviewer;
  const found = selectRequest(requests, reviewer, input.requestId);
  if (!found.ok) return found;
  const { root, request } = found;
  const subject = input.validateSubject();
  if (!subject.ok) return subject;
  // authorModel は渡さない。条件は「別の family が見ること」で、順位は比較しない (PO 2026-12-24、#437)。
  const admission = reviewerAdmissionDenial({
    authorFamily: request.authorFamily,
    coAuthorFamilies: request.coAuthorFamilies,
    provider: reviewer.provider,
    model: reviewer.model,
  });
  if (admission) return { ok: false, reason: admission };
  const namespaces = resolveReviewContextNamespaces({
    authorFamily: request.authorFamily,
    reviewerFamily: reviewer.provider,
    repoRoot: input.repoRoot,
    authorEnv: input.env,
    reviewerEnv: input.env,
  });
  const denial = strictReviewerDenial(request, { provider: reviewer.provider, ...namespaces });
  if (denial) return { ok: false, reason: denial };
  return { ok: true, submission: { root, request, reviewer, namespaces } };
}

/** envelope は CLI が作る。審査者に転記させると値の欠落で判定が失われる (#386)。 */
function sealVerdict(submission: ReviewSubmission, attempt: number, body: string): string {
  const { request, reviewer } = submission;
  return [
    `schema_version: ${REVIEW_VERDICT_SCHEMA_VERSION}`,
    `request_digest: ${reviewIdentityDigest(request)}`,
    `attempt: ${attempt}`,
    `pr: ${request.pr}`,
    `exact_head: ${request.exactHead}`,
    `review_revision: ${request.reviewRevision}`,
    `reviewer_provider: ${reviewer.provider}`,
    `reviewer_model: ${reviewer.model}`,
    `invocation_nonce: ${request.invocationNonce ?? ""}`,
    "",
    body,
  ].join("\n");
}

export type SubmittedReview =
  | (Extract<ReviewVerdictProjectionResult, { ok: true }> & { readonly verdictFile: string })
  | Denied;

/** 判定 1 件を custody へ入れる。書式の誤りは attempt を始める前に拒否する。 */
export function submitReviewVerdict(input: {
  readonly submission: ReviewSubmission;
  readonly verdictText: string;
  readonly now: () => string;
}): SubmittedReview {
  const { root, request, reviewer, namespaces } = input.submission;
  const extracted = extractRoleVerdict(input.verdictText, SUBMITTED_REVIEW_ROLE);
  if (!extracted.ok) return { ok: false, reason: extracted.reasons[0] ?? "verdict_invalid" };
  const startedAt = input.now();
  const attempt = beginReviewAttempt({
    repoRoot: root,
    request,
    provider: reviewer.provider,
    model: reviewer.model,
    now: startedAt,
  });
  if (!attempt.ok) return attempt;
  try {
    writeFileSync(attempt.path, sealVerdict(input.submission, attempt.attempt, input.verdictText), {
      encoding: "utf8",
      flag: "wx",
    });
  } catch {
    // 書けなければ projectReviewVerdict が verdict_file_missing を記録し、次の attempt で再開できる。
  }
  const projection = projectReviewVerdict({
    repoRoot: root,
    request,
    attestation: {
      provider: reviewer.provider,
      role: SUBMITTED_REVIEW_ROLE,
      model: reviewer.model,
      pr: request.pr,
      head: request.exactHead,
      reviewRevision: request.reviewRevision,
      startedAt,
      completedAt: input.now(),
      exitCode: 0,
      attempt: attempt.attempt,
      invocationNonce: request.invocationNonce,
      ...namespaces,
    },
    verdictFile: attempt.path,
  });
  return projection.ok ? { ...projection, verdictFile: attempt.path } : projection;
}
