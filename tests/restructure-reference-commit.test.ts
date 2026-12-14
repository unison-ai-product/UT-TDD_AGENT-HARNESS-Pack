import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { writeGitBlob, writeGitTreeCommit } from "../src/restructure/reference-commit.ts";

function git(root: string, args: readonly string[], input?: Buffer): Buffer {
  return execFileSync("git", ["-C", root, ...args], {
    input,
    stdio: ["pipe", "pipe", "pipe"],
  });
}

describe("exact tree commit writer", () => {
  it("stores rewritten bytes as raw Git blobs", () => {
    const root = mkdtempSync(join(tmpdir(), "ut-tdd-restructure-blob-"));
    try {
      git(root, ["init", "--quiet"]);
      const bytes = Buffer.from([0xef, 0xbb, 0xbf, ...Buffer.from("line\r\n", "utf8")]);
      const result = writeGitBlob(root, bytes);
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error("expected raw Git blob");
      expect(git(root, ["cat-file", "blob", result.oid])).toEqual(bytes);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("writes a parented commit from a temporary index and leaves worktree and real index unchanged", () => {
    const root = mkdtempSync(join(tmpdir(), "ut-tdd-restructure-"));
    try {
      git(root, ["init", "--quiet"]);
      git(root, ["config", "user.name", "Fixture"]);
      git(root, ["config", "user.email", "fixture@example.invalid"]);
      writeFileSync(join(root, "before.md"), "before\r\n", "utf8");
      git(root, ["add", "before.md"]);
      git(root, ["commit", "--quiet", "-m", "base"]);

      const baseCommit = git(root, ["rev-parse", "HEAD"]).toString("utf8").trim();
      const originalOid = git(root, ["rev-parse", "HEAD:before.md"]).toString("utf8").trim();
      git(root, ["config", "core.splitIndex", "true"]);
      git(root, ["config", "commit.gpgsign", "true"]);
      const replacementBytes = Buffer.from([0xef, 0xbb, 0xbf, ...Buffer.from("after\r\n", "utf8")]);
      const replacementOid = git(root, ["hash-object", "-w", "--stdin"], replacementBytes)
        .toString("utf8")
        .trim();
      const indexBefore = readFileSync(join(root, ".git", "index"));
      const refsBefore = git(root, ["show-ref", "--head"]);
      const sharedIndexesBefore = readdirSync(join(root, ".git")).filter((name) =>
        name.startsWith("sharedindex."),
      );
      const workingTreeBefore = readFileSync(join(root, "before.md"));
      const originalBytes = git(root, ["cat-file", "blob", originalOid]);

      const result = writeGitTreeCommit({
        repo: root,
        baseCommit,
        baseEntries: [{ mode: "100644", oid: originalOid, path: "before.md" }],
        targetEntries: [{ mode: "100644", oid: replacementOid, path: "after.md" }],
        message: "codemod fixture",
      });

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error("expected exact Git commit");
      expect(
        git(root, ["rev-parse", `${result.commitOid}^`])
          .toString("utf8")
          .trim(),
      ).toBe(baseCommit);
      expect(
        git(root, ["rev-parse", `${result.commitOid}^{tree}`])
          .toString("utf8")
          .trim(),
      ).toBe(result.treeOid);
      expect(git(root, ["show", `${result.commitOid}:after.md`])).toEqual(replacementBytes);
      expect(
        git(root, ["ls-tree", "-r", "--name-only", result.commitOid]).toString("utf8").trim(),
      ).toBe("after.md");
      expect(readFileSync(join(root, ".git", "index"))).toEqual(indexBefore);
      expect(git(root, ["show-ref", "--head"])).toEqual(refsBefore);
      expect(
        readdirSync(join(root, ".git")).filter((name) => name.startsWith("sharedindex.")),
      ).toEqual(sharedIndexesBefore);
      expect(readFileSync(join(root, "before.md"))).toEqual(workingTreeBefore);
      expect(() => readFileSync(join(root, "after.md"))).toThrow();
      expect(git(root, ["cat-file", "blob", originalOid])).toEqual(originalBytes);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
