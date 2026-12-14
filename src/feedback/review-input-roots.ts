import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { GIT_TIMEOUT_MS, isGitTimeout } from "./pr-merge-progress.ts";

/**
 * Review requests/receipts are runtime evidence, not worktree-local source.
 * A linked worktree may receive the request while the merge command runs from
 * another linked worktree, so the gate must inspect every worktree belonging
 * to the same Git common directory. Non-Git fixture roots retain the old
 * single-root behavior.
 */
export function reviewInputRoots(repoRoot: string): string[] {
  // Callers normalize the Git root at the public boundary before loading
  // linked-worktree evidence. Keeping this helper single-purpose prevents a
  // second idempotent root resolution from masquerading as a separate guard.
  const roots = new Map<string, string>();
  const add = (candidate: string): void => {
    if (!existsSync(candidate)) return;
    const resolved = resolve(candidate);
    const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
    if (!roots.has(key)) roots.set(key, resolved);
  };
  add(repoRoot);
  // Vitest uses non-Git temporary roots for isolated fixtures. A real
  // checkout must not silently fall back to a worktree-local evidence set if
  // Git cannot enumerate its linked worktrees.
  if (!existsSync(join(repoRoot, ".git"))) return [...roots.values()];
  try {
    const output = execFileSync("git", ["-C", repoRoot, "worktree", "list", "--porcelain"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
      timeout: GIT_TIMEOUT_MS.local,
    });
    for (const line of String(output).split(/\r?\n/)) {
      if (line.startsWith("worktree ")) add(line.slice("worktree ".length));
    }
  } catch (error) {
    if (isGitTimeout(error)) throw new Error("git_timeout:worktree_list");
    throw new Error("review_input_worktree_enumeration_failed");
  }
  return [...roots.values()].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}
