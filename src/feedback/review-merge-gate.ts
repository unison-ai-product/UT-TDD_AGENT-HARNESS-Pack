import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { PolicyGateDecision } from "../github/policy-guard-review.ts";
import { pickReviewAuthorship, type ReviewFamily } from "../shared/review-family.ts";
import type { BaselinePreview } from "./baseline-preview.ts";
import type { EvidenceTier } from "./merge-evidence-tier.ts";
import {
  analyzeReviewDispatch,
  type ReviewDispatchEntry,
  type ReviewReceipt,
  type ReviewRequest,
  type ReviewVerdict,
} from "./review-dispatch.ts";
import { reviewInputRoots } from "./review-input-roots.ts";
import {
  type AdmissionIdentity,
  createGhPrMergePorts,
  draftConflictDenyReasons,
  type GhPrMergePorts,
  type MergeGateFacts,
} from "./review-merge-github.ts";
import { canonicalJson } from "./review-verdict-custody.ts";

export type { GhPrMergePorts, MergeGateFacts };
export { createGhPrMergePorts };

export interface AuthorizedReviewEntry {
  memoryId: string;
  reviewRevision: string;
  reviewerFamily: ReviewFamily;
  /** tier の導出に使う author の族 (Issue #2473)。欠ければ tier は導けず deny される。 */
  authorFamily?: ReviewFamily;
  coAuthorFamilies?: readonly ReviewFamily[];
}

export interface MergeGateDecision {
  ok: boolean;
  pr: number;
  headSha: string | null;
  verdict: ReviewVerdict | null;
  state: string | null;
  reasons: string[];
  authorizedEntry: AuthorizedReviewEntry | null;
  /** current exact HEAD の全 review entry。Issue #1337 の gate が同じ集合を評価する。 */
  entriesForHead: ReviewDispatchEntry[];
}

export interface MergeExecutionReceipt {
  receiptKind: "merge_result";
  pr: number;
  headSha: string | null;
  verdict: ReviewVerdict | null;
  decision: "merge" | "deny" | "merge_failed";
  reason: string;
  timestamp: string;
  authorizedEntry: AuthorizedReviewEntry | null;
  /** merge を実行した (admit した) GitHub login。取得できなければ null。 */
  admitter: string | null;
  /** author = admitter なら true (印)。author / admitter のどちらかが不明なら "unknown"。 */
  selfAdmission: boolean | "unknown";
  /** 判定に使った review の evidence tier。導けなかった deny の receipt は null。 */
  evidenceTier: EvidenceTier | null;
  preview?: MergeResultPreview;
}

export interface AdmissionMark {
  admitter: string | null;
  selfAdmission: boolean | "unknown";
}

const UNKNOWN_ADMISSION: AdmissionMark = { admitter: null, selfAdmission: "unknown" };

/** author と admitter から自己 admission の印を導く。1 人運用では常に true になる。 */
export function deriveAdmissionMark(identity: AdmissionIdentity): AdmissionMark {
  const { author, admitter } = identity;
  if (author === null || admitter === null) return { admitter, selfAdmission: "unknown" };
  return { admitter, selfAdmission: author.toLowerCase() === admitter.toLowerCase() };
}

/** author = admitter なのに印が無ければ deny の理由を返す。それ以外は null。 */
export function checkSelfAdmissionMark(
  identity: AdmissionIdentity,
  mark: AdmissionMark,
): string | null {
  const { author, admitter } = identity;
  if (author === null || admitter === null) return "admission_identity_unresolved";
  if (author.toLowerCase() === admitter.toLowerCase() && mark.selfAdmission !== true) {
    return "self_admission_mark_missing";
  }
  return null;
}

export interface MergeResultPreview extends BaselinePreview {
  postMergeTreeSha?: string | null;
  treeMatch?: boolean | "unknown";
  postMergeTreeError?: string;
}

interface MergeIntentReceipt {
  receiptKind: "merge_intent";
  pr: number;
  headSha: string;
  verdict: ReviewVerdict;
  decision: "merge";
  reason: "merge_ready";
  timestamp: string;
  authorizedEntry: AuthorizedReviewEntry;
  preview?: BaselinePreview;
}

type MergeReceipt = MergeExecutionReceipt | MergeIntentReceipt;

export interface PrMergeResult {
  ok: boolean;
  pr: number;
  headSha: string | null;
  verdict: ReviewVerdict | null;
  decision: MergeExecutionReceipt["decision"];
  reason: string;
  receiptPath: string | null;
}

