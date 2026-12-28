/**
 * lint adapter 共通の読み取り専用 git 呼び出し (Issue #2191)。
 * `ut-tdd pr merge` の preview gate からも呼ばれるため、全呼び出しに有限の timeout を付ける。
 * timeout は `git_timeout:<step>` の Error で投げて fail-close にし、それ以外の失敗は null を返す。
 */

import { execFileSync } from "node:child_process";
import { GIT_TIMEOUT_MS, isGitTimeout } from "../shared/git-timeout.ts";
import { pathAtCommit } from "../shared/path-at-commit.ts";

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

/** 失敗を throw にした boundedGit。 */
function requiredGit(repoRoot: string, args: readonly string[], step: string): string {
  const output = boundedGit(repoRoot, args, step);
  if (output === null) throw new Error(`git_failed:${step}`);
  return output;
}

/** `git merge-base HEAD origin/main` の commit id。解決できなければ null。 */
export function mergeBaseCommit(repoRoot: string): string | null {
  return boundedGit(repoRoot, ["merge-base", "HEAD", "origin/main"], "merge_base")?.trim() || null;
}

/**
 * commit にある path の内容と、読んだ path。同じ文書が commit では別の配置にあるとき (再編の PR) は、その path を読む。
 * 文書が無ければ "absent"、git が失敗したか path を 1 つに決められなければ null。
 */
export function fileAtCommit(
  repoRoot: string,
  commit: string,
  path: string,
): { path: string; text: string } | "absent" | null {
  let found: string | null;
  try {
    found = pathAtCommit((args) => requiredGit(repoRoot, args, "ls_tree"), commit, path);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("git_timeout:")) throw error;
    return null;
  }
  if (found === null) return "absent";
  const text = boundedGit(repoRoot, ["show", `${commit}:${found}`], "show");
  return text === null ? null : { path: found, text };
}

/** fileAtCommit の内容だけを返す。 */
export function showAtCommit(
  repoRoot: string,
  commit: string,
  path: string,
): string | "absent" | null {
  const file = fileAtCommit(repoRoot, commit, path);
  return file === null || file === "absent" ? file : file.text;
}
