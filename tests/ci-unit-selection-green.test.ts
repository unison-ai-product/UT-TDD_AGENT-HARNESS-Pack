/**
 * #2178 Green (canary.13 G1): oracle 以外の実装の振る舞いを固定する通常 test。
 * - 021: 実件数が有限の非負整数でない記録は、読めない記録として denominator_shrunk (L6 §13)。
 * - 影響グラフの入力は HEAD の tree から読む。作業ツリーの未コミットの変更や index だけの file は入らない (L6 §11.2)。
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { admitUnitRun } from "../src/github/ci-unit-selection.ts";
import { readHeadBlobs } from "../src/github/ci-unit-selection-run.ts";
import { expectFor, fullExpected, makeRun } from "./support/ci-unit-selection-reference.ts";
import { removeTestTree } from "./support/temp-tree.ts";

describe("canary.13 G1: 実装の振る舞い", () => {
  it("021: cases が欠落・NaN・文字列・負数・小数の記録は denominator_shrunk になる", () => {
    for (const bad of [undefined, Number.NaN, "3", -1, 2.5, null]) {
      const executed = fullExpected();
      const file = executed[0]?.files[0];
      if (!file) throw new Error("fixture: first file");
      (file as { cases: unknown }).cases = bad;
      expect(admitUnitRun(makeRun({ executed }), expectFor()), String(bad)).toMatchObject({
        ok: false,
        reason: "denominator_shrunk",
      });
    }
    expect(admitUnitRun(makeRun(), expectFor())).toEqual({ ok: true });
  });

  it("HEAD の blob だけを読む: 未コミットの変更と index だけの file は入らない", () => {
    const root = mkdtempSync(join(tmpdir(), "ut-tdd-ci-unit-selection-"));
    try {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
      git("init", "--quiet");
      git("config", "user.email", "test@example.invalid");
      git("config", "user.name", "UT-TDD test");
      writeFileSync(join(root, "a.ts"), "export const a = 1;\n");
      git("add", "a.ts");
      git("commit", "-qm", "seed");
      writeFileSync(join(root, "a.ts"), 'import "./evil.ts";\n');
      writeFileSync(join(root, "staged.ts"), "export const staged = 1;\n");
      git("add", "staged.ts");
      const blobs = readHeadBlobs(root, ["a.ts", "staged.ts"]);
      expect(blobs.get("a.ts")).toBe("export const a = 1;\n");
      expect(blobs.has("staged.ts")).toBe(false);
    } finally {
      removeTestTree(root);
    }
  });
});
