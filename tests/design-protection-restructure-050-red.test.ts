import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import * as designProtection from "../src/github/design-protection.ts";

type TreeEntry = { mode: string; oid: string };
type TreeMap = ReadonlyMap<string, TreeEntry>;
type RestructureMove = { from: string; to: string; kind: "dir" | "file" };
const fileIdentity = new Map([
  ["docs/design/harness/x.md", "x"],
  ["design/harness/x.md", "x"],
  ["docs/test-design/harness/y.md", "y"],
  ["docs/archive/y.md", "y"],
  ["docs/notes/n.md", "n"],
  ["docs/test-design/harness/n.md", "n"],
]);

interface ProtectedRegionApi {
  restructureProtectedRegion(input: {
    protectedPrefixes: readonly string[];
    moves: readonly RestructureMove[];
    t0: TreeMap;
    tb: TreeMap;
    th: TreeMap;
    te: TreeMap;
  }): { base: ReadonlySet<string>; head: ReadonlySet<string> };
}

const { restructureProtectedRegion } = designProtection as unknown as ProtectedRegionApi;

function tree(paths: readonly string[]): TreeMap {
  return new Map(
    paths.map((path) => [
      path,
      {
        mode: "100644",
        oid: createHash("sha1")
          .update(fileIdentity.get(path) ?? path)
          .digest("hex"),
      },
    ]),
  );
}

const moves: readonly RestructureMove[] = [
  { from: "docs/design", to: "design", kind: "dir" },
  {
    from: "docs/notes/n.md",
    to: "docs/test-design/harness/n.md",
    kind: "file",
  },
  {
    from: "docs/test-design/harness/y.md",
    to: "docs/archive/y.md",
    kind: "file",
  },
];

const t0Paths = [
  "docs/design/harness/x.md",
  "docs/test-design/harness/y.md",
  "docs/notes/n.md",
  "src/a.ts",
];

const thPaths = [
  "design/harness/x.md",
  "docs/archive/y.md",
  "docs/test-design/harness/n.md",
  "docs/design/new.md",
  "src/a.ts",
];

const tePaths = thPaths.filter((path) => path !== "docs/design/new.md");

function calculate(t0: TreeMap, tb: TreeMap, th: TreeMap, te: TreeMap) {
  return restructureProtectedRegion({
    protectedPrefixes: ["design/", "docs/test-design/"],
    moves,
    t0,
    tb,
    th,
    te,
  });
}

describe("issue #2344 U-DPROT-050 protected region", () => {
  it("uses both namespaces and is independent of tree enumeration order", () => {
    const expectedBase = new Set([
      "docs/design/harness/x.md",
      "docs/test-design/harness/y.md",
      "docs/notes/n.md",
    ]);
    const expectedHead = new Set([
      "design/harness/x.md",
      "docs/archive/y.md",
      "docs/test-design/harness/n.md",
      "docs/design/new.md",
    ]);

    const forward = calculate(tree(t0Paths), tree(t0Paths), tree(thPaths), tree(tePaths));
    const reverse = calculate(
      tree([...t0Paths].reverse()),
      tree([...t0Paths].reverse()),
      tree([...thPaths].reverse()),
      tree([...tePaths].reverse()),
    );

    expect(forward.base).toEqual(expectedBase);
    expect(forward.head).toEqual(expectedHead);
    expect(forward.base).not.toContain("src/a.ts");
    expect(forward.head).not.toContain("src/a.ts");
    expect(forward.base).toEqual(reverse.base);
    expect(forward.head).toEqual(reverse.head);
  });
});
