/**
 * lint adapter 共通の読み取り専用 git 呼び出し (Issue #2191)。
 * `ut-tdd pr merge` の preview gate からも呼ばれるため、全呼び出しに有限の timeout を付ける。
 * timeout は `git_timeout:<step>` の Error で投げて fail-close にし、それ以外の失敗は null を返す。
 */

import { execFileSync } from "node:child_process";
import { GIT_TIMEOUT_MS, isGitTimeout } from "../shared/git-timeout.ts";

export function boundedGit(repoRoot: string, args: readonly string[], step: string): string | null {
  try {
    return execFileSync("git", ["-C", repoRoot, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
      maxBuffer: 64 * 1024 * 1024,
      timeout: GIT_TIMEOUT_MS.local,
    });
  } catch (error) {
    if (isGitTimeout(error)) throw new Error(`git_timeout:${step}`);
    return null;
  }
}
