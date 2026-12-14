import { checkBaselineConflictWithPreview } from "./baseline-conflict.ts";
import { holdDenyReason } from "./merge-hold.ts";
import { emitMergeProgress } from "./pr-merge-progress.ts";
import { resolveRepositoryRoot } from "./repository-root.ts";
import {
  attemptMerge,
  buildMergedPreview,
  checkSelfAdmissionMark,
  deriveAdmissionMark,
  errorMessage,
  evaluateMergeGate,
  loadReviewInputs,
  type MergeGateDecision,
  type MergeResultPreview,
  makeResult,
  type PrMergeResult,
  writeReceipt,
} from "./review-merge-gate.ts";
import type { AdmissionIdentity, GhPrMergePorts, MergeGateFacts } from "./review-merge-github.ts";

function readAdmissionIdentity(ports: GhPrMergePorts, pr: number): AdmissionIdentity {
  const unknown: AdmissionIdentity = { author: null, admitter: null };
  try {
    return ports.readAdmission?.(pr) ?? unknown;
  } catch {
    // 取得できない場合は identity が null のまま残り、checkSelfAdmissionMark が merge 前に deny する (fail-closed)。
    return unknown;
  }
}

export function runPrMerge(input: {
  repoRoot: string;
  pr: number;
  ports: GhPrMergePorts;
  now?: () => string;
}): PrMergeResult {
  const timestamp = input.now?.() ?? new Date().toISOString();
  let repoRoot = input.repoRoot;
  const deny = (
    reason: string,
    from: Partial<Pick<MergeGateDecision, "headSha" | "verdict" | "authorizedEntry">> & {
      preview?: MergeResultPreview;
    } = {},
  ): PrMergeResult => {
    const { headSha = null, verdict = null, authorizedEntry = null, preview } = from;
    const result = { ok: false, pr: input.pr, headSha, verdict, decision: "deny", reason } as const;
    return makeResult({
      result,
      repoRoot,
      timestamp,
      authorizedEntry,
      ...(preview === undefined ? {} : { preview }),
    });
  };
  try {
    repoRoot = resolveRepositoryRoot(input.repoRoot);
  } catch (error) {
    return deny(`review_input_failed:${errorMessage(error)}`);
  }
  if (!Number.isInteger(input.pr) || input.pr <= 0) {
    return deny("invalid_pr");
  }

  emitMergeProgress("facts", `pr=#${input.pr}`);
  let facts: MergeGateFacts;
  try {
    facts = input.ports.getPullRequest(input.pr);
  } catch (error) {
    return deny(`gh_fetch_failed:${errorMessage(error)}`);
  }

  const holdReason = holdDenyReason(input.ports.readHoldFacts, input.pr);
  if (holdReason !== null) return deny(holdReason, { headSha: facts.headSha });

  emitMergeProgress("review-inputs");
  let decision: MergeGateDecision;
  try {
    const reviewInputs = loadReviewInputs(repoRoot);
    decision = evaluateMergeGate({ ...reviewInputs, pr: input.pr, facts, now: timestamp });
  } catch (error) {
    return deny(`review_input_failed:${errorMessage(error)}`, { headSha: facts.headSha });
  }
  if (!decision.ok) {
    return deny(decision.reasons.join(",") || "merge_not_ready", decision);
  }

  if (decision.headSha === null || decision.verdict === null || decision.authorizedEntry === null) {
    return deny("merge_authorization_incomplete", {
      headSha: decision.headSha,
      verdict: decision.verdict,
    });
  }

  emitMergeProgress("baseline", `head=${decision.headSha}`);
  const baselineCheck = input.ports.checkBaselineConflict
    ? { reason: input.ports.checkBaselineConflict(repoRoot, decision.headSha), preview: null }
    : checkBaselineConflictWithPreview(repoRoot, decision.headSha, { pr: input.pr });
  if (baselineCheck.reason !== null) {
    return deny(baselineCheck.reason, {
      ...decision,
      ...(baselineCheck.preview?.cleanup === "failed" ? { preview: baselineCheck.preview } : {}),
    });
  }

  const identity = readAdmissionIdentity(input.ports, input.pr);
  const admission = deriveAdmissionMark(identity);
  const markDenied = checkSelfAdmissionMark(identity, admission);
  if (markDenied !== null) return deny(markDenied, decision);

  try {
    writeReceipt(repoRoot, {
      receiptKind: "merge_intent",
      pr: input.pr,
      headSha: decision.headSha,
      verdict: decision.verdict,
      decision: "merge",
      reason: "merge_ready",
      timestamp,
      authorizedEntry: decision.authorizedEntry,
      ...(baselineCheck.preview === null ? {} : { preview: baselineCheck.preview }),
    });
  } catch (error) {
    const reason = `intent_receipt_write_failed:${errorMessage(error)}`;
    process.stderr.write(`review merge: ${reason}\n`);
    return deny(reason, { headSha: decision.headSha, verdict: decision.verdict });
  }

  emitMergeProgress("merge", `pr=#${input.pr}`);
  const attempt = attemptMerge(input.ports, input.pr, decision.headSha);
  if (!attempt.ok) {
    return makeResult({
      result: {
        ok: false,
        pr: input.pr,
        headSha: decision.headSha,
        verdict: decision.verdict,
        decision: "merge_failed",
        reason: attempt.reason,
      },
      repoRoot,
      timestamp,
      authorizedEntry: decision.authorizedEntry,
      admission,
    });
  }
  emitMergeProgress("post-merge");
  const resultPreview = buildMergedPreview(baselineCheck.preview, input.ports, input.pr);
  return makeResult({
    result: {
      ok: true,
      pr: input.pr,
      headSha: decision.headSha,
      verdict: decision.verdict,
      decision: "merge",
      reason: attempt.reason,
    },
    repoRoot,
    timestamp,
    authorizedEntry: decision.authorizedEntry,
    admission,
    ...(resultPreview === undefined ? {} : { preview: resultPreview }),
  });
}
