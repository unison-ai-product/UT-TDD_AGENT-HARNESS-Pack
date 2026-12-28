import { describe, expect, it } from "vitest";
import { importRepoModule } from "./support/repo-layout.ts";

// issue #384 / #2470 (UTV4-AC-037 (b)): 自動 purge と branch reap の純粋判定の Green (Red は #2903)。
// 契約は L7 worktree-lifecycle-test-design.md の CANDIDATE-U-WTLIFE-052(g)/054(b)/060/061/062。
// 副作用 adapter (git / FS / CLI) はここでは扱わない。

const DAY = 24 * 60 * 60 * 1000;
const now = "2026-12-21T12:00:00.000Z";
const movedAt = (days: number) => new Date(Date.parse(now) - days * DAY).toISOString();

interface Evidence {
  trackedDigest: string;
  untrackedDigest: string;
  indexTreeOid: string;
}
interface TrashFacts {
  mergedClean: boolean;
  movedAt: string;
  latestMtime: string | "unreadable";
  lease: { state: "absent" } | { state: "valid"; pidAlive: boolean } | { state: "invalid" };
  stored: Evidence;
  current: Evidence;
  flagsAppearedAfterReap: boolean;
}
type PurgeResult = { allow: true } | { allow: false; reason: string; needsConfirmation?: boolean };
type EvaluateAutoPurge = (facts: TrashFacts, now: string) => PurgeResult;
type DeriveMergedClean = (input: {
  headInOriginMain: boolean;
  statusPorcelain: string;
  lsFilesV: string;
  contentEqualsHead: boolean;
}) => { mergedClean: boolean; dirtyFileCount: number };
type DecideBranchReap = (input: {
  branch: string;
  mergedClean: boolean;
  tipOid: string;
  reReadTipOid: string;
  tipInOriginMain: boolean;
}) => { action: "delete"; args: string[] } | { action: "keep"; reason: string };

async function load<T>(path: string, name: string): Promise<T | undefined> {
  let mod: Record<string, unknown>;
  try {
    mod = (await importRepoModule(path)) as Record<string, unknown>;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ERR_MODULE_NOT_FOUND") {
      return undefined;
    }
    throw error;
  }
  return typeof mod[name] === "function" ? (mod[name] as T) : undefined;
}

const purge = () =>
  load<EvaluateAutoPurge>(
    "src/runtime/worktree-retention/domain/auto-purge.ts",
    "evaluateAutoPurge",
  );
const derive = () =>
  load<DeriveMergedClean>(
    "src/runtime/worktree-retention/domain/auto-purge.ts",
    "deriveMergedClean",
  );
const branchReap = () =>
  load<DecideBranchReap>(
    "src/runtime/worktree-retention/domain/branch-reap.ts",
    "decideBranchReap",
  );

const evidence: Evidence = {
  trackedDigest: "sha256:tracked",
  untrackedDigest: "sha256:untracked",
  indexTreeOid: "a".repeat(40),
};
const cleanFacts = (days: number, extra: Partial<TrashFacts> = {}): TrashFacts => ({
  mergedClean: true,
  movedAt: movedAt(days),
  latestMtime: movedAt(days + 1),
  lease: { state: "absent" },
  stored: evidence,
  current: evidence,
  flagsAppearedAfterReap: false,
  ...extra,
});

