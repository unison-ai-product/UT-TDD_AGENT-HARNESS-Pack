import { describe, expect, it } from "vitest";
import type { TreeEntry } from "../src/restructure/git-tree.ts";
import {
  normalizeMovePath,
  validateMoveTable,
} from "../src/restructure/move-table-validation.ts";

const tree = [
  {
    mode: "100644",
    type: "blob",
    oid: "a".repeat(40),
    path: "docs/templates/a.md",
    pathBytes: Buffer.from("docs/templates/a.md"),
  },
  {
    mode: "100644",
    type: "blob",
    oid: "b".repeat(40),
    path: "product/parts/templates/state/vmodel.json",
    pathBytes: Buffer.from("product/parts/templates/state/vmodel.json"),
  },
  {
    mode: "160000",
    type: "commit",
    oid: "c".repeat(40),
    path: "vendor/submodule",
    pathBytes: Buffer.from("vendor/submodule"),
  },
] satisfies TreeEntry[];

describe("RP move table validation", () => {
  it("accepts sorted file and directory moves to new, non-overlapping targets", () => {
    expect(
      validateMoveTable({
        baseCommit: "1".repeat(40),
        moves: [
          { from: "docs/templates/a.md", to: "product/templates/a.md", kind: "file" },
          { from: "product/parts/templates/state", to: "product/state", kind: "dir" },
        ],
        tree,
        moveTablePath:
          "docs/governance/candidates/v4-roadmap/migration/issue2235-move-table-smoke.json",
      }),
    ).toEqual([]);
  });

  it("rejects case-colliding targets, protected paths, and the move table under a moved directory", () => {
    const violations = validateMoveTable({
      baseCommit: "1".repeat(40),
      moves: [
        { from: "docs/templates/a.md", to: "Product/templates/a.md", kind: "file" },
        { from: "product/parts/templates/state", to: "product/state", kind: "dir" },
        { from: "vendor/submodule", to: ".GITHUB/submodule", kind: "file" },
      ],
      tree,
      moveTablePath: "product/parts/templates/state/table.json",
    });
    expect(violations.map(({ rule }) => rule)).toEqual(expect.arrayContaining([3, 4, 7]));
  });

  it("uses Unicode lowercase path normalization and rejects non-POSIX or unsorted inputs", () => {
    expect(normalizeMovePath("Docs/ÄREA/x.md")).toBe("docs/ärea/x.md");
    const violations = validateMoveTable({
      baseCommit: "1".repeat(40),
      moves: [
        { from: "docs\\templates\\a.md", to: "product/a.md", kind: "file" },
        { from: "docs/templates/a.md", to: "product/b.md", kind: "file" },
      ],
      tree,
    });
    expect(violations.map(({ rule }) => rule)).toEqual(expect.arrayContaining([2, 3, 6]));
  });
});
