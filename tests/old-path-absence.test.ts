import { describe, expect, it, vi } from "vitest";
import { loadPlacement, type MoveTable, moveTable } from "./support/placement-guard-fixtures.ts";

/*
 * Contract-first Red (Issue #2339, L6 placement-guard §4, L7 CANDIDATE-U-PLACEGUARD-017..024).
 * Green (Issue #2339): the subject module now exists and these cases run as plain `it`.
 */

const fsCalls = vi.hoisted(() => ({ count: 0 }));
vi.mock("node:fs", () => {
  const trap = () => {
    fsCalls.count += 1;
    throw new Error("fs access is not allowed");
  };
  return { readFileSync: trap, readdirSync: trap, existsSync: trap, statSync: trap, default: {} };
});
vi.mock("node:child_process", () => {
  const trap = () => {
    fsCalls.count += 1;
    throw new Error("git execution is not allowed");
  };
  return { execFileSync: trap, spawnSync: trap, execSync: trap, default: {} };
});

interface TreeReader {
  listFiles(): readonly string[];
  readText(path: string): string | null;
}
interface Result {
  ok: boolean;
  absentFailures: { from: string; kind: string }[];
  referenceFailures: { from: string; path: string; offset: number; text: string }[];
}
interface Api {
  checkOldPathsAbsent(input: {
    moveTable: MoveTable;
    tree: TreeReader;
    excludedPrefixes: readonly string[];
    keepOccurrences: readonly { path: string; text: string }[];
  }): Result;
}
const load = () => loadPlacement<Api>("old-path-absence");

const TABLE = moveTable([
  { from: "lib", to: "core", kind: "dir" },
  { from: "tools/a.sh", to: "dev/scripts/a.sh", kind: "file" },
]);

function tree(files: Record<string, string | null>): TreeReader {
  return { listFiles: () => Object.keys(files).sort(), readText: (p) => files[p] ?? null };
}
const CLEAN = {
  "core/x.ts": "export {}\n",
  "dev/scripts/a.sh": "echo core/x.ts\n",
  "docs/b.md": "see core/x.ts and dev/scripts/a.sh\n",
};
const run = (
  api: Api,
  files: Record<string, string | null>,
  o: { excluded?: string[]; keep?: { path: string; text: string }[]; table?: MoveTable } = {},
) =>
  api.checkOldPathsAbsent({
    moveTable: o.table ?? TABLE,
    tree: tree(files),
    excludedPrefixes: o.excluded ?? [],
    keepOccurrences: o.keep ?? [],
  });

describe("old path absence (d)", () => {
  it("CANDIDATE-U-PLACEGUARD-017: a moved file's old path must be absent", async () => {
    const api = await load();
    expect(run(api, CLEAN).absentFailures).toEqual([]);
    const r = run(api, { ...CLEAN, "tools/a.sh": "#!/bin/sh\n" });
    expect(r.ok).toBe(false);
    expect(r.absentFailures).toEqual([{ from: "tools/a.sh", kind: "file" }]);
  });

  it("CANDIDATE-U-PLACEGUARD-018: a moved dir has no tracked file left (no prefix false positive)", async () => {
    const api = await load();
    expect(run(api, { ...CLEAN, "lib2/y.ts": "", "library/y.ts": "" }).absentFailures).toEqual([]);
    const r = run(api, { ...CLEAN, "lib/old/y.ts": "" });
    expect(r.ok).toBe(false);
    expect(r.absentFailures).toEqual([{ from: "lib", kind: "dir" }]);
  });

  it("CANDIDATE-U-PLACEGUARD-019: no reference to the old path remains", async () => {
    const api = await load();
    const r = run(api, CLEAN);
    expect(r.ok).toBe(true);
    expect(r.referenceFailures).toEqual([]);
  });

  it("CANDIDATE-U-PLACEGUARD-020: occurrences are matched at path boundaries", async () => {
    const api = await load();
    const files = {
      ...CLEAN,
      "a.ts": 'import "lib/x";\n',
      "b.ts": 'const p = "lib/x.ts";\n',
      "c.md": "see lib/.\n",
      "d.md": "see lib/a-b.ts\n",
      "e.md": "xlib/x lib2/x lib-b/x libx\n",
      "f.ts": "lib/x/y.ts\n",
      "g.ts": "lib\\x\\y.ts\n",
    };
    const r = run(api, files);
    expect(r.referenceFailures.map((f) => f.path).sort()).toEqual([
      "a.ts",
      "b.ts",
      "c.md",
      "d.md",
      "f.ts",
      "g.ts",
    ]);
    expect(r.ok).toBe(false);
  });

  it("CANDIDATE-U-PLACEGUARD-020b: a standalone old path counts, in its own fixture file", async () => {
    const api = await load();
    const only = { ...CLEAN, "h.ts": 'join(root, "lib");\nlib\n' };
    const r = run(api, only);
    expect(r.referenceFailures.filter((f) => f.path === "h.ts")).toHaveLength(2);
    expect(r.referenceFailures.every((f) => f.path === "h.ts")).toBe(true);
    expect(r.ok).toBe(false);
  });

  it("CANDIDATE-U-PLACEGUARD-021: exclusions come only from the caller", async () => {
    const api = await load();
    const files = { ...CLEAN, "docs/archive/a.md": "old lib/x\n", "docs/b2.md": "old lib/x\n" };
    const withExcl = run(api, files, { excluded: ["docs/archive/"] });
    expect(withExcl.referenceFailures.map((f) => f.path)).toEqual(["docs/b2.md"]);
    const none = run(api, files, { excluded: [] });
    expect(none.referenceFailures.map((f) => f.path).sort()).toEqual([
      "docs/archive/a.md",
      "docs/b2.md",
    ]);
    // excludedPrefixes is required (no default list), so this input omits it on purpose.
    type CheckInput = Parameters<Api["checkOldPathsAbsent"]>[0];
    const withoutExcluded: Omit<CheckInput, "excludedPrefixes"> = {
      moveTable: TABLE,
      tree: tree(CLEAN),
      keepOccurrences: [],
    };
    expect(() => api.checkOldPathsAbsent(withoutExcluded as CheckInput)).toThrow();
  });

  it("CANDIDATE-U-PLACEGUARD-022: keep matches only on both path and text", async () => {
    const api = await load();
    const files = { ...CLEAN, "docs/design/x.md": "lib/x", "docs/design/y.md": "lib/x" };
    const keep = [
      { path: "docs/design/x.md", text: "lib/x" },
      { path: "docs/design/y.md", text: "lib/other" },
      { path: "docs/other.md", text: "lib/x" },
    ];
    const r = run(api, files, { keep });
    expect(r.referenceFailures.map((f) => f.path)).toEqual(["docs/design/y.md"]);
  });

  it("CANDIDATE-U-PLACEGUARD-023: an occurrence inside the move target is not a leftover", async () => {
    const api = await load();
    const table = moveTable([{ from: "src/a", to: "product/engine/src/a", kind: "dir" }]);
    const files = {
      "product/engine/src/a/x.ts": 'import "product/engine/src/a/z";\n',
      "docs/y.md": "bare src/a/y.ts\n",
    };
    const r = run(api, files, { table });
    expect(r.referenceFailures.map((f) => f.path)).toEqual(["docs/y.md"]);
  });

  it("CANDIDATE-U-PLACEGUARD-024: completes via the port alone while fs and git execution fail", async () => {
    const api = await load();
    fsCalls.count = 0;
    const r = run(api, { ...CLEAN, "bin.dat": null });
    expect(r.ok).toBe(true);
    expect(fsCalls.count).toBe(0);
  });
});
