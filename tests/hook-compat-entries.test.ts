import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkGitHooksPath } from "../src/doctor/runtime-surface.ts";

/*
 * 移動の前に設定した core.hooksPath を変えないまま、commit と push で hook が働くこと (Issue #2868)。
 * oracle: dev/docs/test-design/harness/L7-unit/L7-logical-path-roots-test-design.md の CANDIDATE-U-LOGPATH-055。
 */
const OLD = "scripts";
const NEW = ["dev", OLD].join("/");

function git(root: string, ...args: string[]) {
  const identity = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];
  return spawnSync("git", [...identity, "-c", "commit.gpgsign=false", ...args], {
    cwd: root,
    encoding: "utf8",
  });
}

function install(root: string, path: string, from?: string, body?: string): void {
  const target = join(root, path);
  mkdirSync(join(target, ".."), { recursive: true });
  if (from) copyFileSync(join(process.cwd(), from), target);
  else writeFileSync(target, body ?? "");
  chmodSync(target, 0o755);
}

describe("CANDIDATE-U-LOGPATH-055 旧設定のままの commit-msg と pre-push", () => {
  it("不正な message を拒否し、pre-push は移動先の hook へ引数・stdin・終了コードを渡す", () => {
    const base = mkdtempSync(join(tmpdir(), "ut-tdd-hook-entry-"));
    const root = join(base, "work");
    try {
      spawnSync("git", ["init", "-q", "--bare", join(base, "remote.git")]);
      spawnSync("git", ["init", "-q", "-b", "work", root]);
      install(
        root,
        "package.json",
        undefined,
        JSON.stringify({ utTdd: { artifactProfile: "source" } }),
      );
      // 移動前の配置の commit を先に作る (scripts/git-hooks/ に実体の 2 本だけ、dev/scripts は無い)。
      for (const name of ["commit-msg", "pre-push"])
        install(root, `${OLD}/git-hooks/${name}`, `${NEW}/git-hooks/${name}`);
      git(root, "config", "core.hooksPath", `${OLD}/git-hooks`);
      git(root, "add", ".");
      expect(git(root, "commit", "-m", "chore: old layout").status).toBe(0);
      git(root, "branch", "legacy");
      // 移動を取り込んだ状態にする。旧 path の実体は消え、repo が入口を持つときだけ入口が置かれる。
      rmSync(join(root, OLD), { recursive: true });
      for (const name of ["commit-msg", "pre-push"]) {
        const entry = `${OLD}/git-hooks/${name}`;
        if (existsSync(join(process.cwd(), entry))) install(root, entry, entry);
      }
      install(root, `${NEW}/git-hooks/commit-msg`, `${NEW}/git-hooks/commit-msg`);
      // 移動先の pre-push は受け取ったものを記録し、deny があれば拒否する代役にする (検査の本体は別の試験が持つ)。
      install(
        root,
        `${NEW}/git-hooks/pre-push`,
        undefined,
        '#!/usr/bin/env bash\nprintf "%s\\n" "$@" > seen-args\ncat > seen-stdin\n[[ ! -f deny ]]\n',
      );
      const remote = join(base, "remote.git");
      git(root, "remote", "add", "origin", remote);
      git(root, "add", ".");

      const rejected = git(root, "commit", "-m", "update stuff");
      expect(rejected.status).not.toBe(0);
      expect(rejected.stderr).toContain("Conventional Commits");
      expect(git(root, "commit", "-m", "fix: ok").status).toBe(0);
      const head = git(root, "rev-parse", "HEAD").stdout.trim();
      const pushedRef = () =>
        git(remote, "rev-parse", "--verify", "-q", "refs/heads/work").stdout.trim();

      writeFileSync(join(root, "deny"), "");
      expect(git(root, "push", "origin", "work").status).not.toBe(0);
      expect(pushedRef()).toBe("");

      rmSync(join(root, "deny"));
      expect(git(root, "push", "origin", "work").status).toBe(0);
      expect(pushedRef()).toBe(head);
      expect(readFileSync(join(root, "seen-args"), "utf8")).toBe(`origin\n${remote}\n`);
      expect(readFileSync(join(root, "seen-stdin"), "utf8")).toBe(
        `refs/heads/work ${head} refs/heads/work ${"0".repeat(40)}\n`,
      );
      const message = checkGitHooksPath(root).messages[0];
      expect(message).toContain("動きます");
      expect(message).not.toContain("git config");

      // 設定を共有する移動前の配置の worktree でも、同じ値のまま hook が働く。
      const legacy = join(base, "legacy");
      expect(git(root, "worktree", "add", "-q", legacy, "legacy").status).toBe(0);
      expect(existsSync(join(legacy, NEW))).toBe(false);
      const refused = git(legacy, "commit", "--allow-empty", "-m", "update stuff");
      expect(refused.status).not.toBe(0);
      expect(refused.stderr).toContain("Conventional Commits");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
