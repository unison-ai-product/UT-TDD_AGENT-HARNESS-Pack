/**
 * Harness Policy Guard 段 B の review lane 側の配線 (issue #2556)。
 * 契約: dev/docs/design/harness/L6-function-design/harness-policy-guard.md §6。
 * oracle: CANDIDATE-U-HPG-011〜017 / 025。
 *
 * 別の request も verdict も作らない。既存の review の task に節を足し、verdict を記録した後に、
 * その exact head へ `harness-policy` status を投稿する (既存の gh 認証だけ。新しい認証は足さない)。
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { readPolicyCustody } from "../feedback/policy-gate-facts.ts";
import { isHarnessSourceCheckout } from "../git/harness-source-checkout.ts";
import {
  RESTRUCTURE_MOVE_PIN,
  readDesignProtectionChanges,
  resolveMergeBase,
} from "../github/design-protection.ts";
import type { RestructureMovePin } from "../github/design-protection-restructure-move.ts";
import { GH_COMMAND_TIMEOUT_MS, ghCommandEnv } from "../github/gh-command.ts";
import {
  type GitCommandPort,
  GitDiffAdapterError,
  resolveCommit,
  SystemGitCommandPort,
  validateCommitRef,
} from "../github/git-diff.ts";
import type { PolicyGuardConfig } from "../github/policy-guard.ts";
import { isPolicyDocument, isPolicyTargetPath } from "../github/policy-guard.ts";
import {
  DEFAULT_POLICY_GUARD_CONFIG,
  POLICY_STATUS_CONTEXT,
  readUniquePlacement,
  textGit,
} from "../github/policy-guard-cli.ts";
import { readProvenMoves } from "../github/policy-guard-moves.ts";
import {
  buildLedgerRowSection,
  DECISION_LEDGER_PATH,
  sha256Hex,
} from "../github/policy-guard-provenance.ts";
import {
  buildPolicyReviewSection,
  type ChangedPolicyText,
  extractPolicyJudgement,
  isTargetedChange,
  latestPolicyOutcome,
  type PolicyCustodyRecord,
  parsePolicyIds,
  policyStatusUpdate,
} from "../github/policy-guard-review.ts";
import { readBlobAtCommit } from "../shared/path-at-commit.ts";

/** 段 A と同じ base。新しい option を足さない。 */
export const REVIEW_POLICY_BASE_REF = "origin/main";

export interface ReviewPolicyContext {
  config: PolicyGuardConfig;
  policyIds: string[];
  section: string;
  pr: number;
  headSha: string;
  /** custody 記録 (未解消の保留の確認) を読む repo の root。 */
  repoRoot: string;
}

export type ReviewPolicyPreparation =
  | { kind: "not_targeted" }
  | { kind: "section"; context: ReviewPolicyContext }
  | { kind: "unavailable"; reason: string };

function readBlob(git: GitCommandPort, commit: string, path: string): string | null {
  return readBlobAtCommit(textGit(git), commit, path);
}

/** ポリシー文書を変更する PR だけ、段 A が採用する台帳の行を request に足す (L6 §12)。 */
function ledgerRowSections(input: {
  git: GitCommandPort;
  commits: { mergeBase: string; head: string };
  pr: number;
  paths: readonly string[];
  config: PolicyGuardConfig;
}): string[] {
  const { git, commits, pr, paths, config } = input;
  if (!paths.some((path) => isPolicyDocument(path, config))) return [];
  const policy = readUniquePlacement(git, commits.head, config.policyPath);
  return [
    buildLedgerRowSection(
      {
        ledgerText: readUniquePlacement(git, commits.mergeBase, DECISION_LEDGER_PATH),
        policyHeadDigest: policy === null ? null : sha256Hex(policy),
      },
      {
        prNumber: pr,
        policyPath: config.policyPath,
        paths: [...new Set(paths)].filter((p) => isPolicyTargetPath(p, config)),
      },
      config.idPrefix,
    ),
  ];
}

