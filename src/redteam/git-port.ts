// RepoGatePort の実体 (git と作業 tree)。純粋な判定は repo-gate.ts にある。
// git の起動は承認済みの SystemGitCommandPort 経由に限る (直接 spawn しない)。
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type GitCommandPort, SystemGitCommandPort } from "../github/git-diff.ts";
import { pathAtCommit } from "../shared/path-at-commit.ts";
import type { RepoGatePort } from "./repo-gate.ts";

const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
const lines = (text: string): string[] => text.split(/\r?\n/).filter((l) => l.length > 0);

export function createGitRepoGatePort(
  cwd: string,
  port: GitCommandPort = new SystemGitCommandPort(cwd),
): RepoGatePort {
  const git = (args: string[]): string => decode(port.run(args));
  const ok = (args: string[]): boolean => {
    try {
      git(args);
      return true;
    } catch {
      return false;
    }
  };
  return {
    diffNames(from, to) {
      const base = git(["merge-base", from, to]).trim();
      return lines(git(["diff", "--name-only", `${base}..${to}`]));
    },
    commitExists: (ref) => ok(["cat-file", "-e", `${ref}^{commit}`]),
    showAtRef(ref, path) {
      git(["rev-parse", "--verify", `${ref}^{commit}`]);
      const found = pathAtCommit((args) => git([...args]), ref, path);
      return found === null ? undefined : git(["show", `${ref}:${found}`]);
    },
    listAtRef(ref, path) {
      git(["rev-parse", "--verify", `${ref}^{commit}`]);
      if (!ok(["cat-file", "-e", `${ref}:${path}`])) return undefined;
      return lines(git(["ls-tree", "--name-only", `${ref}:${path}`]));
    },
    readWorking: (path) =>
      existsSync(join(cwd, path)) ? readFileSync(join(cwd, path), "utf8") : undefined,
    listDir: (path) => (existsSync(join(cwd, path)) ? readdirSync(join(cwd, path)) : []),
  };
}

/** `origin/<base>` を優先して base の ref を解決する。解決できなければ元の名前を返す (後段が fail-close)。 */
export function resolveBaseRef(
  baseRef: string,
  cwd: string,
  port: GitCommandPort = new SystemGitCommandPort(cwd),
): string {
  const candidates = baseRef.startsWith("origin/") ? [baseRef] : [`origin/${baseRef}`, baseRef];
  for (const ref of candidates) {
    try {
      port.run(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
      return ref;
    } catch {
      // 次の候補を試す。
    }
  }
  return baseRef;
}
