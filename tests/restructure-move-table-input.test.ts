import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadMoveTableInput, MoveTableInputError } from "../src/restructure/move-table-input.ts";

function git(root: string, args: readonly string[]): Buffer {
  return execFileSync("git", ["-C", root, ...args], {
    stdio: ["ignore", "pipe", "pipe"],
  });
}

describe("shared frozen move-table input loader", () => {
  it("loads table bytes from codemod tree and validates shared RP preflight once", () => {
    const root = mkdtempSync(join(tmpdir(), "ut-tdd-move-table-input-"));
    try {
      git(root, ["init", "--quiet"]);
      git(root, ["config", "user.name", "Fixture"]);
      git(root, ["config", "user.email", "fixture@example.invalid"]);
      writeFileSync(join(root, "before.md"), "fixture\n", "utf8");
      git(root, ["add", "before.md"]);
      git(root, ["commit", "--quiet", "-m", "base"]);
      const baseCommit = git(root, ["rev-parse", "HEAD"]).toString("ascii").trim();
      git(root, ["update-ref", "refs/remotes/origin/main", baseCommit]);

      const tablePath = "docs/governance/candidates/v4-roadmap/migration/issue2237-moves-test.json";
      const tableBytes = Buffer.from(
        `${JSON.stringify({
          schema_version: 1,
          base_commit: baseCommit,
          moves: [{ from: "before.md", to: "after.md", kind: "file" }],
        })}\n`,
        "utf8",
      );
      mkdirSync(join(root, "docs", "governance", "candidates", "v4-roadmap", "migration"), {
        recursive: true,
      });
      writeFileSync(join(root, ...tablePath.split("/")), tableBytes);
      git(root, ["add", tablePath]);
      git(root, ["commit", "--quiet", "-m", "codemod inputs"]);
      const codemodCommit = git(root, ["rev-parse", "HEAD"]).toString("ascii").trim();
      const expectedSha256 = createHash("sha256").update(tableBytes).digest("hex");

      const result = loadMoveTableInput({
        repo: root,
        baseCommit,
        codemodCommit,
        moveTablePath: tablePath,
        expectedSha256,
      });
      expect(result.moves).toEqual([{ from: "before.md", to: "after.md", kind: "file" }]);
      expect(result.moveTableSha256).toBe(expectedSha256);
      expect(result.baseTree.map((entry) => entry.path)).toContain("before.md");
      expect(result.codemodTree.map((entry) => entry.path)).toContain(tablePath);
      expect(result.selection).toEqual({ ok: true, table: null });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("returns typed input/table stop reasons", () => {
    expect(() =>
      loadMoveTableInput({
        repo: "unused-before-oid-validation",
        baseCommit: "short",
        codemodCommit: "short",
        moveTablePath: "x.json",
        expectedSha256: "bad",
      }),
    ).toThrow(MoveTableInputError);
    try {
      loadMoveTableInput({
        repo: "unused-before-oid-validation",
        baseCommit: "short",
        codemodCommit: "short",
        moveTablePath: "x.json",
        expectedSha256: "bad",
      });
    } catch (error) {
      expect(error).toMatchObject({ reason: "input_missing" });
    }
  });
});
