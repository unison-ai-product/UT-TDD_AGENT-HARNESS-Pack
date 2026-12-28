import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { removeTestTree } from "./support/temp-tree.ts";
import { isPlacedDoc, placedDocsRoot } from "./support/vmodel-contract-shape.ts";

describe("契約の governance_artifact の path 判定", () => {
  it("U-VMSRC-006: 配置の根の外の file、実在しない文書、もう一方の配置の path を拒否する", () => {
    const current = placedDocsRoot(process.cwd());
    expect(current).not.toBe("");
    // もう一方の配置。codemod が書き換えないように、いまの根から作る。
    const other = current.startsWith("dev/") ? current.slice("dev/".length) : `dev/${current}`;
    for (const [docsRoot, foreign] of [
      [current, other],
      [other, current],
    ]) {
      const root = mkdtempSync(join(tmpdir(), "vmsrc-artifact-"));
      try {
        // 実在の確認で隠れないように、配置違いの file と根の直下の file も置く。
        for (const [dir, name] of [
          [docsRoot, "a.md"],
          [foreign, "b.md"],
        ]) {
          mkdirSync(join(root, dir), { recursive: true });
          writeFileSync(join(root, dir, name), "a\n");
        }
        for (const dir of [docsRoot, foreign]) mkdirSync(join(root, dir, "governance"));
        writeFileSync(join(root, "README.md"), "a\n");
        writeFileSync(
          join(root, "package.json"),
          JSON.stringify({ utTdd: { artifactProfile: "source" } }),
        );

        expect(isPlacedDoc(root, `${docsRoot}a.md`, docsRoot)).toBe(true);
        for (const rejected of [
          "README.md",
          "package.json",
          `${docsRoot}../README.md`,
          `${docsRoot}./a.md`,
          `${docsRoot}/a.md`,
          `${docsRoot}a.md`.replaceAll("/", "\\"),
          "",
          `${docsRoot}missing.md`,
          `${docsRoot}governance`,
          `${foreign}governance`,
          `${foreign}b.md`,
        ]) {
          expect(isPlacedDoc(root, rejected, docsRoot), rejected).toBe(false);
        }
      } finally {
        removeTestTree(root);
      }
    }
  });
});
