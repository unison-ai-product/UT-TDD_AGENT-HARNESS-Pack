import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { layerFileDirs } from "../src/shared/dual-root-docs.ts";
import { readCandidateDocuments } from "./support/l7-candidate-documents.ts";
import { removeTestTree } from "./support/temp-tree.ts";

const [oldDir, newDir] = layerFileDirs("docs/test-design/harness", 7);
const indexName = "L7-unit-test-design.md";
const splitName = "L7-split-x-test-design.md";
const roots: string[] = [];

function fixture(
  files: readonly (readonly [dir: string, name: string, content: string])[],
): string {
  const root = mkdtempSync(join(tmpdir(), "l7-candidate-"));
  roots.push(root);
  for (const [dir, name, content] of files) {
    mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(join(root, dir, name), content, "utf8");
  }
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) removeTestTree(root);
});

describe("L7 candidate documents in both placements (#2868)", () => {
  it.each([
    ["before the move", oldDir, oldDir],
    ["after the move", newDir, newDir],
    ["with a split document left behind", newDir, oldDir],
  ])("reads the index first and every split document %s", (_label, indexDir, splitDir) => {
    const root = fixture([
      [splitDir, splitName, "split"],
      [indexDir, indexName, "index"],
    ]);
    expect(readCandidateDocuments(root)).toEqual(["index", "split"]);
  });

  it.each([indexName, splitName])("rejects %s present in both placements", (name) => {
    const root = fixture([
      [oldDir, indexName, "index"],
      [oldDir, name, "same"],
      [newDir, name, "same"],
    ]);
    expect(() => readCandidateDocuments(root)).toThrow(`Documents in both placements: ${name}`);
  });

  it("rejects a tree without the index in either placement", () => {
    const missing = `Missing regular index document: ${indexName}`;
    expect(() => readCandidateDocuments(fixture([]))).toThrow(missing);
    expect(() => readCandidateDocuments(fixture([[newDir, splitName, "split"]]))).toThrow(missing);
  });
});
