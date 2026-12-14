import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { parseMoveTable, serializeMoveTable } from "../src/schema/file-placement.ts";

const TABLE_PATH =
  "docs/governance/candidates/v4-roadmap/migration/issue2196-move-table-rehearsal-canary15.json";
const FROZEN_DIGEST = "5326d96660f1bd51c36f330e5ea7e2d68ee38525c2932c4033fa17b6261be0ca";
const BASE = "0394be4a254cbdc4ce10d9463a26455aac07b34a";

function frozenText(): string {
  // working tree ではなく HEAD の git blob (Windows の改行変換を避ける)。
  return execFileSync("git", ["show", `HEAD:${TABLE_PATH}`], {
    encoding: "utf8",
    maxBuffer: 1 << 20,
  });
}

function table(moves: unknown[], extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ schema_version: 1, base_commit: BASE, moves, ...extra }, null, 2) + "\n";
}
const mv = (from: string, to: string, kind = "file") => ({ from, to, kind });

describe("file-placement move table (frozen format, schema_version 1)", () => {
  it("parses the frozen rehearsal table and reproduces its digest", () => {
    const text = frozenText();
    expect(createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex")).toBe(
      FROZEN_DIGEST,
    );
    const result = parseMoveTable(text);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.table.moves).toHaveLength(2);
    expect(serializeMoveTable(result.table)).toBe(text);
  });

  it.each([
    ["kind delete", table([mv("a", "b", "delete")]), "kind"],
    ["extra top key", table([mv("a", "b")], { extra: 1 }), "extra"],
    ["extra move key", table([{ ...mv("a", "b"), x: 1 }]), "x"],
    [
      "schema_version 2",
      table([mv("a", "b")]).replace('"schema_version": 1', '"schema_version": 2'),
      "schema_version",
    ],
    ["short base_commit", table([mv("a", "b")]).replace(BASE, "abc"), "rule-1"],
    ["leading slash", table([mv("/a", "b")]), "rule-2"],
    ["dotdot", table([mv("a", "x/../b")]), "rule-2"],
    ["empty moves", table([]), "rule-6"],
    ["unsorted", table([mv("b", "x"), mv("a", "y")]), "rule-6"],
    ["duplicate from", table([mv("a", "x"), mv("a", "y")]), "rule-6"],
    ["protected .GITHUB", table([mv("a/f.json", ".GITHUB/review.json")]), "rule-7"],
    ["protected from", table([mv(".ut-tdd/x", "y")]), "rule-7"],
    ["chain", table([mv("a", "b"), mv("b", "c")]), "rule-5"],
    ["merge", table([mv("a", "x/t"), mv("b", "x/t")]), "rule-5"],
    ["ancestor", table([mv("a", "x", "dir"), mv("a/b", "y")]), "rule-5"],
    ["case-only overlap", table([mv("a", "X/t"), mv("b", "x/t")]), "rule-5"],
    [
      "case-split new ancestor",
      table([
        mv("a", "product/Parts/templates/prompts", "dir"),
        mv("b", "product/parts/templates/state/v.json"),
      ]),
      "rule-4",
    ],
  ])("rejects %s", (_name, text, marker) => {
    const result = parseMoveTable(text);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.join("\n")).toContain(marker);
  });

  it("rejects non-canonical serialization (BOM, CRLF, missing newline, key order)", () => {
    const text = frozenText();
    expect(parseMoveTable(`\uFEFF${text}`).ok).toBe(false);
    expect(parseMoveTable(text.replace(/\n/g, "\r\n")).ok).toBe(false);
    expect(parseMoveTable(text.trimEnd()).ok).toBe(false);
    const reordered =
      JSON.stringify({ base_commit: BASE, schema_version: 1, moves: [mv("a", "b")] }, null, 2) +
      "\n";
    expect(parseMoveTable(reordered).ok).toBe(false);
  });

  it("rejects invalid JSON without throwing", () => {
    expect(parseMoveTable("{").ok).toBe(false);
  });
});
