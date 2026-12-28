/**
 * Harness Policy Guard 段 A の実行入口 (issue #2556、`harness-check-pr-discipline` の step から呼ぶ)。
 * 契約: dev/docs/design/harness/L6-function-design/harness-policy-guard.md §5。
 * oracle: CANDIDATE-U-HPG-008 / 009 / 024 (配線)。
 *
 * git から変更一覧と baseline の内容を読み、`checkPolicyStageA` の結果を `harness-policy` status として投稿する。
 * PO の指示の出どころは、merge-base 側の既存の決定台帳の行で検査する (UTV4-FR-001、L6 §12)。
 * 台帳が読めない・該当する行が無い場合、ポリシー文書の変更は拒否する (fail-close)。
 */

import { dualRootPlacements } from "../shared/dual-root-docs.ts";
import { type GitRead, readBlobAtCommit, readPlacedFile } from "../shared/path-at-commit.ts";
import {
  RESTRUCTURE_MOVE_PIN,
  readDesignProtectionChanges,
  resolveMergeBase,
} from "./design-protection.ts";
import type { RestructureMovePin } from "./design-protection-restructure-move.ts";
import {
  type GitCommandPort,
  GitDiffAdapterError,
  resolveCommit,
  validateCommitRef,
} from "./git-diff.ts";
import {
  type BaselineSnapshot,
  checkPolicyStageA,
  isBaselinePath,
  type PoLedgerEvidence,
  type PolicyGuardConfig,
  type PolicyStageAResult,
} from "./policy-guard.ts";
import { projectBaselineMoves, readProvenMoves } from "./policy-guard-moves.ts";
import {
  DECISION_LEDGER_PATH,
  ledgerProvenancePort,
  sha256Hex,
} from "./policy-guard-provenance.ts";

export const POLICY_STATUS_CONTEXT = "harness-policy";
/** 既定の設定。guard の本体 (policy-guard.ts) には持たせない。 */
export const DEFAULT_POLICY_GUARD_CONFIG: PolicyGuardConfig = {
  policyPath: "docs/governance/harness-policy.md",
  idPrefix: "HP",
};

export interface PolicyStatusEntry {
  /** GitHub の status id (単調増加。投稿順の比較に使う)。 */
  id: number;
  state: string;
  description: string;
  targetUrl: string | null;
  createdAt: string;
}

export interface PolicyStatusPort {
  post(input: {
    sha: string;
    state: string;
    description: string;
    context: string;
    targetUrl?: string | null;
  }): Promise<void>;
  /** その sha の `context` status を全ページ読み、新しい順に返す。読めないときは reject する。 */
  list?(sha: string, context: string): Promise<PolicyStatusEntry[]>;
}

export interface PolicyStageADeps {
  git: GitCommandPort;
  write: (line: string) => void;
  status: PolicyStatusPort | null;
  /** 省略時は実行中の code の pin。null は移動の対応付けをしない。 */
  pin?: RestructureMovePin | null;
}

interface Args {
  base: string;
  head: string;
  pr: number;
  prHeadSha: string;
  config: PolicyGuardConfig;
  json: boolean;
}

function parseArgs(argv: readonly string[]): Args {
  const values = new Map<string, string>();
  let json = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index] ?? "";
    if (argument === "--json") json = true;
    else if (
      ["--base", "--head", "--pr", "--pr-head-sha", "--policy-path", "--id-prefix"].includes(
        argument,
      )
    ) {
      const value = argv[++index];
      if (value === undefined) throw new Error(`policy-stage-a: ${argument} requires a value`);
      values.set(argument, value);
    } else throw new Error(`unknown policy-stage-a argument: ${argument}`);
  }
  const need = (key: string): string => {
    const value = values.get(key);
    if (value === undefined) throw new Error(`policy-stage-a requires ${key}`);
    return value;
  };
  const pr = Number(need("--pr"));
  if (!Number.isInteger(pr) || pr <= 0)
    throw new Error("policy-stage-a: --pr must be a positive integer");
  const prHeadSha = need("--pr-head-sha");
  if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/u.test(prHeadSha))
    throw new Error("policy-stage-a: --pr-head-sha must be a full commit sha");
  return {
    base: need("--base"),
    head: need("--head"),
    pr,
    prHeadSha,
    json,
    config: {
      policyPath: values.get("--policy-path") ?? DEFAULT_POLICY_GUARD_CONFIG.policyPath,
      idPrefix: values.get("--id-prefix") ?? DEFAULT_POLICY_GUARD_CONFIG.idPrefix,
    },
  };
}

