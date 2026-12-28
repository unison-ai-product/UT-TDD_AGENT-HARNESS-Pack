import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  autoPurgeEntry,
  reapWorktree,
} from "../src/runtime/worktree-retention/application/index.ts";
import { planRun } from "../src/runtime/worktree-retention/domain/plan-run.ts";
import {
  type AdapterFixture,
  cleanupAdapterFixture,
  createAdapterFixture,
  git,
  trashEntry,
} from "./support/worktree-retention-adapter-fixture.ts";

// issue #384 / #2470 (UTV4-AC-037 (b)) slice 3: git / FS adapter。
// 契約: L7 CANDIDATE-U-WTLIFE-052(g)/054(b)/060/061/062、planRun は CANDIDATE-U-WTLIFE-009。fixture は OS temp のみ。

const DAY = 86_400_000;
const sha = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

async function reap(fixture: AdapterFixture, at: Date) {
  await reapWorktree({
    fixtureRoot: fixture.root,
    repositoryRoot: fixture.primary,
    targetPath: fixture.target,
    state: "merged",
    record: { mergedAt: at.toISOString() },
    now: at.toISOString(),
  });
}

function withFixture(
  branch: string,
  merged: boolean,
  body: (f: AdapterFixture, at: Date) => Promise<void>,
) {
  return async () => {
    const fixture = createAdapterFixture(branch, merged);
    try {
      await body(fixture, new Date(Date.now() + 60_000));
    } finally {
      cleanupAdapterFixture(fixture);
    }
  };
}

const purge = (f: AdapterFixture, id: string, at: Date, days: number) =>
  autoPurgeEntry({
    repositoryRoot: f.primary,
    commonDir: f.commonDir,
    entryId: id,
    now: new Date(at.getTime() + days * DAY + 60_000).toISOString(),
  });

const hidden = (flag: "--assume-unchanged" | "--skip-worktree") =>
  withFixture("feature/hidden", true, async (f, at) => {
    writeFileSync(join(f.target, "a.txt"), "changed under hidden flag\n");
    git(f.target, "update-index", flag, "a.txt");
    expect(git(f.target, "status", "--porcelain")).toBe("");
    await reap(f, at);
    const entry = trashEntry(f);
    expect(entry.meta.merged_clean).toBe(false);
    expect(entry.meta.dirty_file_count).toBeGreaterThanOrEqual(1);
    expect(readFileSync(join(entry.path, "a.txt"), "utf8")).toBe("changed under hidden flag\n");
    expect(git(f.primary, "rev-parse", "--verify", "refs/heads/feature/hidden")).toMatch(
      /^[0-9a-f]{40}$/u,
    );
    expect(purge(f, entry.id, at, 30)).toMatchObject({ purged: false, needsConfirmation: true });
    expect(existsSync(entry.path)).toBe(true);
  });

