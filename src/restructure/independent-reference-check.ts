// 再編の独立した参照検査 (L6 restructure-codemod.md §9 検査 6・8、Issue #2238)。
// 検査 8 (報告の検証) を先に行い、pass のときだけ検査 6 (旧 path の残存) が no-op 一覧を許可根拠にする。
// 走査・書き換えの module (reference-*.ts) は import せず、exact head の Git blob bytes を独立に走査する。
import { gitText, repoDir, treeMap, treeOf } from "./independent-check-inputs.ts";
import {
  type AdmittedReport,
  CHECK6_REASONS,
  type Check6FailureReason,
  type Check6Result,
  type CheckPostMoveInput,
  type IndependentCheckResult,
} from "./independent-check-types.ts";
import { scanHead } from "./independent-head-scan.ts";
import { verifyReport } from "./independent-report-check.ts";
import { bindTrustedRoot } from "./independent-trusted-root.ts";

export type {
  Check6FailureReason,
  Check6Result,
  Check8FailureReason,
  Check8Result,
  CheckPostMoveInput,
  IndependentCheckResult,
} from "./independent-check-types.ts";

/** codemod commit の祖先で、tree が有効 tree と一致する信頼済みの B commit。無ければ null。 */
function findBCommit(dir: string, input: CheckPostMoveInput): string | null {
  if (!input.effectiveTree) return null;
  const log = gitText(dir, ["log", "--format=%H %T", "-n", "200", input.codemodCommit]);
  const line = log?.split("\n").find((l) => l.endsWith(` ${input.effectiveTree}`));
  return line?.split(" ")[0] ?? null;
}

function ordered(found: ReadonlySet<Check6FailureReason>): Check6FailureReason[] {
  return CHECK6_REASONS.filter((r) => found.has(r));
}

function fail(
  reasons: readonly Check6FailureReason[],
  evidence: Check6Result["evidence"],
): Check6Result {
  return { status: "fail", reasons, evidence };
}

function runCheck6(args: {
  input: CheckPostMoveInput;
  dir: string;
  admitted: AdmittedReport;
  evidence: Check6Result["evidence"];
}): Check6Result {
  const { input, dir, admitted, evidence } = args;
  const base = treeMap(dir, input.baseCommit);
  const source = input.effectiveTree ? treeMap(dir, input.effectiveTree) : base;
  const head = treeMap(dir, input.head);
  if (!base || !source || !head) return fail(["report_not_admitted"], evidence);
  let rootCanonical: string | undefined;
  if (input.trustedRepoRoot) {
    const binding = bindTrustedRoot(input.trustedRepoRoot.path, input.head, evidence.head_tree);
    if (binding.digest) evidence.trusted_root_sha256 = binding.digest;
    if (!binding.ok) return fail(["trusted_root_identity_mismatch"], evidence);
    rootCanonical = binding.canonical;
  }
  const scan = scanHead({
    dir,
    admitted,
    t0: base,
    source,
    head,
    ...(rootCanonical === undefined ? {} : { rootCanonical }),
  });
  Object.assign(evidence, scan.evidence, {
    base_commit: input.baseCommit,
    codemod_commit: input.codemodCommit,
    ...(input.effectiveTree ? { effective_tree: input.effectiveTree } : {}),
    b_commit: findBCommit(dir, input),
  });
  const reasons = ordered(scan.reasons);
  return reasons.length === 0 ? { status: "pass", reasons: [], evidence } : fail(reasons, evidence);
}

/** exact head の検査 6 (旧 path の残存) と検査 8 (報告の検証) を返す。 */
export function checkPostMoveReferences(input: CheckPostMoveInput): IndependentCheckResult {
  const dir = repoDir(input.trustedRepoRoot);
  const outcome = verifyReport(input, dir);
  const evidence: Check6Result["evidence"] = {
    head_commit: input.head,
    head_tree: treeOf(dir, input.head) ?? "",
  };
  const six = outcome.admitted
    ? runCheck6({ input, dir, admitted: outcome.admitted, evidence })
    : fail(["report_not_admitted"], evidence);
  return { checks: { "6": six, "8": outcome.result } };
}
