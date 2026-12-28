import { isAbsolute, normalize, resolve } from "node:path";
import type {
  ClaudeProviderReviewInboxEntry,
  ClaudeReviewInboxEntry,
} from "../runtime/claude-memory-wake.ts";
import { readRegularFileSync } from "../shared/fs.ts";
import {
  authorFamiliesOf,
  isIndependentReviewer,
  isReviewAuthorship,
  type ReviewFamily,
  reviewerCandidates,
} from "../shared/review-family.ts";

type ClaudeReviewEnvelopeEntry = ClaudeReviewInboxEntry | ClaudeProviderReviewInboxEntry;

import { authorModelDenial } from "../team/author-model.ts";
import { REVIEW_LANE_MODELS } from "../team/model-policy.ts";
import { selectReviewerModel } from "../team/reviewer-tier.ts";
import type {
  ReviewAttestation,
  ReviewAttestationRequest,
  ReviewRequestResult,
  ReviewVerdictProjectionResult,
} from "./review-attestation.ts";
import { isValidReviewRequest, reviewRequestDigest } from "./review-attestation.ts";
import { findSplitReviewRequest } from "./review-request-split.ts";

/** 審査者の family。gemini の担当は Antigravity の GUI lane である。 */
export type ReviewProvider = ReviewFamily;

export type LiveReviewWakeRoutingFailure =
  | "no_live_claude_workspace"
  | "ambiguous_live_claude_workspace"
  | "stale_claude_workspace"
  | "incompatible_claude_workspace_schema"
  | "codex_review_wake_unavailable"
  | "gemini_review_wake_unavailable";

export class LiveReviewWakeError extends Error {
  readonly reason: LiveReviewWakeRoutingFailure;

  constructor(reason: LiveReviewWakeRoutingFailure) {
    super(reason);
    this.name = "LiveReviewWakeError";
    this.reason = reason;
  }
}

/** author の model (自己申告、#2480) を持つ canonical request。 */
export type LiveReviewCanonicalRequest = ReviewAttestationRequest & {
  readonly authorModel?: string;
};

export interface LiveReviewRequestInput extends LiveReviewCanonicalRequest {
  readonly memoryPath: string;
}

export interface CanonicalReviewWake {
  readonly purpose: "review";
  readonly reviewer: ReviewProvider;
  readonly requestDigest: string;
  readonly requestPath: string;
  readonly request: ReviewAttestationRequest;
  readonly memoryPath: string;
}

export interface LiveReviewProjectionPorts {
  readonly validateSubject: (input: { repoRoot: string; pr: number; exactHead: string }) =>
    | { readonly ok: true }
    | {
        readonly ok: false;
        readonly reason:
          | "exact_head_not_found"
          | "pull_request_head_unavailable"
          | "pull_request_head_mismatch";
      };
  readonly issueRequest: (input: {
    repoRoot: string;
    request: ReviewAttestationRequest;
    strict?: boolean;
  }) => ReviewRequestResult;
  readonly publishReviewWake: (wake: CanonicalReviewWake) => void;
  readonly providerAvailable: (provider: ReviewProvider) => boolean;
}

export type LiveReviewDispatchResult =
  | {
      readonly ok: true;
      readonly reviewer: ReviewProvider;
      readonly request: Extract<ReviewRequestResult, { ok: true }>;
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly backlog?: {
        readonly requestDigest: string;
        readonly requestPath: string;
      };
    };

export interface LiveReviewVerdictPorts {
  readonly projectVerdict: (input: {
    repoRoot: string;
    request: ReviewAttestationRequest;
    attestation: ReviewAttestation;
    verdictFile: string;
  }) => ReviewVerdictProjectionResult;
  readonly publishPrComment: (
    receipt: Extract<ReviewVerdictProjectionResult, { ok: true }>,
  ) => void;
  readonly publishFeedbackMemory: (
    receipt: Extract<ReviewVerdictProjectionResult, { ok: true }>,
  ) => void;
}

export type LiveReviewVerdictResult =
  | {
      readonly ok: true;
      readonly projection: Extract<ReviewVerdictProjectionResult, { ok: true }>;
    }
  | { readonly ok: false; readonly reason: string };

