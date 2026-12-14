import { describe, expect, it } from "vitest";
import { rewriteBlob } from "../src/restructure/reference-rewrite.ts";

describe("single-pass byte-preserving rewrite", () => {
  it("changes only original ranges and preserves BOM, mixed newlines, and EOF bytes", () => {
    const source = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from("first old\r\nsecond old\nlast", "utf8"),
    ]);
    const first = source.indexOf(Buffer.from("old"));
    const second = source.indexOf(Buffer.from("old"), first + 3);
    const result = rewriteBlob(source, [
      { offset: first, end: first + 3, replacement: "xold" },
      { offset: second, end: second + 3, replacement: "new" },
    ]);
    expect(result).toEqual({
      ok: true,
      bytes: Buffer.concat([
        Buffer.from([0xef, 0xbb, 0xbf]),
        Buffer.from("first xold\r\nsecond new\nlast", "utf8"),
      ]),
      applied: 2,
    });
  });

  it("rejects overlaps and invalid byte ranges without returning partial output", () => {
    const source = Buffer.from("abcdef", "utf8");
    expect(
      rewriteBlob(source, [
        { offset: 1, end: 4, replacement: "x" },
        { offset: 3, end: 5, replacement: "y" },
      ]),
    ).toEqual({ ok: false, reason: "rewrite_overlap" });
    expect(rewriteBlob(source, [{ offset: -1, end: 1, replacement: "x" }])).toEqual({
      ok: false,
      reason: "rewrite_range_invalid",
    });
  });
});