const REVIEW_LOG_PATH = join(".ut-tdd", "logs", "review-merge-gate.jsonl");
const REVIEW_INPUT_CATEGORIES = ["requests", "receipts"] as const;

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorCode(error: unknown): unknown {
  return error !== null && typeof error === "object" && "code" in error
    ? (error as { code?: unknown }).code
    : undefined;
}

function readReviewFiles<T>(
  roots: readonly string[],
  category: (typeof REVIEW_INPUT_CATEGORIES)[number],
): T[] {
  const values = new Map<string, T>();
  for (const root of roots) {
    const directory = join(root, ".ut-tdd", "review", category);
    if (!existsSync(directory)) continue;
    for (const name of readdirSync(directory)
      .filter((entry) => entry.endsWith(".json"))
      .sort()) {
      const value = JSON.parse(readFileSync(join(directory, name), "utf8")) as T;
      values.set(canonicalJson(value), value);
    }
  }
  return [...values.entries()]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([, value]) => value);
}

export function loadReviewInputs(repoRoot: string): {
  requests: ReviewRequest[];
  receipts: ReviewReceipt[];
} {
  const roots = reviewInputRoots(repoRoot);
  return {
    requests: readReviewFiles<ReviewRequest>(roots, "requests"),
    receipts: readReviewFiles<ReviewReceipt>(roots, "receipts"),
  };
}

/**
 * D2-B の一次防壁。D1 の `merge_ready` 以外はすべて deny とする。
 * `headSha` は最初の gh 観測値、`evaluatedHeadSha` は判定直前の第二観測値であり、
 * 観測間の HEAD 差替えを fail-close する。
 */
export function evaluateMergeGate(input: {
  pr: number;
  requests: ReviewRequest[];
  receipts: ReviewReceipt[];
  facts: MergeGateFacts;
  now: string;
  /** Harness Policy Guard 段 B (#2556) の判定。拒否理由を既存の列へ足す (L6 §7)。 */
  policy?: PolicyGateDecision;
}): MergeGateDecision {
  const headSha = input.facts.headSha;
  if (input.facts.pr !== input.pr) {
    return {
      ok: false,
      pr: input.pr,
      headSha,
      verdict: null,
      state: null,
      reasons: ["pr_mismatch"],
      authorizedEntry: null,
      entriesForHead: [],
    };
  }
  if (headSha !== input.facts.evaluatedHeadSha) {
    return {
      ok: false,
      pr: input.pr,
      headSha,
      verdict: null,
      state: "breach",
      reasons: ["head_mismatch"],
      authorizedEntry: null,
      entriesForHead: [],
    };
  }

  const result = analyzeReviewDispatch({
    requests: input.requests.filter((request) => request.pr === input.pr),
    receipts: input.receipts.filter((receipt) => receipt.pr === input.pr),
    prs: [input.facts],
    now: input.now,
  });
  const entriesForHead = result.entries.filter(
    (candidate) => candidate.pr === input.pr && candidate.exactHead === headSha,
  );
  const entry = entriesForHead[0];
  const denyingEntries = entriesForHead.filter(
    (candidate) => candidate.state !== "merge_ready" || candidate.verdict === "FLAG",
  );
  const denyingEntry = denyingEntries.length === 1 ? denyingEntries[0] : undefined;
  const authorizedEntryFrom = (
    candidate: ReviewDispatchEntry | undefined,
  ): AuthorizedReviewEntry | null =>
    candidate?.reviewerFamily
      ? {
          memoryId: candidate.memoryId,
          reviewRevision: candidate.reviewRevision,
          reviewerFamily: candidate.reviewerFamily,
          ...pickReviewAuthorship(candidate),
        }
      : null;
  // D1 の result/diagnostics は監査用に全履歴を保持する。D2-B は exact current HEAD の
  // typed entryに加え、identity形式が異なるorphan receipt / PR observationだけを投影する。
  const receiptIdentity = `@${input.pr}@${headSha}@`;
  const observationIdentity = `:${input.pr}@${headSha}`;
  const reasons = result.diagnostics.filter(
    (diagnostic) =>
      diagnostic.includes(receiptIdentity) || diagnostic.endsWith(observationIdentity),
  );
  if (input.policy && !input.policy.ok) reasons.push(...input.policy.reasons);
  reasons.push(...draftConflictDenyReasons(input.facts));
  if (entriesForHead.length === 0) {
    reasons.push("no_request_for_current_head");
    return {
      ok: false,
      pr: input.pr,
      headSha,
      verdict: null,
      state: "breach",
      reasons,
      authorizedEntry: null,
      entriesForHead,
    };
  }
  if (entriesForHead.some((candidate) => candidate.verdict == null)) {
    reasons.push("pending_request_for_head");
  }
  for (const candidate of entriesForHead) {
    if (candidate.verdict == null) reasons.push("verdict_missing");
    reasons.push(
      ...candidate.reasons,
      ...candidate.blocking.map((finding) => `blocking_finding:${finding}`),
    );
    if (candidate.state !== "merge_ready") reasons.push(`state:${candidate.state}`);
  }
  const denied =
    reasons.length > 0 || entriesForHead.some((candidate) => candidate.state !== "merge_ready");
  const authorizedEntry = denied ? authorizedEntryFrom(denyingEntry) : authorizedEntryFrom(entry);
  const verdict = denied ? (denyingEntry?.verdict ?? null) : (entry?.verdict ?? null);
  if (denied) {
    return {
      ok: false,
      pr: input.pr,
      headSha,
      verdict,
      state: entry.state,
      reasons: [...new Set(reasons)].sort(),
      authorizedEntry,
      entriesForHead,
    };
  }
  return {
    ok: true,
    pr: input.pr,
    headSha,
    verdict,
    state: entry.state,
    reasons: [],
    authorizedEntry,
    entriesForHead,
  };
}

