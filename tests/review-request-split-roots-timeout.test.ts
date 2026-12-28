/**
 * #421 / UTV4-AC-010: worktree 列挙の timeout は例外で伝播させず、typed reason で fail-close する。
 * 列挙失敗 (timeout 以外) は dev/tests/review-request-split-guard.test.ts の
 * CANDIDATE-U-RVSPLIT-010 が実 git で検証する。
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("../src/feedback/review-input-roots.ts", () => ({
  reviewInputRoots: () => {
    throw new Error("git_timeout:worktree_list");
  },
}));

import { findSplitReviewRequest } from "../src/feedback/review-request-split.ts";

describe("review request split: worktree 列挙の timeout", () => {
  it("CANDIDATE-U-RVSPLIT-010 UTV4-AC-010 (a) fail-close: git_timeout:worktree_list は review_request_split_roots_failed で拒否する", () => {
    expect(
      findSplitReviewRequest({
        repoRoot: process.cwd(),
        request: { memoryId: "review:410:x", pr: 410, exactHead: "a".repeat(40) },
      }),
    ).toEqual({
      ok: false,
      reason: "review_request_split_roots_failed:git_timeout:worktree_list",
    });
  });
});