/** 2 つの blob の変わった行をすべて返す。hunk の見出しに git が付ける、変わらない行の引用は落とす。 */
function changedLines(git: GitCommandPort, before: string, after: string): string {
  const diff = new TextDecoder("utf-8", { fatal: true }).decode(
    git.run([
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "--text",
      "-U0",
      before,
      after,
    ]),
  );
  const start = diff.search(/^@@ /mu);
  return start < 0
    ? ""
    : diff
        .slice(start)
        .replace(/^(@@ [^@]* @@).*$/gmu, "$1")
        .replace(/\n$/u, "");
}

/** 変更後の全文。移動が証明できた path は、旧 path と変わった行だけにする。ポリシー文書は常に全文 (L6 §6)。 */
function readChangedTexts(
  git: GitCommandPort,
  commits: { mergeBase: string; head: string },
  scope: { paths: readonly string[]; config: PolicyGuardConfig; pin: RestructureMovePin | null },
): ChangedPolicyText[] {
  const { config } = scope;
  const origins = new Map(
    [...readProvenMoves(git, commits, scope.pin)].map(([from, to]) => [to, from]),
  );
  return [...scope.paths].sort().flatMap((path): ChangedPolicyText[] => {
    if (!isPolicyTargetPath(path, config)) return [];
    const from = isPolicyDocument(path, config) ? undefined : origins.get(path);
    if (from !== undefined) {
      const diff = changedLines(git, `${commits.mergeBase}:${from}`, `${commits.head}:${path}`);
      return [{ path, from, diff }];
    }
    const text = readBlob(git, commits.head, path);
    return text === null ? [] : [{ path, text }];
  });
}

/** 対象の PR だけ、request に足す節と判定の文脈を作る。対象外は何も足さない。 */
export function prepareReviewPolicy(input: {
  git: GitCommandPort;
  pr: number;
  head: string;
  baseRef?: string;
  config?: PolicyGuardConfig;
  repoRoot?: string;
  /** 省略時は実行中の code の pin。null は全件を全文にする。 */
  pin?: RestructureMovePin | null;
}): ReviewPolicyPreparation {
  const config = input.config ?? DEFAULT_POLICY_GUARD_CONFIG;
  try {
    const baseRef = input.baseRef ?? REVIEW_POLICY_BASE_REF;
    validateCommitRef(input.head);
    const changes = readDesignProtectionChanges(input.git, baseRef, input.head);
    const paths = [...new Set(changes.map((change) => change.path))];
    const all = changes.flatMap((change) =>
      change.kind === "renamed" ? [change.from, change.path] : [change.path],
    );
    if (!isTargetedChange(all, config)) return { kind: "not_targeted" };
    const headCommit = resolveCommit(input.git, input.head);
    const mergeBase = resolveMergeBase(input.git, resolveCommit(input.git, baseRef), headCommit);
    // PR 自身が変えたポリシー文書で自分を判定させないため、ポリシー文書は merge-base の版を読む。
    const policyText = readUniquePlacement(input.git, mergeBase, config.policyPath);
    if (policyText === null) return { kind: "unavailable", reason: "policy_document_unreadable" };
    const { pin = RESTRUCTURE_MOVE_PIN } = input;
    const changedTexts = readChangedTexts(
      input.git,
      { mergeBase, head: headCommit },
      { paths, config, pin },
    );
    return {
      kind: "section",
      context: {
        config,
        policyIds: parsePolicyIds(policyText, config),
        section: [
          buildPolicyReviewSection(config, policyText, changedTexts),
          ...ledgerRowSections({
            git: input.git,
            commits: { mergeBase, head: headCommit },
            pr: input.pr,
            paths: all,
            config,
          }),
        ].join("\n\n"),
        pr: input.pr,
        headSha: input.head,
        repoRoot: input.repoRoot ?? ".",
      },
    };
  } catch (error) {
    const code = error instanceof GitDiffAdapterError ? error.code : "policy_section_error";
    return { kind: "unavailable", reason: code };
  }
}

export interface ReviewPolicyPorts {
  postStatus(input: { sha: string; state: string; description: string }): void;
  /** 違反のとき HP id と引用を PR に残す。PR は close しない。 */
  commentPr(pr: number, comment: string): void;
}

