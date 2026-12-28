import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createGhPrMergePorts, runPrMerge } from "../src/feedback/review-merge-gate.ts";
import { head, now, ports, seedReview } from "./support/review-merge-gate-fixture.ts";

const greenView = {
  headRefOid: head,
  state: "OPEN",
  statusCheckRollup: [{ __typename: "CheckRun", name: "harness-check", conclusion: "SUCCESS" }],
  isDraft: false,
  mergeable: "MERGEABLE",
};

/** 1 回目と 2 回目の `gh pr view` の応答を注入し、本番の reader と gate を通して merge を試みる。 */
function mergeWith(first: object, second: object = first) {
  const root = mkdtempSync(join(tmpdir(), "ut-tdd-mgcons-"));
  const calls: string[][] = [];
  const views = [first, second];
  const exec = ((_command: string, args: string[]) => {
    calls.push(args);
    return args[1] === "view" ? JSON.stringify(views.shift()) : "";
  }) as never;
  const gh = createGhPrMergePorts({ execFileSync: exec });
  try {
    seedReview(root, "PASS");
    const result = runPrMerge({
      repoRoot: root,
      pr: 465,
      now: () => now,
      ports: {
        ...ports(),
        getPullRequest: gh.getPullRequest,
        mergePullRequest: gh.mergePullRequest,
      },
    });
    return { result, calls, merges: calls.filter((args) => args[1] === "merge").length };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("merge gate の draft / 競合の拒否 (L6 merge-gate-consumer §4)", () => {
  it.each([
    ["draft", { isDraft: true }, "draft"],
    ["CONFLICTING", { mergeable: "CONFLICTING" }, "conflicting"],
    ["UNKNOWN", { mergeable: "UNKNOWN" }, "mergeable_unknown"],
  ])("CANDIDATE-U-MGCONS-009: %s は deny し gh pr merge を呼ばない", (_name, over, reason) => {
    const { result, merges } = mergeWith({ ...greenView, ...over });
    expect(result.ok).toBe(false);
    expect(result.reason.split(",")).toContain(reason);
    expect(merges).toBe(0);
  });

  it("CANDIDATE-U-MGCONS-009: 複数の該当は理由を並べ、第二観測の値で判定する", () => {
    const both = mergeWith({ ...greenView, isDraft: true, mergeable: "CONFLICTING" });
    expect(both.result.reason.split(",")).toEqual(expect.arrayContaining(["conflicting", "draft"]));
    const turnedDraft = mergeWith(greenView, { ...greenView, isDraft: true });
    expect(turnedDraft.result.reason.split(",")).toContain("draft");
    expect(turnedDraft.merges).toBe(0);
  });

  it.each([
    ["isDraft 欠落", { isDraft: undefined }],
    ["isDraft が boolean でない", { isDraft: "false" }],
    ["mergeable 欠落", { mergeable: undefined }],
    ["mergeable が null", { mergeable: null }],
    ["mergeable が未知の値", { mergeable: "BLOCKED" }],
  ])("CANDIDATE-U-MGCONS-009: %s は応答不正として deny する", (_name, over) => {
    for (const views of [
      [{ ...greenView, ...over }, greenView],
      [greenView, { ...greenView, ...over }],
    ]) {
      const { result, merges } = mergeWith(views[0], views[1]);
      expect(result.ok).toBe(false);
      expect(result.reason).toContain("gh PR facts invalid");
      expect(merges).toBe(0);
    }
  });

  it("CANDIDATE-U-MGCONS-009: draft でなく MERGEABLE なら理由を足さず merge する", () => {
    const { result, merges, calls } = mergeWith(greenView);
    expect(result).toMatchObject({ ok: true, reason: "merge_ready" });
    expect(merges).toBe(1);
    expect(calls[0]).toContain("headRefOid,state,statusCheckRollup,isDraft,mergeable");
  });
});
