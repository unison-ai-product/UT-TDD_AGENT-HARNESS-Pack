import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const hooksDir = join(process.cwd(), "dev/scripts", "git-hooks");
const hook = join(hooksDir, "commit-msg");

function runHook(message: string): { status: number | null; stderr: string } {
  const dir = mkdtempSync(join(tmpdir(), "ut-tdd-commit-msg-"));
  try {
    const file = join(dir, "COMMIT_EDITMSG");
    writeFileSync(file, message, "utf8");
    const run = spawnSync("bash", [hook, file], { encoding: "utf8" });
    return { status: run.status, stderr: run.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("CANDIDATE-U-AUTOFIX-031 dev/scripts/git-hooks/commit-msg (Conventional Commits + git 既定 message)", () => {
  it.each([
    "feat: add thing\n",
    "fix(auth): handle token\n",
    "docs!: breaking doc change\n",
    "chore(deps): bump\n\nbody line\n",
    "feat: crlf subject\r\n",
  ])("Conventional Commits の 1 行目 %j を通す", (message) => {
    expect(runHook(message).status).toBe(0);
  });

  it.each([
    "Merge branch 'feature/x' into main\n",
    "Merge remote-tracking branch 'origin/main' into feature/x\n",
    "Merge pull request #2155 from unison-ai-product/fix/x\n",
    'Revert "feat: add thing"\n',
    "fixup! feat: add thing\n",
    "squash! feat: add thing\n",
  ])("git が作る message %j を通す", (message) => {
    expect(runHook(message).status).toBe(0);
  });

  it.each([
    "update stuff\n",
    "Feat: capitalised type\n",
    "feat:no space\n",
    "feat: \n",
    "wip\n",
    "\nfeat: first line empty\n",
    "merge branch lowercase\n",
    "Mergex: nope\n",
  ])("Conventional でも git 生成でもない %j を拒否する", (message) => {
    const run = runHook(message);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("Conventional Commits");
  });

  it("実 git の commit と merge を core.hooksPath 経由で処理する (非 conventional は止め、既定の merge message は通す)", () => {
    const root = mkdtempSync(join(tmpdir(), "ut-tdd-commit-msg-e2e-"));
    const git = (...args: string[]) =>
      spawnSync("git", ["-c", `core.hooksPath=${hooksDir}`, ...args], {
        cwd: root,
        encoding: "utf8",
      });
    try {
      git("init", "-q", "-b", "main");
      git("config", "user.email", "hook-fixture@example.com");
      git("config", "user.name", "hook-fixture");
      git("config", "commit.gpgsign", "false");
      writeFileSync(join(root, "a.txt"), "a\n");
      git("add", "a.txt");
      expect(git("commit", "-q", "-m", "update stuff").status).not.toBe(0);
      expect(git("commit", "-q", "-m", "feat: add a").status).toBe(0);
      git("checkout", "-q", "-b", "side");
      writeFileSync(join(root, "b.txt"), "b\n");
      git("add", "b.txt");
      expect(git("commit", "-q", "-m", "feat: add b").status).toBe(0);
      git("checkout", "-q", "main");
      writeFileSync(join(root, "c.txt"), "c\n");
      git("add", "c.txt");
      expect(git("commit", "-q", "-m", "feat: add c").status).toBe(0);
      const merge = git("merge", "--no-ff", "side");
      expect(merge.status, merge.stderr).toBe(0);
      expect(git("log", "-1", "--format=%s").stdout).toContain("Merge branch 'side'");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
