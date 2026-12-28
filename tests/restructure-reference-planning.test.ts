import { posix } from "node:path";
import { describe, expect, it } from "vitest";
import { planReferenceRewrites } from "../src/restructure/reference-rewrite.ts";

const moves = [
  { from: "docs/templates/prompts", to: "product/parts/templates/prompts", kind: "dir" as const },
];

describe("move-aware hit rewrite planning", () => {
  it("maps exact path hits and recomputes relative hits from frozen resolved targets", () => {
    const hits = [
      {
        file: "docs/templates/prompts/index.md",
        blob: "b".repeat(40),
        offset: 20,
        end: 20 + Buffer.byteLength("../../design/harness/L6-function-design/api.md"),
        kind: "relative",
        from: "docs/design/harness/L6-function-design",
        text: "../../design/harness/L6-function-design/api.md",
        replacement: "",
        resolvedPath: "docs/design/harness/L6-function-design/api.md",
      },
      {
        file: "src/loader.ts",
        blob: "a".repeat(40),
        offset: 10,
        end: 10 + Buffer.byteLength("docs/templates/prompts"),
        kind: "path",
        from: "docs/templates/prompts",
        text: "docs/templates/prompts",
        replacement: "",
      },
      {
        file: "src/other.ts",
        blob: "e".repeat(40),
        offset: 30,
        end: 30 + Buffer.byteLength("../templates/prompts/readme.md"),
        kind: "relative",
        from: "docs/templates/prompts",
        text: "../templates/prompts/readme.md",
        replacement: "",
        resolvedPath: "docs/templates/prompts/readme.md",
      },
    ];
    const result = planReferenceRewrites({ hits, moves, resolutions: [] });
    expect(result).toEqual({
      ok: true,
      edits: [
        {
          file: hits[0].file,
          blob: hits[0].blob,
          offset: hits[0].offset,
          end: hits[0].end,
          replacement: posix.relative(
            posix.dirname("product/parts/templates/prompts/index.md"),
            "docs/design/harness/L6-function-design/api.md",
          ),
        },
        {
          file: hits[1].file,
          blob: hits[1].blob,
          offset: hits[1].offset,
          end: hits[1].end,
          replacement: "product/parts/templates/prompts",
        },
        {
          file: hits[2].file,
          blob: hits[2].blob,
          offset: hits[2].offset,
          end: hits[2].end,
          replacement: posix.relative(
            posix.dirname("src/other.ts"),
            "product/parts/templates/prompts/readme.md",
          ),
        },
      ],
    });
  });

  it("applies manual keep/replace entries and fails closed on unresolved candidates", () => {
    const hits = [
      {
        file: "docs/structure.md",
        blob: "c".repeat(40),
        offset: 1,
        end: 1 + Buffer.byteLength("L6-function-design"),
        kind: "tail_distinctive",
        from: "L6-function-design",
        text: "L6-function-design",
        replacement: "",
      },
      {
        file: "src/template.ts",
        blob: "d".repeat(40),
        offset: 8,
        end: 8 + Buffer.byteLength("docs/templates/prompts"),
        kind: "path",
        from: "docs/templates/prompts",
        text: "docs/templates/prompts",
        replacement: "",
      },
    ];
    const baseResolutions = [
      {
        file: hits[0].file,
        blob: hits[0].blob,
        offset: hits[0].offset,
        action: "replace" as const,
        replacement: "L6-function-design-v2",
      },
      {
        file: hits[1].file,
        blob: hits[1].blob,
        offset: hits[1].offset,
        action: "keep" as const,
      },
    ];
    expect(planReferenceRewrites({ hits, moves, resolutions: baseResolutions })).toEqual({
      ok: true,
      edits: [
        {
          file: hits[0].file,
          blob: hits[0].blob,
          offset: hits[0].offset,
          end: hits[0].end,
          replacement: "L6-function-design-v2",
        },
      ],
    });
    expect(planReferenceRewrites({ hits: [hits[0]], moves, resolutions: [] })).toEqual({
      ok: false,
      reason: "rewrite_unresolved",
      unresolved: [hits[0]],
    });
  });
});