describe("issue #384 Red: worktree auto purge and branch reap pure decisions", () => {
  it("CANDIDATE-U-WTLIFE-052 (g) merged_clean false is never auto purged, even after 14+ days", async () => {
    const evaluate = await purge();
    expect(typeof evaluate).toBe("function");
    if (!evaluate) return;
    for (const days of [14, 30, 400]) {
      const result = evaluate(cleanFacts(days, { mergedClean: false }), now);
      expect(result).toEqual({
        allow: false,
        reason: "confirmation_required",
        needsConfirmation: true,
      });
    }
    expect(evaluate(cleanFacts(13.99, { mergedClean: false }), now)).toMatchObject({
      allow: false,
    });
    expect(evaluate(cleanFacts(14.001), now)).toEqual({ allow: true });
    expect(evaluate(cleanFacts(13.9), now)).toEqual({ allow: false, reason: "not_due" });
  });

  it("CANDIDATE-U-WTLIFE-054 (b) merged_clean false branch is kept; (a)(c) delete by update-ref only", async () => {
    const decide = await branchReap();
    expect(typeof decide).toBe("function");
    if (!decide) return;
    const oid = "b".repeat(40);
    const base = { branch: "feature/x", tipOid: oid, reReadTipOid: oid, tipInOriginMain: true };
    expect(decide({ ...base, mergedClean: false })).toMatchObject({ action: "keep" });
    expect(decide({ ...base, mergedClean: true })).toEqual({
      action: "delete",
      args: ["update-ref", "-d", "refs/heads/feature/x", oid],
    });
    expect(decide({ ...base, mergedClean: true, reReadTipOid: "c".repeat(40) })).toMatchObject({
      action: "keep",
    });
    expect(decide({ ...base, mergedClean: true, tipInOriginMain: false })).toMatchObject({
      action: "keep",
    });
  });

  it("CANDIDATE-U-WTLIFE-060 assume-unchanged hidden change makes merged_clean false despite empty status", async () => {
    const derive_ = await derive();
    expect(typeof derive_).toBe("function");
    if (!derive_) return;
    const hidden = derive_({
      headInOriginMain: true,
      contentEqualsHead: true,
      statusPorcelain: "",
      lsFilesV: "H a.txt\nh b.txt\nH c.txt\n",
    });
    expect(hidden).toEqual({ mergedClean: false, dirtyFileCount: 1 });
    expect(
      derive_({
        headInOriginMain: true,
        contentEqualsHead: true,
        statusPorcelain: "",
        lsFilesV: "H a.txt\n",
      }),
    ).toEqual({
      mergedClean: true,
      dirtyFileCount: 0,
    });
    const evaluate = await purge();
    expect(evaluate?.(cleanFacts(15, { mergedClean: hidden.mergedClean }), now)).toMatchObject({
      allow: false,
      needsConfirmation: true,
    });
  });

  it("CANDIDATE-U-WTLIFE-061 skip-worktree (including sparse-like S) makes merged_clean false", async () => {
    const derive_ = await derive();
    expect(typeof derive_).toBe("function");
    if (!derive_) return;
    expect(
      derive_({
        headInOriginMain: true,
        contentEqualsHead: true,
        statusPorcelain: "",
        lsFilesV: "H a.txt\nS sparse/b.txt\n",
      }),
    ).toEqual({ mergedClean: false, dirtyFileCount: 1 });
    expect(
      derive_({
        headInOriginMain: true,
        contentEqualsHead: true,
        statusPorcelain: "",
        lsFilesV: "s both.txt\n",
      }),
    ).toEqual({
      mergedClean: false,
      dirtyFileCount: 1,
    });
    // 未知の tag は安全側 (隠れた変更) に倒す。status が dirty / HEAD 未 merge も偽。
    expect(
      derive_({
        headInOriginMain: true,
        contentEqualsHead: true,
        statusPorcelain: "",
        lsFilesV: "? x.txt\n",
      }),
    ).toMatchObject({
      mergedClean: false,
    });
    expect(
      derive_({
        headInOriginMain: false,
        contentEqualsHead: true,
        statusPorcelain: "",
        lsFilesV: "H a\n",
      }),
    ).toMatchObject({
      mergedClean: false,
    });
    expect(
      derive_({
        headInOriginMain: true,
        contentEqualsHead: true,
        statusPorcelain: " M a\n",
        lsFilesV: "H a\n",
      }),
    ).toMatchObject({
      mergedClean: false,
      dirtyFileCount: 1,
    });
  });

  it("CANDIDATE-U-WTLIFE-062 post-reap changes and mtime forgery are caught by byte re-check", async () => {
    const evaluate = await purge();
    expect(typeof evaluate).toBe("function");
    if (!evaluate) return;
    const control = evaluate(cleanFacts(15), now);
    expect(control).toEqual({ allow: true });
    const changed: Partial<Evidence>[] = [
      { trackedDigest: "sha256:forged" },
      { indexTreeOid: "d".repeat(40) },
      { untrackedDigest: "sha256:new-file" },
      { trackedDigest: "sha256:deleted-file" },
    ];
    for (const patch of changed) {
      // mtime は moved_at 以前に偽装済み (mtime 再検査は通る) でも deny。
      const result = evaluate(cleanFacts(15, { current: { ...evidence, ...patch } }), now);
      expect(result).toEqual({ allow: false, reason: "content_changed", needsConfirmation: true });
    }
    // mtime が moved_at より後、生存 lease、壊れた lease、mtime 不明は削除しない。
    expect(evaluate(cleanFacts(15, { latestMtime: movedAt(14) }), now)).toMatchObject({
      allow: false,
    });
    expect(
      evaluate(cleanFacts(15, { lease: { state: "valid", pidAlive: true } }), now),
    ).toMatchObject({ allow: false });
    expect(evaluate(cleanFacts(15, { lease: { state: "invalid" } }), now)).toMatchObject({
      allow: false,
    });
    expect(evaluate(cleanFacts(15, { latestMtime: "unreadable" }), now)).toMatchObject({
      allow: false,
    });
  });

  it("CANDIDATE-U-WTLIFE-060 byte / index tree / non-ignored set not equal to HEAD (or unobservable) is never merged_clean", async () => {
    const derive_ = await derive();
    if (!derive_) return;
    expect(
      derive_({
        headInOriginMain: true,
        contentEqualsHead: false,
        statusPorcelain: "",
        lsFilesV: "H a.txt\n",
      }),
    ).toEqual({ mergedClean: false, dirtyFileCount: 0 });
  });

  it("CANDIDATE-U-WTLIFE-062 flags appearing after reap are denied although digests and index tree are unchanged", async () => {
    const evaluate = await purge();
    if (!evaluate) return;
    expect(evaluate(cleanFacts(15, { flagsAppearedAfterReap: true }), now)).toEqual({
      allow: false,
      reason: "content_changed",
      needsConfirmation: true,
    });
  });
});
