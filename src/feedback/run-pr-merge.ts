import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isHarnessSourceCheckout } from "../git/harness-source-checkout.ts";
import { DEFAULT_POLICY_GUARD_CONFIG } from "../github/policy-guard-cli.ts";
import type { PolicyGateDecision } from "../github/policy-guard-review.ts";
import { resolveLogicalRootDoc } from "../shared/dual-root-docs.ts";
import { checkBaselineConflictWithPreview } from "./baseline-conflict.ts";
import { checkEvidenceMark, deriveEvidenceTier, type EvidenceTier } from "./merge-evidence-tier.ts";
import { holdDenyReason } from "./merge-hold.ts";
import { pocAdmissionReasons, unionReasons } from "./poc-admission-gate.ts";
import { evaluatePolicyGateForPr } from "./policy-gate-facts.ts";
import { emitMergeProgress } from "./pr-merge-progress.ts";
import { evaluateRefactorJudgementGate } from "./refactor-judgement-gate.ts";
import { resolveRepositoryRoot } from "./repository-root.ts";
import {
  type AdmissionMark,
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

function policyDecision(
  input: { pr: number; ports: GhPrMergePorts },
  repoRoot: string,
  headSha: string,
): PolicyGateDecision {
  // ポリシー文書は開発元だけの統制で、導入先には配らない (L6 §4)。
  if (!isHarnessSourceCheckout(repoRoot)) return { ok: true, reasons: [] };
  // port が無い注入・事実を読めない場合は拒否する (hold と同じ fail-close、L6 §7)。
  if (typeof input.ports.readPolicyFacts !== "function")
    return { ok: false, reasons: ["policy_gate_input_failed"] };
  try {
    return evaluatePolicyGateForPr({
      repoRoot,
      pr: input.pr,
      headSha,
      facts: input.ports.readPolicyFacts(input.pr, headSha),
      readPolicyText: () =>
        readFileSync(
          join(repoRoot, resolveLogicalRootDoc(repoRoot, DEFAULT_POLICY_GUARD_CONFIG.policyPath)),
          "utf8",
        ),
    });
  } catch {
    return { ok: false, reasons: ["policy_gate_input_failed"] };
  }
}

function evaluateDecision(input: {
  pr: number;
  ports: GhPrMergePorts;
  repoRoot: string;
  facts: MergeGateFacts;
  now: string;
}): MergeGateDecision {
  const { pr, ports, repoRoot, facts, now } = input;
  const policy = policyDecision({ pr, ports }, repoRoot, facts.headSha);
  return evaluateMergeGate({ ...loadReviewInputs(repoRoot), pr, facts, now, policy });
}

/** admission の印と evidence tier を導き、どちらかで deny するなら理由を返す (Issue #2473)。 */
function admissionAndTier(
  ports: GhPrMergePorts,
  pr: number,
  decision: MergeGateDecision,
): { denied: string | null; admission: AdmissionMark; evidenceTier: EvidenceTier | null } {
  const identity = readAdmissionIdentity(ports, pr);
  const admission = deriveAdmissionMark(identity);
  const evidenceTier = deriveEvidenceTier(decision.authorizedEntry);
  const denied =
    checkSelfAdmissionMark(identity, admission) ?? checkEvidenceMark(evidenceTier, admission);
  return { denied, admission, evidenceTier };
}

function readRefactorChanges(
  ports: GhPrMergePorts,
  pr: number,
): {
  changes: ReturnType<GhPrMergePorts["getPullRequestChanges"]>;
  failure: string | null;
} {
  try {
    return { changes: ports.getPullRequestChanges(pr), failure: null };
  } catch (error) {
    const detail = errorMessage(error);
    return {
      changes: [],
      failure: ["invalid_response", "file_list_truncated"].includes(detail)
        ? `refactor_target_unavailable:${detail}`
        : `refactor_target_unavailable:gh_failed:${detail}`,
    };
  }
}

function readSourceRefactorChanges(
  repoRoot: string,
  ports: GhPrMergePorts,
  pr: number,
): ReturnType<typeof readRefactorChanges> | null {
  return isHarnessSourceCheckout(repoRoot) ? readRefactorChanges(ports, pr) : null;
}

function evaluateRefactorChanges(
  changes: ReturnType<typeof readRefactorChanges> | null,
  entries: MergeGateDecision["entriesForHead"],
) {
  if (changes === null) return { target: false, ok: true, reasons: [] };
  return changes.failure === null
    ? evaluateRefactorJudgementGate(changes.changes, entries)
    : { target: true, ok: false, reasons: [changes.failure] };
}

function denyPrMerge(input: {
  pr: number;
  repoRoot: string;
  timestamp: string;
  reason: string;
  from?: Partial<Pick<MergeGateDecision, "headSha" | "verdict" | "authorizedEntry">> & {
    preview?: MergeResultPreview;
  };
}): PrMergeResult {
  const { pr, repoRoot, timestamp, reason, from = {} } = input;
  const { headSha = null, verdict = null, authorizedEntry = null, preview } = from;
  const result = { ok: false, pr, headSha, verdict, decision: "deny", reason } as const;
  return makeResult({
    result,
    repoRoot,
    timestamp,
    authorizedEntry,
    ...(preview === undefined ? {} : { preview }),
  });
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
    from?: Partial<Pick<MergeGateDecision, "headSha" | "verdict" | "authorizedEntry">> & {
      preview?: MergeResultPreview;
    },
  ): PrMergeResult => denyPrMerge({ pr: input.pr, repoRoot, timestamp, reason, from });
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

  const refactorChanges = readSourceRefactorChanges(repoRoot, input.ports, input.pr);

  const holdReason = holdDenyReason(input.ports.readHoldFacts, input.pr);
  if (holdReason !== null) return deny(holdReason, { headSha: facts.headSha });

  const poc = pocAdmissionReasons(input.ports.readPocAdmissionFacts, input.pr); // #2470: review と独立に評価
  emitMergeProgress("review-inputs");
  let decision: MergeGateDecision;
  try {
    decision = evaluateDecision({ ...input, repoRoot, facts, now: timestamp });
  } catch (error) {
    return deny(unionReasons(poc, [`review_input_failed:${errorMessage(error)}`]), {
      headSha: facts.headSha,
    });
  }
  const refactorDecision = evaluateRefactorChanges(refactorChanges, decision.entriesForHead);
  const allDenyReasons = unionReasons(poc, [...decision.reasons, ...refactorDecision.reasons]);
  if (!decision.ok || !refactorDecision.ok || poc.length > 0) {
    return deny(allDenyReasons || "merge_not_ready", decision);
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

  const { denied, admission, evidenceTier } = admissionAndTier(input.ports, input.pr, decision);
  if (denied !== null) return deny(denied, decision);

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
      evidenceTier,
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
    evidenceTier,
    ...(resultPreview === undefined ? {} : { preview: resultPreview }),
  });
}
