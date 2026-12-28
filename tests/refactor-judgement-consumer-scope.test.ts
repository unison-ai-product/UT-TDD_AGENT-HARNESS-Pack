import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runPrMerge } from "../src/feedback/review-merge-gate.ts";
import { now, refactorPorts, seedRefactorReview } from "./support/review-merge-gate-fixture.ts";

describe("refactor judgement consumer scope", () => {
  it("CANDIDATE-U-REFACTORGATE-079: consumer skips source changes with an old receipt", () => {
    const root = mkdtempSync(join(tmpdir(), "ut-tdd-rvmg-refactor-consumer-"));
    let changesCalls = 0;
    let merges = 0;
    try {
      seedRefactorReview(root, { sourceCheckout: false });
      const result = runPrMerge({
        repoRoot: root,
        pr: 465,
        now: () => now,
        ports: refactorPorts({
          changes: () => {
            changesCalls++;
            return [{ kind: "modified", path: "src/a.ts" }];
          },
          merge: () => merges++,
        }),
      });
      expect(result).toMatchObject({ ok: true, decision: "merge", reason: "merge_ready" });
      expect(changesCalls).toBe(0);
      expect(merges).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("CANDIDATE-U-REFACTORGATE-080: consumer skips unavailable changes before reading them", () => {
    const root = mkdtempSync(join(tmpdir(), "ut-tdd-rvmg-refactor-consumer-unavailable-"));
    let changesCalls = 0;
    let merges = 0;
    try {
      seedRefactorReview(root, { sourceCheckout: false });
      const result = runPrMerge({
        repoRoot: root,
        pr: 465,
        now: () => now,
        ports: refactorPorts({
          changes: () => {
            changesCalls++;
            throw new Error("HTTP 502");
          },
          merge: () => merges++,
        }),
      });
      expect(result).toMatchObject({ ok: true, decision: "merge", reason: "merge_ready" });
      expect(changesCalls).toBe(0);
      expect(merges).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