/** 共通 reader に渡す git。不正な UTF-8 は失敗にする。 */
export const textGit =
  (git: GitCommandPort): GitRead =>
  (args) =>
    new TextDecoder("utf-8", { fatal: true }).decode(git.run(args));

function readBlob(git: GitCommandPort, commit: string, path: string): string | null {
  return readBlobAtCommit(textGit(git), commit, path);
}

/** 旧・新の配置のうち、渡した path を先頭に、最初に有るものの内容。どちらにも無ければ null。 */
function readFirstPlacement(git: GitCommandPort, commit: string, path: string): string | null {
  for (const placement of dualRootPlacements(path)) {
    const text = readBlob(git, commit, placement);
    if (text !== null) return text;
  }
  return null;
}

/**
 * 出どころの検査に使う文書を、旧・新の配置から 1 つに決めて読む。両方に有って内容が異なるときは、
 * どちらも採用せず null (拒否)。どちらにも無いときも null。git の失敗と空の本文は throw する。
 */
export function readUniquePlacement(
  git: GitCommandPort,
  commit: string,
  path: string,
): string | null {
  const placed = readPlacedFile(textGit(git), commit, path);
  return placed.state === "found" ? placed.text : null;
}

function snapshotsFor(
  git: GitCommandPort,
  commits: { mergeBase: string; head: string },
  scope: { paths: readonly string[]; pin: RestructureMovePin | null },
): BaselineSnapshot[] {
  if (scope.paths.length === 0) return [];
  const moves = readProvenMoves(git, commits, scope.pin);
  return scope.paths.map((path) => {
    const base = readFirstPlacement(git, commits.mergeBase, path);
    return {
      path,
      base: base === null ? null : projectBaselineMoves(base, moves),
      head: readBlob(git, commits.head, path),
    };
  });
}

/**
 * merge-base 側の決定台帳と、head 側のポリシー文書の digest。どちらも旧・新の配置から 1 つに決める。
 * 読めない・決められないときは null (fail-close)。
 */
function ledgerEvidence(
  git: GitCommandPort,
  commits: { mergeBase: string; head: string },
  policyPath: string,
): PoLedgerEvidence {
  const read = (commit: string, path: string): string | null => {
    try {
      return readUniquePlacement(git, commit, path);
    } catch {
      return null;
    }
  };
  const policy = read(commits.head, policyPath);
  return {
    ledgerText: read(commits.mergeBase, DECISION_LEDGER_PATH),
    policyHeadDigest: policy === null ? null : sha256Hex(policy),
  };
}

function evaluate(
  args: Args,
  { git, pin = RESTRUCTURE_MOVE_PIN }: PolicyStageADeps,
): PolicyStageAResult {
  validateCommitRef(args.base);
  validateCommitRef(args.head);
  const changes = readDesignProtectionChanges(git, args.base, args.head);
  const headCommit = resolveCommit(git, args.head);
  const mergeBase = resolveMergeBase(git, resolveCommit(git, args.base), headCommit);
  const paths = [
    ...new Set(changes.flatMap((c) => (c.kind === "renamed" ? [c.from, c.path] : [c.path]))),
  ];
  const baselinePaths = paths.filter(isBaselinePath);
  return checkPolicyStageA({
    config: args.config,
    changes,
    prNumber: args.pr,
    ledger: ledgerEvidence(
      git,
      { mergeBase, head: resolveCommit(git, args.prHeadSha) },
      args.config.policyPath,
    ),
    provenance: ledgerProvenancePort,
    baselines: snapshotsFor(git, { mergeBase, head: headCommit }, { paths: baselinePaths, pin }),
  });
}

