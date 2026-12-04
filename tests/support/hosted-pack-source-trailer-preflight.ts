import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";

/** Isolated SHA-1 object database for calibrating Git's actual trailer output. */
export function initFixture(root: string): string {
  mkdirSync(root, { recursive: true });
  git(root, ["init", "--quiet", "--object-format=sha1"]);
  return git(root, ["mktree"], Buffer.alloc(0)).toString("utf8").trim();
}

export function git(root: string, args: string[], input?: Buffer): Buffer {
  const result = gitResult(root, args, input);
  if (result.status !== 0)
    throw new Error(`git ${args[0]} failed (${result.status}): ${result.stderr.toString("utf8")}`);
  return result.stdout;
}

export function gitResult(
  root: string,
  args: string[],
  input?: Buffer,
): { status: number; stdout: Buffer; stderr: Buffer } {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")),
  );
  const result = spawnSync("git", ["-C", root, ...args], {
    input,
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...env,
      GIT_AUTHOR_NAME: "Fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.test",
      GIT_COMMITTER_NAME: "Fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.test",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    },
  });
  if (result.error) throw result.error;
  if (result.status === null) throw new Error(`git terminated by signal ${result.signal}`);
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

export function commit(root: string, tree: string, message: string, parent?: string): string {
  return git(
    root,
    ["-c", "commit.gpgsign=false", "commit-tree", tree, ...(parent ? ["-p", parent] : [])],
    Buffer.from(message),
  )
    .toString("utf8")
    .trim();
}

export function trailers(root: string, revision: string): Buffer {
  return git(root, [
    "diff-tree",
    "--no-patch",
    "--always",
    "--root",
    "--format=format:%(trailers:key=Source-Commit,only,separator=%x00)",
    revision,
  ]);
}
