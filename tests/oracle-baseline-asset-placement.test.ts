import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readOracleBaselineAsset } from "../src/lint/oracle-baseline-asset.ts";
import { bothPlacements, c1GovJson } from "./support/placed-repo-path.ts";
import { removeTestTree } from "./support/temp-tree.ts";

// #3034: 再編の変換は、code が持つ baseline の path を本体の移動先へ書き換える。一方、Pack には移動前の
// 名前で入る。どちらの path で呼ばれても、実行中の code が属する tree にある 1 か所を読む。
const placements = bothPlacements(c1GovJson("oracle-test-trace-baseline"));

let root = "";
afterEach(() => removeTestTree(root));

function assetRoot(files: Record<string, string>): string {
  root = mkdtempSync(join(tmpdir(), "ut-tdd-oracle-baseline-asset-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text, "utf8");
  }
  return root;
}

describe("U-OIDBASE-009 baseline asset placement", () => {
  it("has both the packaged name and the moved source name", () => {
    expect(placements).toHaveLength(2);
  });

  it.each(
    placements.flatMap((asked) => placements.map((stored) => [asked, stored] as const)),
  )("asked for %s, reads the asset stored at %s", (asked, stored) => {
    expect(readOracleBaselineAsset(assetRoot({ [stored]: "baseline" }), asked)).toEqual({
      ok: true,
      value: "baseline",
    });
  });

  it.each(placements)("asked for %s, reports a missing asset as null", (asked) => {
    expect(readOracleBaselineAsset(assetRoot({ "README.md": "x" }), asked)).toEqual({
      ok: true,
      value: null,
    });
  });

  it.each(placements)("asked for %s, fails closed when both placements exist", (asked) => {
    const both = assetRoot(Object.fromEntries(placements.map((path) => [path, "same"])));
    expect(readOracleBaselineAsset(both, asked)).toEqual({
      ok: false,
      reason: "authority_read_failed",
    });
  });
});