export interface LiveReviewConsumerPorts {
  readonly providerAvailable: (provider: ReviewProvider) => boolean;
  readonly resolveTaskFile: (input: { memoryId: string; memoryPath: string }) => string | null;
  readonly runReview: (input: {
    provider: LaunchedReviewer;
    args: readonly string[];
  }) => ReviewVerdictProjectionResult;
  readonly publishReceipt: (receipt: Extract<ReviewVerdictProjectionResult, { ok: true }>) => void;
}

/** live-consume が起動できる審査者。Antigravity は GUI lane だけで審査する (CLI で起動しない)。 */
type LaunchedReviewer = Exclude<ReviewProvider, "gemini">;
const isLaunched = (family: ReviewProvider): family is LaunchedReviewer => family !== "gemini";

function availableReviewer<T extends ReviewProvider>(
  candidates: readonly T[],
  available: (provider: T) => boolean,
): { readonly ok: true; readonly reviewer: T } | { readonly ok: false; readonly reason: string } {
  const reviewer = candidates.find(available);
  return reviewer ? { ok: true, reviewer } : { ok: false, reason: "opposite_provider_unavailable" };
}

function exactKeys(value: object, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

/** Load only the canonical request named by the v3 envelope; never infer identity from task prose. */
export function loadCanonicalLiveReviewRequest(input: {
  repoRoot: string;
  envelope: ClaudeReviewEnvelopeEntry;
}): LiveReviewCanonicalRequest | null {
  const canonical = resolve(
    input.repoRoot,
    ".ut-tdd",
    "review",
    "requests",
    `${input.envelope.requestDigest}.json`,
  );
  const supplied = isAbsolute(input.envelope.requestPath)
    ? resolve(input.envelope.requestPath)
    : resolve(input.repoRoot, input.envelope.requestPath);
  if (normalize(supplied) !== normalize(canonical)) return null;
  try {
    const requestFile = readRegularFileSync(canonical, { rejectSymlink: true });
    if (requestFile.kind !== "file") return null;
    const parsed = JSON.parse(requestFile.bytes.toString("utf8")) as Record<string, unknown>;
    if (
      !parsed ||
      Array.isArray(parsed) ||
      !exactKeys(parsed, [
        "memoryId",
        "pr",
        "exactHead",
        "reviewRevision",
        "authorFamily",
        "requestedAt",
        "invocationNonce",
        ...["authorModel", "coAuthorFamilies"].filter((key) => key in parsed),
      ])
    )
      return null;
    const request = parsed as unknown as LiveReviewCanonicalRequest;
    if (!isValidReviewRequest(request) || !request.invocationNonce) return null;
    if (reviewRequestDigest(request) !== input.envelope.requestDigest) return null;
    if (
      request.memoryId !== input.envelope.memoryId ||
      request.pr !== input.envelope.pr ||
      request.exactHead !== input.envelope.exactHead ||
      request.reviewRevision !== input.envelope.reviewRevision ||
      request.authorFamily !== input.envelope.authorFamily
    )
      return null;
    return request;
  } catch {
    return null;
  }
}

export function consumeLiveReview(input: {
  repoRoot: string;
  envelope: ClaudeReviewEnvelopeEntry;
  ports: LiveReviewConsumerPorts;
}): LiveReviewVerdictResult {
  const request = loadCanonicalLiveReviewRequest(input);
  if (!request) return { ok: false, reason: "invalid_review_envelope" };
  const candidates = reviewerCandidates(request).filter(isLaunched);
  // 旧 request (authorModel なし) と family 不一致は provider を起動せず止める (再投入させる)。
  const modelDenial = authorModelDenial(request.authorFamily, request.authorModel);
  if (modelDenial) return { ok: false, reason: modelDenial };
  const selected = availableReviewer(candidates, input.ports.providerAvailable);
  if (!selected.ok) return selected;
  const { reviewer } = selected;
  // author 以上で最小の reviewer model を選び、--model で渡す。利用上限で止まっても降格しない。
  const reviewerModel =
    request.authorFamily === "gemini"
      ? REVIEW_LANE_MODELS["blind-review"][reviewer]
      : selectReviewerModel(request.authorFamily, request.authorModel ?? "");
  if (!reviewerModel) return { ok: false, reason: "reviewer_model_unselectable" };
  const memoryPath = input.ports.resolveTaskFile({
    memoryId: request.memoryId,
    memoryPath: input.envelope.memoryPath,
  });
  if (!memoryPath) return { ok: false, reason: "invalid_review_envelope" };
  const projection = input.ports.runReview({
    provider: reviewer,
    args: [
      "--role",
      "blind-reviewer",
      "--task-file",
      memoryPath,
      `--review-pr=${request.pr}`,
      "--review-head",
      request.exactHead,
      `--review-revision=${request.reviewRevision}`,
      "--review-author-family",
      authorFamiliesOf(request).join(","),
      `--review-author-model=${request.authorModel}`,
      `--model=${reviewerModel}`,
      "--review-memory-id",
      request.memoryId,
      "--execute",
      "--json",
    ],
  });
  if (!projection.ok) return projection;
  if (
    projection.receipt.memoryId !== request.memoryId ||
    projection.receipt.pr !== request.pr ||
    projection.receipt.head !== request.exactHead ||
    projection.receipt.reviewRevision !== request.reviewRevision ||
    projection.receipt.reviewerFamily !== reviewer
  )
    return { ok: false, reason: "review_identity_mismatch" };
  try {
    input.ports.publishReceipt(projection);
  } catch {
    return { ok: false, reason: "derived_verdict_publish_failed" };
  }
  return { ok: true, projection };
}

/** Canonical request is persisted before its typed, derived wake is published. */
export function dispatchLiveReview(input: {
  readonly repoRoot: string;
  readonly request: LiveReviewRequestInput;
  readonly ports: LiveReviewProjectionPorts;
}): LiveReviewDispatchResult {
  if (!isReviewAuthorship(input.request)) return { ok: false, reason: "unknown_author_family" };
  const { authorFamily, authorModel } = input.request;
  // author model の無い依頼は、GUI の会話が `review submit` で判定を出す (#2274)。
  const modelDenial =
    authorModel === undefined ? undefined : authorModelDenial(authorFamily, authorModel);
  if (modelDenial) return { ok: false, reason: modelDenial };
  const selected = availableReviewer(
    reviewerCandidates(input.request),
    input.ports.providerAvailable,
  );
  if (!selected.ok) return selected;
  const { reviewer } = selected;

  const subject = input.ports.validateSubject({
    repoRoot: input.repoRoot,
    pr: input.request.pr,
    exactHead: input.request.exactHead,
  });
  if (!subject.ok) return subject;

  const { memoryPath, ...request } = input.request;
  // UTV4-AC-010 (#421): 同じ PR/HEAD に非終端の別 memoryId の request があれば mint と wake の前に拒否する。
  const split = findSplitReviewRequest({
    repoRoot: input.repoRoot,
    request: { memoryId: request.memoryId, pr: request.pr, exactHead: request.exactHead },
  });
  if (!split.ok) return { ok: false, reason: split.reason };
  const issued = input.ports.issueRequest({ repoRoot: input.repoRoot, request, strict: true });
  if (!issued.ok) return issued;

  try {
    input.ports.publishReviewWake({
      purpose: "review",
      reviewer,
      requestDigest: issued.digest,
      requestPath: issued.path,
      request: issued.request,
      memoryPath,
    });
  } catch (error) {
    if (error instanceof LiveReviewWakeError) {
      return {
        ok: false,
        reason: error.reason,
        backlog: {
          requestDigest: issued.digest,
          requestPath: issued.path,
        },
      };
    }
    return { ok: false, reason: "review_wake_publish_failed" };
  }
  return { ok: true, reviewer, request: issued };
}

/** Canonical receipt is persisted before any human-facing projection is published. */
export function publishLiveReviewVerdict(input: {
  readonly repoRoot: string;
  readonly request: ReviewAttestationRequest;
  readonly attestation: ReviewAttestation;
  readonly verdictFile: string;
  readonly ports: LiveReviewVerdictPorts;
}): LiveReviewVerdictResult {
  if (!isReviewAuthorship(input.request)) return { ok: false, reason: "unknown_author_family" };
  if (!isIndependentReviewer(input.request, input.attestation.provider)) {
    return { ok: false, reason: "same_family_reviewer_denied" };
  }

  const projected = input.ports.projectVerdict({
    repoRoot: input.repoRoot,
    request: input.request,
    attestation: input.attestation,
    verdictFile: input.verdictFile,
  });
  if (!projected.ok) return projected;

  try {
    input.ports.publishPrComment(projected);
    input.ports.publishFeedbackMemory(projected);
  } catch {
    return { ok: false, reason: "derived_verdict_publish_failed" };
  }
  return { ok: true, projection: projected };
}