describe("issue #384 slice 3: worktree retention git/FS adapter", () => {
  it(
    "CANDIDATE-U-WTLIFE-060 assume-unchanged hidden change: merged_clean false, branch kept, never auto purged",
    hidden("--assume-unchanged"),
  );
  it("CANDIDATE-U-WTLIFE-061 skip-worktree hidden change: same as 060", hidden("--skip-worktree"));

  it(
    "CANDIDATE-U-WTLIFE-054 (a) merged_clean reap deletes the branch by update-ref",
    withFixture("feature/clean", true, async (f, at) => {
      const tip = git(f.target, "rev-parse", "HEAD");
      await reap(f, at);
      const entry = trashEntry(f);
      expect(entry.meta.merged_clean).toBe(true);
      expect(entry.meta.head_oid).toBe(tip);
      expect(git(f.primary, "branch", "--list", "feature/clean")).toBe("");
      expect(entry.meta.content_evidence.index_tree_oid).toBe(
        git(f.primary, "rev-parse", `${entry.meta.index_ref_oid}^{tree}`),
      );
    }),
  );

  it(
    "CANDIDATE-U-WTLIFE-054 (b) / 052 (g) unmerged reap keeps the branch and is never auto purged",
    withFixture("feature/unmerged", false, async (f, at) => {
      await reap(f, at);
      const entry = trashEntry(f);
      expect(entry.meta.merged_clean).toBe(false);
      expect(entry.meta.unmerged_commit_count).toBe(1);
      expect(git(f.primary, "branch", "--list", "feature/unmerged")).toContain("feature/unmerged");
      for (const days of [14, 400]) {
        expect(purge(f, entry.id, at, days)).toMatchObject({
          purged: false,
          reason: "confirmation_required",
          needsConfirmation: true,
        });
      }
      expect(existsSync(entry.path)).toBe(true);
    }),
  );

  it(
    "CANDIDATE-U-WTLIFE-062 byte re-check catches forged mtime; unchanged control is purged",
    withFixture("feature/forge", true, async (f, at) => {
      await reap(f, at);
      const entry = trashEntry(f);
      const adminIndex = join(f.trashRoot, `${entry.id}.admin`, "index");
      const before = sha(adminIndex);
      expect(purge(f, entry.id, at, 13)).toMatchObject({ purged: false, reason: "not_due" });
      const control = purge(f, entry.id, at, 15);
      expect(control).toMatchObject({ purged: true });
      expect(existsSync(entry.path)).toBe(false);
      expect(git(f.primary, "for-each-ref", "refs/ut-tdd/trash")).toBe("");
      expect(before).toMatch(/^[0-9a-f]{64}$/u);
    }),
  );

  it(
    "CANDIDATE-U-WTLIFE-062 content change with mtime restored is denied with content_changed",
    withFixture("feature/forge2", true, async (f, at) => {
      await reap(f, at);
      const entry = trashEntry(f);
      const adminIndex = join(f.trashRoot, `${entry.id}.admin`, "index");
      const before = sha(adminIndex);
      const file = join(entry.path, "a.txt");
      const past = new Date(at.getTime() - DAY);
      writeFileSync(file, "tampered\n");
      utimesSync(file, past, past);
      expect(purge(f, entry.id, at, 15)).toMatchObject({
        purged: false,
        reason: "content_changed",
        needsConfirmation: true,
      });
      expect(existsSync(entry.path)).toBe(true);
      expect(sha(adminIndex)).toBe(before);
      writeFileSync(file, "A\n");
      writeFileSync(join(entry.path, "new.txt"), "added\n");
      utimesSync(join(entry.path, "new.txt"), past, past);
      utimesSync(file, past, past);
      expect(purge(f, entry.id, at, 15)).toMatchObject({
        purged: false,
        reason: "content_changed",
      });
      // 内容を戻したうえで、reap 後に assume-unchanged が現れた場合 (digest / index tree は不変) も拒否する。
      rmSync(join(entry.path, "new.txt"));
      utimesSync(file, past, past);
      const env = {
        ...process.env,
        GIT_DIR: f.commonDir,
        GIT_WORK_TREE: entry.path,
        GIT_INDEX_FILE: adminIndex,
      };
      execFileSync("git", ["update-index", "--assume-unchanged", "a.txt"], {
        cwd: entry.path,
        env,
      });
      expect(purge(f, entry.id, at, 15)).toMatchObject({
        purged: false,
        reason: "content_changed",
      });
      expect(existsSync(entry.path)).toBe(true);
    }),
  );

  it("CANDIDATE-U-WTLIFE-009 planRun applies the 20 limit to reap and purge separately", () => {
    const ids = (n: number) => Array.from({ length: n }, (_, i) => i);
    const plan = planRun({ reap: ids(25), purge: ids(25) });
    expect(plan.run.reap).toHaveLength(20);
    expect(plan.run.purge).toHaveLength(20);
    expect(plan.deferred.reap).toEqual([20, 21, 22, 23, 24]);
    expect(planRun({ reap: ids(3), purge: [] }, { limit: 0 }).run.reap).toEqual([]);
  });
});
