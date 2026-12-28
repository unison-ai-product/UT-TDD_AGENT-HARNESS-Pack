import { execFileSync as realExecFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recomputeBaselinePreview } from "../src/feedback/baseline-preview.ts";
import { GIT_TIMEOUT_MS } from "../src/shared/git-timeout.ts";

// CANDIDATE-U-RVMG-2373: preview の後始末が timeout しても、確定した判定は変わらない (L6 §6.6 6)。
const injected = vi.hoisted(() => ({ removeTimeouts: [] as unknown[], failRemove: false }));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFileSync: (...args: Parameters<typeof actual.execFileSync>) => {
      const list = Array.isArray(args[1]) ? args[1].map(String) : [];
      if (String(args[0]) === "git" && list.includes("worktree") && list.includes("remove")) {
        injected.removeTimeouts.push((args[2] as { timeout?: unknown } | undefined)?.timeout);
        if (injected.failRemove) {
          throw Object.assign(new Error("spawnSync git ETIMEDOUT"), { code: "ETIMEDOUT" });
        }
      }
      return actual.execFileSync(...args);
    },
  };
});

let sandbox = "";
let work = "";

function git(...args: string[]): string {
  return realExecFileSync("git", ["-C", work, ...args], { encoding: "utf8" }).trim();
}

beforeEach(() => {
  injected.removeTimeouts = [];
  injected.failRemove = false;
  sandbox = realpathSync.native(mkdtempSync(join(tmpdir(), "ut-preview-cleanup-")));
  work = join(sandbox, "work");
  mkdirSync(work);
  git("init", "-q", "-b", "main");
  writeFileSync(join(work, "a.txt"), "a\n");
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "base");
});

afterEach(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

describe("baseline preview の後始末 timeout", () => {
  it("worktree remove は専用の長い timeout で呼ぶ", () => {
    const sha = git("rev-parse", "HEAD");
    recomputeBaselinePreview({ repoRoot: work, pr: 7, mainSha: sha, headSha: sha, gates: [] });
    expect(GIT_TIMEOUT_MS.worktreeRemove).toBeGreaterThan(GIT_TIMEOUT_MS.local);
    expect(injected.removeTimeouts).toEqual([GIT_TIMEOUT_MS.worktreeRemove]);
  });

  it("worktree remove が timeout しても判定は変えず、残りを直接消して記録だけ残す", () => {
    injected.failRemove = true;
    const sha = git("rev-parse", "HEAD");
    const gate = { name: "g", check: () => ({ ok: true, findings: [] }) };
    const result = recomputeBaselinePreview({
      repoRoot: work,
      pr: 8,
      mainSha: sha,
      headSha: sha,
      gates: [gate],
    });
    expect(result.reason).toBeNull();
    expect(result.preview?.gates).toEqual([{ name: "g", ok: true, findings: [] }]);
    expect(result.preview?.cleanup).toBe("failed");
    expect(result.preview?.cleanupReason).toContain("worktree_remove:git_timeout:worktree_remove");
    expect(
      readdirSync(dirname(work)).filter((n) => n.startsWith("ut-tdd-baseline-preview-")),
    ).toEqual([]);
    expect(git("worktree", "list", "--porcelain")).not.toContain("ut-tdd-baseline-preview-");
  });
});
