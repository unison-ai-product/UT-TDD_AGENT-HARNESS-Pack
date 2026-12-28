import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { blobsByOid, treeMap } from "../src/restructure/independent-check-inputs.ts";
import { deriveMachineReadMarkdown } from "../src/restructure/independent-machine-read.ts";
import {
  isMachineReadSourcePath,
  machineReadMarkdownPaths,
} from "../src/restructure/machine-read-markdown.ts";

// CANDIDATE-U-RCODEMOD-2237P: producer (codemod) と独立検査 8 は、実際の T0 で同じ M を数える。
describe("Issue #2237 machine-read md set parity (producer vs check 8)", () => {
  it("CANDIDATE-U-RCODEMOD-2237P: both derive the identical M from the real HEAD tree", () => {
    const dir = process.cwd();
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
    const tree = treeMap(dir, head);
    if (!tree) throw new Error("HEAD tree is unreadable");
    const sources = [...tree].filter(
      ([path, e]) =>
        e.type === "blob" &&
        e.mode !== "160000" &&
        e.mode !== "120000" &&
        isMachineReadSourcePath(path),
    );
    const blobs = blobsByOid(
      dir,
      sources.map(([, e]) => e.oid),
    );
    const bytes = new Map(sources.map(([p, e]) => [p, blobs.get(e.oid) as Buffer]));
    const treePaths = new Set([...tree].filter(([, e]) => e.mode !== "160000").map(([p]) => p));
    const producer = [...machineReadMarkdownPaths(bytes, treePaths)].sort();
    const checker = [...deriveMachineReadMarkdown(dir, tree)].sort();
    expect(producer.length).toBeGreaterThan(4);
    expect(checker).toEqual(producer);
  }, 120000);
});
