import { describe, expect, it } from "vitest";
import {
  candidatesForLine,
  prepareCandidateFinder,
} from "../src/restructure/reference-candidates.ts";

describe("quoted segment candidate prefilter", () => {
  it("preserves regex-special segment literals and duplicate move order", () => {
    const moves = [
      { from: "src/[special](x)?/guide.md", to: "dev/guide.md", kind: "dir" as const },
      { from: "src/[special](x)?/guide.md", to: "archive/guide.md", kind: "dir" as const },
      { from: "docs/templates/prompts", to: "dev/prompts", kind: "dir" as const },
    ];
    const index = { moves, files: new Set<string>(), dirs: new Set<string>() };
    const prepared = prepareCandidateFinder(moves);
    const line = `join(root, "src", "[special](x)?", "guide.md")`;
    const result = prepared(line, "README.md", index);

    expect(result).toEqual(candidatesForLine(line, "README.md", index));
    expect(result.filter((candidate) => candidate.kind === "segment_split")).toEqual([
      {
        start: 11,
        end: 45,
        move: moves[0],
        kind: "segment_split",
        text: `"src", "[special](x)?", "guide.md"`,
      },
    ]);
    const otherLine = `join(root, "docs", "templates", "prompts")`;
    expect(prepared(otherLine, "README.md", index)).toEqual(
      candidatesForLine(otherLine, "README.md", index),
    );
  });
});
