import { describe, expect, it } from "vitest";
import { planReferenceTree } from "../src/restructure/reference-tree-plan.ts";

const oid = "a".repeat(40);
const base = Buffer.from("old\r\n", "utf8");
const normalize = (path: string): string => path.toLowerCase();

describe("exact target tree planning", () => {
  it("maps moved paths and prepares byte edits without mutating the base blob", () => {
    const result = planReferenceTree({
      entries: [
        { mode: "100644", oid, path: "product/parts/templates/prompts/readme.md" },
        { mode: "100644", oid: "b".repeat(40), path: "src/consumer.ts" },
      ],
      blobs: new Map([[oid, base]]),
      moves: [
        { from: "product/parts/templates/prompts", to: "product/parts/prompts", kind: "dir" },
      ],
      edits: [
        {
          file: "product/parts/templates/prompts/readme.md",
          blob: oid,
          offset: 0,
          end: 3,
          replacement: "new",
        },
      ],
      normalizePath: normalize,
    });

    expect(result).toEqual({
      ok: true,
      entries: [
        {
          mode: "100644",
          oid,
          path: "product/parts/prompts/readme.md",
          bytes: Buffer.from("new\r\n", "utf8"),
        },
        { mode: "100644", oid: "b".repeat(40), path: "src/consumer.ts" },
      ],
      movedFileCount: 1,
      rewrittenFileCount: 1,
    });
    expect(base).toEqual(Buffer.from("old\r\n", "utf8"));
  });

  it("fails before object writing when the resulting tree has a case collision", () => {
    expect(
      planReferenceTree({
        entries: [
          { mode: "100644", oid, path: "product/parts/templates/prompts/a.md" },
          { mode: "100644", oid: "b".repeat(40), path: "product/parts/prompts/a.md" },
        ],
        blobs: new Map([[oid, base]]),
        moves: [
          { from: "product/parts/templates/prompts", to: "Product/parts/prompts", kind: "dir" },
        ],
        edits: [],
        normalizePath: normalize,
      }),
    ).toEqual({
      ok: false,
      reason: "case_collision",
      paths: ["Product", "product"],
    });
  });

  it("stops if a move or rewrite targets a .gitattributes file", () => {
    expect(
      planReferenceTree({
        entries: [{ mode: "100644", oid, path: "docs/.gitattributes" }],
        blobs: new Map([[oid, base]]),
        moves: [{ from: "docs", to: "product/docs", kind: "dir" }],
        edits: [],
        normalizePath: normalize,
      }),
    ).toEqual({
      ok: false,
      reason: "attribute_change",
      paths: ["docs/.gitattributes", "product/docs/.gitattributes"],
    });
  });
});
