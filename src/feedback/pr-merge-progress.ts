/**
 * `ut-tdd pr merge` の git 呼び出しの時間上限と、段階ごとの進捗出力 (Issue #2191)。
 * 超過は `git_timeout:<step>` に正規化し、呼び出し側が fail-close の reason へ載せる。
 */

export { GIT_TIMEOUT_MS, isGitTimeout, rethrowGitTimeout } from "../shared/git-timeout.ts";

export type MergeProgressStage =
  | "facts"
  | "review-inputs"
  | "fetch"
  | "baseline"
  | "preview-checkout"
  | "gate-check"
  | "merge"
  | "post-merge";

/** 段階の開始を stderr へ 1 行出す。診断の失敗は判定を変えない。 */
export function emitMergeProgress(stage: MergeProgressStage, detail?: string): void {
  try {
    process.stderr.write(`pr merge: [${stage}]${detail ? ` ${detail}` : ""}\n`);
  } catch {
    // Diagnostics must not change the gate decision.
  }
}
