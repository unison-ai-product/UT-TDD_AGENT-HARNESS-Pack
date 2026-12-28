import { spawnSync } from "node:child_process";

export interface GitOptions {
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly input?: string;
}

export interface GitResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

const MAX_BUFFER = 256 * 1024 * 1024;

export function gitRaw(args: readonly string[], options: GitOptions): GitResult {
  const result = spawnSync("git", ["-c", "core.quotepath=off", ...args], {
    cwd: options.cwd,
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: MAX_BUFFER,
    input: options.input,
    env: { ...process.env, ...options.env },
  });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** 成功 (exit 0) の stdout をそのまま返す (trim しない)。失敗は例外。 */
export function git(args: readonly string[], options: GitOptions): string {
  const result = gitRaw(args, options);
  if (result.status !== 0) {
    throw new Error(`git ${args[0] ?? ""} failed (${result.status}): ${result.stderr.trim()}`);
  }
  return result.stdout;
}

export function gitLine(args: readonly string[], options: GitOptions): string {
  return git(args, options).trim();
}

/** exit 0 → true、exit 1 → false、それ以外 (観測不能) は例外にして安全側へ倒す。 */
export function gitTest(args: readonly string[], options: GitOptions): boolean {
  const result = gitRaw(args, options);
  if (result.status === 0) return true;
  if (result.status === 1) return false;
  throw new Error(`git ${args[0] ?? ""} unobservable (${result.status}): ${result.stderr.trim()}`);
}

export const FIXTURE_IDENTITY: Readonly<Record<string, string>> = {
  GIT_AUTHOR_NAME: "ut-tdd worktree-retention",
  GIT_AUTHOR_EMAIL: "worktree-retention@ut-tdd.invalid",
  GIT_COMMITTER_NAME: "ut-tdd worktree-retention",
  GIT_COMMITTER_EMAIL: "worktree-retention@ut-tdd.invalid",
};
