import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { cleanupPreviewWorktree } from "../src/feedback/baseline-preview.ts";

// #661 / L7 U-RVMG-052: リンクを外せない場合は破壊的削除だけ止め、prune は試みる。
const created: string[] = [];
afterEach(() => {
  for (const d of created.splice(0)) rmSync(d, { recursive: true, force: true });
});
const git = (cwd: string, args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });

describe("cleanupPreviewWorktree: link_detach failure", () => {
  it("U-RVMG-052-detach 削除せず prune は実行し、link_detach を記録する", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "ut-bpc-")));
    created.push(root);
    const repo = join(root, "repo");
    git(root, ["init", "-q", repo]);
    writeFileSync(join(repo, "a"), "a");
    git(repo, ["add", "a"]);
    git(repo, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "i"]);
    const preview = join(root, "preview");
    const stale = join(root, "stale");
    git(repo, ["worktree", "add", "-q", "--detach", preview]);
    git(repo, ["worktree", "add", "-q", "--detach", stale]);
    rmSync(stale, { recursive: true, force: true }); // prune 対象の残骸
    const failures = cleanupPreviewWorktree(repo, preview, {
      initiallyRegistered: true,
      detach: () => {
        throw new Error("boom");
      },
    });
    expect(failures.some((f) => f.startsWith("link_detach:"))).toBe(true);
    expect(failures.some((f) => f.startsWith("worktree_remove:"))).toBe(false);
    expect(existsSync(preview)).toBe(true); // 破壊的削除は止まる
    const list = git(repo, ["worktree", "list", "--porcelain"]);
    expect(list).not.toContain("stale"); // prune は走った
    expect(list).toContain("preview");
  });
});