async function readStatuses(
  status: PolicyStatusPort,
  sha: string,
): Promise<PolicyStatusEntry[] | null> {
  if (status.list === undefined) return null;
  try {
    return await status.list(sha, POLICY_STATUS_CONTEXT);
  } catch {
    return null;
  }
}

/**
 * 同じ exact head の最新の `harness-policy` が success (review の PASS 後の投影) なら、再実行の pending で上書きしない (#2840)。
 * status は投影にすぎず、merge gate は custody の最新 PASS も別に要求する (L6 §7)。後発の FLAG / violation は
 * finalizeReviewPolicy が failure / error を投稿するので最新 state が success でなくなり、通常どおり pending を付け直す。
 * 読めないときは従来どおり pending を投稿する (fail-close)。
 */
function keepsReviewedSuccess(before: PolicyStatusEntry[] | null, result: PolicyStageAResult) {
  return result.state === "pending" && before !== null && before[0]?.state === "success";
}

/**
 * 読んでから投稿するまでの間に review が success を投稿した場合の調停 (#2840)。
 * 投稿後に読み直し、最新が自分の pending で、その直前の窓 (読んだ時点より後の id) に success があれば、
 * その success を再投稿して review の verdict を勝たせる。窓の最新が failure / error なら再投稿しない。
 */
async function reconcileReviewedSuccess(input: {
  status: PolicyStatusPort;
  sha: string;
  before: PolicyStatusEntry[];
  posted: { state: string; description: string };
}): Promise<void> {
  const after = await readStatuses(input.status, input.sha);
  if (after === null) return;
  const baseline = input.before[0]?.id ?? 0;
  const ours = after[0];
  if (
    ours === undefined ||
    ours.id <= baseline ||
    ours.state !== input.posted.state ||
    ours.description !== input.posted.description
  )
    return;
  const raced = after.slice(1).find((entry) => entry.id > baseline);
  if (raced === undefined || raced.state !== "success") return;
  await input.status.post({
    sha: input.sha,
    state: "success",
    description: raced.description,
    context: POLICY_STATUS_CONTEXT,
    targetUrl: raced.targetUrl,
  });
}

/** 0 = 通過 (success / pending)、1 = 違反または実行不能 (fail-close)。 */
export async function runPolicyStageACommand(
  argv: readonly string[],
  deps: PolicyStageADeps,
): Promise<number> {
  const args = parseArgs(argv);
  let result: PolicyStageAResult;
  try {
    result = evaluate(args, deps);
  } catch (error) {
    result = {
      targeted: true,
      state: "failure",
      description: "段 A を実行できない",
      findings: [
        {
          id: "POLICY",
          code: error instanceof GitDiffAdapterError ? error.code : "stage_a_error",
          detail: error instanceof Error ? error.message : String(error),
        },
      ],
    };
  }
  deps.write(
    args.json
      ? JSON.stringify(result, null, 2)
      : `harness-policy (段 A): ${result.state} ${result.description}`,
  );
  if (!args.json)
    for (const finding of result.findings)
      deps.write(`  [${finding.id}] ${finding.code} ${finding.path ?? ""} ${finding.detail}`);
  if (deps.status) {
    const before = await readStatuses(deps.status, args.prHeadSha);
    if (keepsReviewedSuccess(before, result)) {
      deps.write(
        "harness-policy: 同じ head の最新 status が success のため pending に戻さない (#2840)",
      );
      return 0;
    }
    const description = result.description.slice(0, 140);
    try {
      await deps.status.post({
        sha: args.prHeadSha,
        state: result.state,
        description,
        context: POLICY_STATUS_CONTEXT,
      });
    } catch {
      deps.write("harness-policy: status を投稿できない (fail-close)");
      return 1;
    }
    if (result.state === "pending" && before !== null) {
      try {
        await reconcileReviewedSuccess({
          status: deps.status,
          sha: args.prHeadSha,
          before,
          posted: { state: result.state, description },
        });
      } catch {
        deps.write("harness-policy: warning: 調停の再投稿に失敗した (pending のまま)");
      }
    }
  }
  return result.state === "failure" ? 1 : 0;
}
