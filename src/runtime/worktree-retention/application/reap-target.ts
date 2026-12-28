/** reapWorktree の対象検証 (L6 §9 reapWorktree: realpath・直下・primary でない・同じ common dir)。 */
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { gitLine, gitRaw } from "../infrastructure/git-exec.ts";

export class ReapError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.reason = reason;
    this.name = "ReapError";
  }
}

export interface ValidatedTarget {
  readonly target: string;
  readonly primary: string;
  readonly commonDir: string;
  readonly name: string;
  readonly adminDir: string;
  readonly branch: string | null;
}

const key = (path: string): string => {
  const normal = resolve(path).replaceAll("\\", "/").replace(/\/+$/u, "");
  return process.platform === "win32" ? normal.toLowerCase() : normal;
};

const real = (path: string): string => resolve(realpathSync.native(path));

function commonDirOf(cwd: string): string {
  const raw = gitLine(["rev-parse", "--git-common-dir"], { cwd });
  return real(isAbsolute(raw) ? raw : resolve(cwd, raw));
}

function listedWorktrees(primary: string): string[] {
  const out = gitLine(["worktree", "list", "--porcelain"], { cwd: primary });
  const paths: string[] = [];
  for (const line of out.split(/\r?\n/u)) {
    if (!line.startsWith("worktree ")) continue;
    try {
      paths.push(key(real(line.slice("worktree ".length))));
    } catch {
      paths.push(key(line.slice("worktree ".length)));
    }
  }
  return paths;
}

function adminDirOf(target: string, commonDir: string): string {
  const gitFile = readFileSync(join(target, ".git"), "utf8").trim();
  const match = /^gitdir:\s*(.+)$/u.exec(gitFile);
  if (!match?.[1]) throw new ReapError("protected_target");
  const admin = real(resolve(target, match[1]));
  if (key(dirname(admin)) !== key(join(commonDir, "worktrees"))) {
    throw new ReapError("protected_target");
  }
  return admin;
}

export function validateTarget(input: {
  readonly fixtureRoot: string;
  readonly repositoryRoot: string;
  readonly targetPath: string;
}): ValidatedTarget {
  let root: string;
  let primary: string;
  let target: string;
  try {
    root = real(input.fixtureRoot);
    primary = real(input.repositoryRoot);
    const stat = lstatSync(input.targetPath);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new ReapError("protected_target");
    target = real(input.targetPath);
  } catch (error) {
    if (error instanceof ReapError) throw error;
    throw new ReapError("protected_target");
  }
  const name = basename(target);
  if (key(dirname(target)) !== key(root) || key(target) === key(primary)) {
    throw new ReapError("protected_target");
  }
  if (name.toLowerCase().startsWith("ut-review-")) throw new ReapError("protected_target");

  const commonDir = commonDirOf(primary);
  const gitDir = real(resolve(primary, gitLine(["rev-parse", "--git-dir"], { cwd: primary })));
  const listed = listedWorktrees(primary);
  if (
    key(gitDir) !== key(commonDir) || // repositoryRoot は primary checkout でなければならない
    !listed.includes(key(target)) ||
    listed[0] === key(target) ||
    key(commonDirOf(target)) !== key(commonDir)
  ) {
    throw new ReapError("protected_target");
  }
  const symbolic = gitRaw(["symbolic-ref", "--short", "-q", "HEAD"], { cwd: target });
  const branchRaw = symbolic.status === 0 ? symbolic.stdout.trim() : "";
  return {
    target,
    primary,
    commonDir,
    name,
    adminDir: adminDirOf(target, commonDir),
    branch: branchRaw === "" ? null : branchRaw,
  };
}