export function writeReceipt(repoRoot: string, receipt: MergeReceipt): string {
  const directory = join(repoRoot, ".ut-tdd", "logs");
  mkdirSync(directory, { recursive: true });
  const path = join(repoRoot, REVIEW_LOG_PATH);
  appendFileSync(path, `${JSON.stringify(receipt)}\n`, "utf8");
  return path;
}

export function makeResult(input: {
  result: Omit<PrMergeResult, "receiptPath">;
  repoRoot: string;
  timestamp: string;
  authorizedEntry?: AuthorizedReviewEntry | null;
  admission?: AdmissionMark;
  evidenceTier?: EvidenceTier | null;
  preview?: MergeResultPreview;
}): PrMergeResult {
  const {
    result,
    repoRoot,
    timestamp,
    authorizedEntry = null,
    admission = UNKNOWN_ADMISSION,
    evidenceTier = null,
    preview,
  } = input;
  const receipt: MergeExecutionReceipt = {
    receiptKind: "merge_result",
    pr: result.pr,
    headSha: result.headSha,
    verdict: result.verdict,
    decision: result.decision,
    reason: result.reason,
    timestamp,
    authorizedEntry,
    admitter: admission.admitter,
    selfAdmission: admission.selfAdmission,
    evidenceTier,
    ...(preview === undefined ? {} : { preview }),
  };
  try {
    const receiptPath = writeReceipt(repoRoot, receipt);
    return { ...result, receiptPath };
  } catch (error) {
    const reason = `result_receipt_write_failed:${errorMessage(error)}`;
    process.stderr.write(`review merge: ${reason}\n`);
    return { ...result, ok: false, reason: `${result.reason},${reason}`, receiptPath: null };
  }
}

export function buildMergedPreview(
  preview: BaselinePreview | null,
  ports: GhPrMergePorts,
  pr: number,
): MergeResultPreview | undefined {
  if (preview === null) return undefined;
  try {
    const postMergeTreeSha = ports.readMergeCommitTree?.(pr) ?? null;
    return {
      ...preview,
      postMergeTreeSha,
      treeMatch: postMergeTreeSha === null ? "unknown" : postMergeTreeSha === preview.treeSha,
      ...(postMergeTreeSha === null ? { postMergeTreeError: "merge_commit_tree_unavailable" } : {}),
    };
  } catch (error) {
    return {
      ...preview,
      postMergeTreeSha: null,
      treeMatch: "unknown",
      postMergeTreeError: errorMessage(error),
    };
  }
}

export function attemptMerge(
  ports: GhPrMergePorts,
  pr: number,
  headSha: string,
): { ok: boolean; reason: string } {
  try {
    ports.mergePullRequest(pr, headSha);
    return { ok: true, reason: "merge_ready" };
  } catch (error) {
    const failure = `gh_merge_failed:${errorMessage(error)}`;
    if (!ports.reconcileMerge) return { ok: false, reason: failure };

    try {
      const reconciliation = ports.reconcileMerge(pr, headSha);
      if (!reconciliation.ok) return { ok: false, reason: `${failure},${reconciliation.reason}` };
    } catch (reconcileError) {
      return { ok: false, reason: `${failure},reconcile_failed:${errorMessage(reconcileError)}` };
    }

    const reason =
      errorCode(error) === "ETIMEDOUT"
        ? "merge_reconciled_after_gh_timeout"
        : "merge_reconciled_after_gh_failure";
    return { ok: true, reason };
  }
}

export { runPrMerge } from "./run-pr-merge.ts";
