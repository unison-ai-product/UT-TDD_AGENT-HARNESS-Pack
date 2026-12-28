import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  collectWorktreeTopology,
  type GitCommand,
  type GitCommandResult,
  type GitCommandRunner,
} from "../src/runtime/worktree-topology-collector.ts";
import { gitTextTrimmedWindowsHidden as git } from "./support/git.ts";
import { heavyAfterEach } from "./support/hook-bounds.ts";
import { removeTestTree } from "./support/temp-tree.ts";

const roots: string[] = [];
const MISSING_OID = "1234567890abcdef1234567890abcdef12345678";

heavyAfterEach("teardown", () => {
  for (const root of roots.splice(0)) removeTestTree(root);
});

function realGit(command: GitCommand): GitCommandResult {
  const result = spawnSync("git", ["-C", command.cwd, ...command.args], {
    encoding: "utf8",
    windowsHide: true,
  });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

/** ancestor を n 本、非 ancestor (どの ref からも不達) を 1 本持つ repo。 */
function fixture(ancestors: number): { root: string; unreachable: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ut-tdd-wttopo-batch-")));
  roots.push(root);
  git(root, ["init", "-b", "main"]);
  git(root, ["config", "user.email", "batch@example.invalid"]);
  git(root, ["config", "user.name", "Batch"]);
  writeFileSync(join(root, "a.txt"), "a\n");
  git(root, ["add", "a.txt"]);
  git(root, ["commit", "-m", "root"]);
  for (let index = 0; index < ancestors; index += 1) {
    git(root, ["worktree", "add", "--detach", join(root, `anc-${index}`), "HEAD"]);
  }
  const unreachable = join(root, "orphan");
  git(root, ["worktree", "add", "--detach", unreachable, "HEAD"]);
  writeFileSync(join(unreachable, "o.txt"), "o\n");
  git(unreachable, ["add", "o.txt"]);
  git(unreachable, ["commit", "-m", "orphan"]);
  return { root, unreachable };
}

/** 従来の逐次判定へ強制的に戻す runner (rev-list を失敗させる)。 */
function legacyRunner(log: string[]): GitCommandRunner {
  return (command) => {
    log.push(command.args[0] ?? "");
    if (command.args[0] === "rev-list") return { status: 128, stdout: "", stderr: "" };
    return realGit(command);
  };
}

/** 存在しない HEAD の detached worktree を porcelain に足す。dir は実在させる。 */
function withMissingHead(inner: GitCommandRunner, root: string): GitCommandRunner {
  return (command) => {
    const result = inner(command);
    if (command.args[0] === "worktree" && command.args[1] === "list") {
      return {
        ...result,
        stdout: `${result.stdout}worktree ${root}/anc-0\nHEAD ${MISSING_OID}\ndetached\n\n`,
      };
    }
    return result;
  };
}

function countingRunner(log: string[]): GitCommandRunner {
  return (command) => {
    log.push(command.args[0] ?? "");
    return realGit(command);
  };
}

function deleteParentObject(root: string, worktree: string): void {
  writeFileSync(join(worktree, "p.txt"), "p\n");
  git(worktree, ["add", "p.txt"]);
  git(worktree, ["commit", "-m", "child"]);
  const parent = git(worktree, ["rev-parse", "HEAD~1"]);
  rmSync(join(root, ".git", "objects", parent.slice(0, 2), parent.slice(2)), { force: true });
}

describe("worktree topology: batched detached reachability (Issue #384)", () => {
  it("U-WTTOPO-012: 一括判定の結果が逐次判定 (旧) と一致する (ancestor / 非 ancestor)", () => {
    const { root } = fixture(2);
    const legacyLog: string[] = [];
    const batchLog: string[] = [];
    const legacy = collectWorktreeTopology({ repoRoot: root, runGit: legacyRunner(legacyLog) });
    const batched = collectWorktreeTopology({ repoRoot: root, runGit: countingRunner(batchLog) });
    expect(batched).toEqual(legacy);
    const retained = batched.facts.filter((fact) => !fact.branch && !fact.isMain);
    expect(retained.map((fact) => fact.detachedRetained).sort()).toEqual([false, true, true]);
    expect(batchLog.filter((name) => name === "merge-base")).toHaveLength(0);
  });

  it("U-WTTOPO-017: 欠損 object の HEAD は旧判定と同じく unavailable で、到達可能にしない", () => {
    const { root } = fixture(1);
    const legacy = collectWorktreeTopology({
      repoRoot: root,
      runGit: withMissingHead(legacyRunner([]), root),
    });
    const batched = collectWorktreeTopology({
      repoRoot: root,
      runGit: withMissingHead(countingRunner([]), root),
    });
    expect(batched).toEqual(legacy);
    expect(batched.observations).toContainEqual(
      expect.objectContaining({ kind: "reachability_unavailable", evidenceCode: "command_failed" }),
    );
    expect(
      batched.facts.some((fact) => fact.headOid === MISSING_OID && fact.detachedRetained),
    ).toBe(false);
  });

  it("U-WTTOPO-012: 起動回数は detached の本数 N に比例しない (旧は N x ref 数)", () => {
    const counts: number[] = [];
    for (const ancestors of [1, 5]) {
      const { root } = fixture(ancestors);
      const log: string[] = [];
      collectWorktreeTopology({ repoRoot: root, runGit: countingRunner(log) });
      counts.push(log.filter((name) => name === "merge-base" || name === "rev-list").length);
    }
    expect(counts[0]).toBe(counts[1]);
    expect(counts[1]).toBeLessThanOrEqual(2);
  });

  it("U-WTTOPO-017: 祖先 commit の object が欠損した不達 HEAD は旧判定と同じく unavailable (settled unreachable にしない)", () => {
    const { root, unreachable } = fixture(1);
    deleteParentObject(root, unreachable);
    const legacy = collectWorktreeTopology({ repoRoot: root, runGit: legacyRunner([]) });
    const batched = collectWorktreeTopology({ repoRoot: root, runGit: countingRunner([]) });
    expect(batched).toEqual(legacy);
    expect(batched.observations).toContainEqual(
      expect.objectContaining({ kind: "reachability_unavailable", evidenceCode: "command_failed" }),
    );
  });
});
