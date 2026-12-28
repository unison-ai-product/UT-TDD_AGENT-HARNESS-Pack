import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

import type { TrashMeta } from "../../src/runtime/worktree-retention/infrastructure/trash-store.ts";

export interface AdapterFixture {
  root: string;
  primary: string;
  target: string;
  commonDir: string;
  trashRoot: string;
}

const IDENTITY = {
  GIT_AUTHOR_NAME: "UT-TDD fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "UT-TDD fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
};

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, ...IDENTITY },
  }).trim();
}

/** OS temp 配下だけに作る。実 worktree には触れない。 */
export function createAdapterFixture(branch: string, merged = true): AdapterFixture {
  const root = resolve(realpathSync.native(mkdtempSync(join(tmpdir(), "ut-tdd-wtret-adapter-"))));
  const primary = join(root, "primary");
  const target = join(root, "target");
  const origin = join(root, "origin.git");
  git(root, "init", "--bare", "--quiet", origin);
  mkdirSync(primary);
  git(primary, "init", "--quiet", "-b", "main");
  git(primary, "config", "user.name", "UT-TDD fixture");
  git(primary, "config", "user.email", "fixture@example.invalid");
  git(primary, "config", "core.autocrlf", "false");
  writeFileSync(join(primary, ".gitignore"), ".ut-tdd/\n");
  writeFileSync(join(primary, "a.txt"), "A\n");
  writeFileSync(join(primary, "b.txt"), "B\n");
  git(primary, "add", "--all");
  git(primary, "commit", "--quiet", "-m", "base");
  git(primary, "remote", "add", "origin", origin);
  git(primary, "push", "--quiet", "--set-upstream", "origin", "main");
  git(primary, "worktree", "add", "--quiet", "-b", branch, target, "HEAD");
  if (!merged) {
    writeFileSync(join(target, "c.txt"), "unmerged\n");
    git(target, "add", "c.txt");
    git(target, "commit", "--quiet", "-m", "unmerged work");
  }
  const commonDir = resolve(primary, git(primary, "rev-parse", "--git-common-dir"));
  return {
    root,
    primary,
    target,
    commonDir,
    trashRoot: join(commonDir, "ut-tdd-trash", "worktrees"),
  };
}

export function trashEntry(fixture: AdapterFixture): { id: string; path: string; meta: TrashMeta } {
  const metaFile = readdirSync(fixture.trashRoot).find((n) => n.endsWith(".meta.json"));
  if (metaFile === undefined) throw new Error("no trash entry");
  const id = metaFile.slice(0, -".meta.json".length);
  return {
    id,
    path: join(fixture.trashRoot, id),
    meta: JSON.parse(readFileSync(join(fixture.trashRoot, metaFile), "utf8")),
  };
}

export function cleanupAdapterFixture(fixture: AdapterFixture): void {
  const temp = resolve(realpathSync.native(tmpdir()));
  const absolute = resolve(fixture.root);
  if (!absolute.startsWith(`${temp}${process.platform === "win32" ? "\\" : "/"}`)) return;
  if (!basename(absolute).startsWith("ut-tdd-wtret-adapter-")) return;
  rmSync(absolute, { recursive: true, force: true });
}