export function createGhReviewPolicyPorts(): ReviewPolicyPorts {
  return {
    postStatus: ({ sha, state, description }) => {
      execFileSync(
        "gh",
        [
          "api",
          "--method",
          "POST",
          `repos/{owner}/{repo}/statuses/${sha}`,
          "-f",
          `state=${state}`,
          "-f",
          `context=${POLICY_STATUS_CONTEXT}`,
          "-f",
          `description=${description}`,
        ],
        {
          encoding: "utf8",
          timeout: GH_COMMAND_TIMEOUT_MS,
          env: ghCommandEnv(process.env),
        },
      );
    },
    commentPr: (pr, comment) => {
      execFileSync("gh", ["pr", "comment", String(pr), "--body", comment], {
        encoding: "utf8",
        timeout: GH_COMMAND_TIMEOUT_MS,
        env: ghCommandEnv(process.env),
      });
    },
  };
}

export type ReviewPolicyFinalResult = {
  state: "success" | "failure" | "error";
  /** merge を保留している (PR は開いたまま)。 */
  held: boolean;
  posted: boolean;
  nonBlocking: string[];
};

function readCustodyOrNull(context: ReviewPolicyContext): PolicyCustodyRecord[] | null {
  try {
    return readPolicyCustody(context.repoRoot, context.pr, context.headSha);
  } catch {
    return null;
  }
}

/**
 * verdict を記録した後に、その exact head へ status を投稿する。違反は failure と PR コメントで merge を保留し、
 * PR は close しない。success への更新は、現在の PR・exact head の最新の custody 記録が入場済み reviewer の `POLICY: PASS` のときだけ (L6 §6)。
 */
export function finalizeReviewPolicy(input: {
  context: ReviewPolicyContext;
  verdictFile: string;
  ports: ReviewPolicyPorts;
  /** 同じ head の custody 記録 (現在の verdict を含む)。省略時は repoRoot から読む。 */
  custody?: readonly PolicyCustodyRecord[];
}): ReviewPolicyFinalResult {
  const { context, ports } = input;
  let text = "";
  try {
    text = readFileSync(input.verdictFile, "utf8");
  } catch {
    text = "";
  }
  let update = policyStatusUpdate(
    extractPolicyJudgement(text, context.config, context.policyIds),
    text,
  );
  if (update.state === "success") {
    const custody = input.custody ?? readCustodyOrNull(context);
    if (custody === null) {
      update = { ...update, state: "error", description: "custody を読めない (review をやり直す)" };
    } else {
      const latest = latestPolicyOutcome({
        config: context.config,
        policyIds: context.policyIds,
        headSha: context.headSha,
        custody,
      });
      // 最新の custody 記録が PASS でなければ success にしない (古い PASS に戻らない)。
      if (latest !== "pass")
        update = {
          ...update,
          state: latest === "violation" ? "failure" : "error",
          description: "最新の custody 記録が POLICY: PASS ではない",
        };
    }
  }
  let posted = false;
  try {
    ports.postStatus({
      sha: context.headSha,
      state: update.state,
      description: update.description,
    });
    posted = true;
  } catch {
    process.stderr.write("harness-policy: status を投稿できない (fail-close)\n");
  }
  if (update.holdComment !== undefined) {
    try {
      ports.commentPr(context.pr, update.holdComment);
    } catch {
      process.stderr.write("harness-policy: PR にコメントできない\n");
    }
  }
  return {
    state: update.state,
    held: update.state === "failure",
    posted,
    nonBlocking: update.nonBlocking,
  };
}

/** 開発元の review request の PR だけ節を用意する (導入先は対象外、L6 §4)。足せないときは stderr に出す (verdict に POLICY 行が無ければ merge gate が拒否する)。 */
export function reviewPolicyForCli(
  repoRoot: string,
  request: { pr: number; exactHead: string } | undefined,
  reviewLane: unknown,
): ReviewPolicyContext | undefined {
  if (!request || !reviewLane || !isHarnessSourceCheckout(repoRoot)) return undefined;
  const prepared = prepareReviewPolicy({
    git: new SystemGitCommandPort(repoRoot),
    pr: request.pr,
    head: request.exactHead,
    repoRoot,
  });
  if (prepared.kind === "section") return prepared.context;
  if (prepared.kind === "unavailable")
    process.stderr.write(`harness-policy: review request に節を足せない (${prepared.reason})\n`);
  return undefined;
}
