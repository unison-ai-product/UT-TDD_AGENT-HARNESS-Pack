import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkDesignProtection } from "../src/github/design-protection.ts";
import { gitTextRaw as git } from "./support/git.ts";
import {
  loadPlacement,
  type MoveTable,
  moveTable,
  type ProtectionPaths,
} from "./support/placement-guard-fixtures.ts";
import { removeTestTree } from "./support/temp-tree.ts";

/*
 * Contract-first Red (Issue #2339, L6 placement-guard §5, L7 CANDIDATE-U-PLACEGUARD-025..037).
 * Green (Issue #2339): the subject module now exists and these cases run as plain `it`.
 * 035 here is the fixture version; its real-repo part and the U-DPROT-027..030 rerun of 037 are deferred (L7 section 6).
 */

type Derived = ({ ok: true } & ProtectionPaths) | { ok: false; code: string; prefix: string };
interface Readiness {
  ok: boolean;
  failures: { code: string; prefix: string }[];
}
interface Api {
  derivePostMovePaths(input: { current: ProtectionPaths; moveTable: MoveTable }): Derived;
  checkPostMoveProtectionReady(input: {
    derived: ProtectionPaths;
    structureDoc: string;
    trackedFiles: readonly string[];
    oldPrefixes: readonly string[];
  }): Readiness;
}
const load = () => loadPlacement<Api>("post-move-protection");

const CURRENT: ProtectionPaths = {
  implementation: ["src/", "scripts/"],
  protected: ["docs/design/", "docs/test-design/"],
};
const TABLE = moveTable([
  { from: "docs/design", to: "spec/design", kind: "dir" },
  { from: "docs/test-design", to: "spec/test-design", kind: "dir" },
  { from: "src", to: "product", kind: "dir" },
]);
const sorted = (v: readonly string[]) => [...v].sort();

function structureDoc(paths: ProtectionPaths, order: "asc" | "desc" = "asc"): string {
  const rows = (v: readonly string[]) =>
    (order === "asc" ? sorted(v) : sorted(v).reverse()).map((p) => `| \`${p}\` | x |`).join("\n");
  return [
    "| 判定 path (どれか 1 つを変える PR が実装 PR) | 対応する置き場所 |",
    "|----------|--------|",
    rows(paths.implementation),
    "",
    "| 保護 path (実装 PR では既存ファイルの変更・削除・rename を拒否) | 対応する置き場所 |",
    "|----------|--------|",
    rows(paths.protected),
    "",
  ].join("\n");
}
const NEW_PATHS: ProtectionPaths = {
  implementation: ["product/", "scripts/"],
  protected: ["spec/design/", "spec/test-design/"],
};
const POST_FILES = [
  "product/a.ts",
  "scripts/b.sh",
  "spec/design/harness/x.md",
  "spec/test-design/harness/y.md",
];

describe("post-move design protection (f): derive", () => {
  it("CANDIDATE-U-PLACEGUARD-025: prefixes equal to a dir move are rewritten", async () => {
    const api = await load();
    const r = api.derivePostMovePaths({ current: CURRENT, moveTable: TABLE });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(sorted(r.implementation)).toEqual(sorted(NEW_PATHS.implementation));
      expect(sorted(r.protected)).toEqual(sorted(NEW_PATHS.protected));
    }
  });

  it("CANDIDATE-U-PLACEGUARD-026: a descendant prefix keeps its tail under the new root", async () => {
    const api = await load();
    const r = api.derivePostMovePaths({
      current: { implementation: ["src/"], protected: ["docs/design/harness/"] },
      moveTable: TABLE,
    });
    expect(r).toMatchObject({ ok: true, protected: ["spec/design/harness/"] });
  });

  it("CANDIDATE-U-PLACEGUARD-027: untouched prefixes and an empty table leave current unchanged", async () => {
    const api = await load();
    const frozen = JSON.stringify(CURRENT);
    const untouched = api.derivePostMovePaths({
      current: CURRENT,
      moveTable: moveTable([{ from: "lib", to: "core", kind: "dir" }]),
    });
    const empty = api.derivePostMovePaths({ current: CURRENT, moveTable: moveTable([]) });
    for (const r of [untouched, empty]) {
      expect(r.ok).toBe(true);
      if (r.ok) {
        expect(sorted(r.implementation)).toEqual(sorted(CURRENT.implementation));
        expect(sorted(r.protected)).toEqual(sorted(CURRENT.protected));
      }
    }
    expect(JSON.stringify(CURRENT)).toBe(frozen);
  });

  it("CANDIDATE-U-PLACEGUARD-028: a dir moving out of a prefix yields its target; the prefix is not kept", async () => {
    const api = await load();
    const r = api.derivePostMovePaths({
      current: { implementation: ["src/"], protected: ["docs/design/"] },
      moveTable: moveTable([{ from: "src/cli", to: "product/cli", kind: "dir" }]),
    });
    expect(r.ok).toBe(true);
    if (r.ok) expect(sorted(r.implementation)).toEqual(["product/cli/"]);
  });

  it("CANDIDATE-U-PLACEGUARD-029: a file moving out of a protected prefix is prefix_split", async () => {
    const api = await load();
    const r = api.derivePostMovePaths({
      current: CURRENT,
      moveTable: moveTable([{ from: "docs/design/x.md", to: "dev/x.md", kind: "file" }]),
    });
    expect(r).toEqual({ ok: false, code: "prefix_split", prefix: "docs/design/" });
  });

  it("CANDIDATE-U-PLACEGUARD-030: result is independent of move order", async () => {
    const api = await load();
    const a = api.derivePostMovePaths({ current: CURRENT, moveTable: TABLE });
    const b = api.derivePostMovePaths({
      current: CURRENT,
      moveTable: moveTable([...TABLE.moves].reverse()),
    });
    const c = api.derivePostMovePaths({ current: CURRENT, moveTable: TABLE });
    expect(b).toEqual(a);
    expect(c).toEqual(a);
  });
});

describe("post-move design protection (f): in-prefix and multi-target", () => {
  it("CANDIDATE-U-PLACEGUARD-038: renames inside a prefix keep the prefix", async () => {
    const api = await load();
    const r = api.derivePostMovePaths({
      current: { implementation: ["src/"], protected: ["docs/test-design/"] },
      moveTable: moveTable([
        {
          from: "docs/test-design/harness/L8-a.md",
          to: "docs/test-design/harness/L9-a.md",
          kind: "file",
        },
        { from: "docs/test-design/L8", to: "docs/test-design/L9", kind: "dir" },
      ]),
    });
    expect(r.ok).toBe(true);
    if (r.ok) expect(sorted(r.protected)).toEqual(["docs/test-design/"]);
  });

  it("CANDIDATE-U-PLACEGUARD-039: a prefix split across several targets maps to all of them", async () => {
    const api = await load();
    const moves = [
      { from: "src/k", to: "product/kernel", kind: "dir" as const },
      { from: "src/e", to: "product/engine", kind: "dir" as const },
      { from: "src/r", to: "dev/release", kind: "dir" as const },
    ];
    const expected = ["dev/release/", "product/engine/", "product/kernel/"];
    for (const order of [moves, [...moves].reverse()]) {
      const r = api.derivePostMovePaths({
        current: { implementation: ["src/"], protected: ["docs/design/"] },
        moveTable: moveTable(order),
      });
      expect(r.ok).toBe(true);
      if (r.ok) expect(sorted(r.implementation)).toEqual(expected);
    }
  });
});

describe("post-move design protection (f): readiness", () => {
  const ready = (
    api: Api,
    over: Partial<Parameters<Api["checkPostMoveProtectionReady"]>[0]> = {},
  ) =>
    api.checkPostMoveProtectionReady({
      derived: NEW_PATHS,
      structureDoc: structureDoc(NEW_PATHS),
      trackedFiles: POST_FILES,
      oldPrefixes: ["docs/design/", "docs/test-design/", "src/"],
      ...over,
    });

  it("CANDIDATE-U-PLACEGUARD-031: matching tables and populated new prefixes are ready (row order is free)", async () => {
    const api = await load();
    expect(ready(api).ok).toBe(true);
    expect(ready(api, { structureDoc: structureDoc(NEW_PATHS, "desc") }).ok).toBe(true);
  });

  it("CANDIDATE-U-PLACEGUARD-032: stale, unreadable, empty or extended tables fail", async () => {
    const api = await load();
    const stale = ready(api, { structureDoc: structureDoc(CURRENT) });
    expect(stale.failures.map((f) => f.code)).toContain("structure_table_mismatch");
    const doc = structureDoc(NEW_PATHS);
    const renamed = ready(api, { structureDoc: doc.replace("判定 path", "判定 PATH") });
    expect(renamed.ok).toBe(false);
    const emptied = ready(api, {
      structureDoc: structureDoc({ implementation: [], protected: NEW_PATHS.protected }),
    });
    expect(emptied.ok).toBe(false);
    const extra = ready(api, {
      structureDoc: structureDoc({
        ...NEW_PATHS,
        implementation: [...NEW_PATHS.implementation, "lib/"],
      }),
    });
    expect(extra.failures).toContainEqual({ code: "structure_table_mismatch", prefix: "lib/" });
  });

  it("CANDIDATE-U-PLACEGUARD-033: an emptied new prefix is prefix_empty", async () => {
    const api = await load();
    const r = ready(api, { trackedFiles: POST_FILES.filter((p) => !p.startsWith("spec/design/")) });
    expect(r.failures).toEqual([{ code: "prefix_empty", prefix: "spec/design/" }]);
  });

  it("CANDIDATE-U-PLACEGUARD-034: a populated old prefix is old_prefix_populated", async () => {
    const api = await load();
    const r = ready(api, { trackedFiles: [...POST_FILES, "docs/design/harness/z.md"] });
    expect(r.failures).toEqual([{ code: "old_prefix_populated", prefix: "docs/design/" }]);
  });
});

describe("post-move design protection (f): gate with derived paths", () => {
  function repo(): { root: string; base: string } {
    const root = mkdtempSync(join(tmpdir(), "ut-tdd-placement-protect-"));
    git(root, "init", "--quiet");
    git(root, "config", "user.email", "test@example.invalid");
    git(root, "config", "user.name", "UT-TDD test");
    const files: Record<string, string> = {
      "product/a.ts": "a\n",
      "src/a.ts": "a\n",
      "spec/design/harness/x.md": "x\n",
      "spec/test-design/harness/y.md": "y\n",
    };
    for (const [p, c] of Object.entries(files)) {
      mkdirSync(dirname(join(root, p)), { recursive: true });
      writeFileSync(join(root, p), c);
    }
    git(root, "add", "-A");
    git(root, "commit", "--quiet", "-m", "seed");
    return { root, base: git(root, "rev-parse", "HEAD").trim() };
  }
  const gitPort = (root: string) => ({
    run: (args: readonly string[]) => Buffer.from(git(root, ...args)),
  });
  function change(root: string, edit: () => void): string {
    edit();
    git(root, "add", "-A");
    git(root, "commit", "--quiet", "-m", "change");
    return git(root, "rev-parse", "HEAD").trim();
  }
  const w = (root: string, p: string, c: string) => {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), c);
  };

  it("CANDIDATE-U-PLACEGUARD-035: an untouching table derives the current paths and is ready (fixture)", async () => {
    const api = await load();
    const d = api.derivePostMovePaths({ current: CURRENT, moveTable: moveTable([]) });
    expect(d.ok).toBe(true);
    const r = api.checkPostMoveProtectionReady({
      derived: d as ProtectionPaths,
      structureDoc: structureDoc(CURRENT),
      trackedFiles: [
        "src/a.ts",
        "scripts/b.sh",
        "docs/design/harness/x.md",
        "docs/test-design/harness/y.md",
      ],
      oldPrefixes: [],
    });
    expect(r.ok).toBe(true);
  });

  it("CANDIDATE-U-PLACEGUARD-036: editing design under the new protected path is denied", async () => {
    const api = await load();
    const d = api.derivePostMovePaths({ current: CURRENT, moveTable: TABLE });
    expect(d.ok).toBe(true);
    const paths = d as ProtectionPaths;
    const cases: { edit: (root: string) => void; code: string }[] = [
      {
        edit: (r) => {
          w(r, "product/a.ts", "b\n");
          w(r, "spec/design/harness/x.md", "changed\n");
        },
        code: "protected-modified",
      },
      {
        edit: (r) => {
          w(r, "product/a.ts", "b\n");
          git(r, "rm", "-q", "spec/test-design/harness/y.md");
        },
        code: "protected-deleted",
      },
      {
        edit: (r) => {
          w(r, "product/a.ts", "b\n");
          mkdirSync(join(r, "dev"), { recursive: true });
          git(r, "mv", "spec/design/harness/x.md", "dev/x.md");
        },
        code: "protected-renamed",
      },
    ];
    for (const c of cases) {
      const { root, base } = repo();
      try {
        const head = change(root, () => c.edit(root));
        const r = checkDesignProtection({
          baseRef: base,
          headRef: head,
          git: gitPort(root),
          paths,
        });
        expect(r.ok).toBe(false);
        expect(r.classification).toBe("implementation");
        expect(r.violations.map((v) => v.code)).toEqual([c.code]);
      } finally {
        removeTestTree(root);
      }
    }
  }, 60_000);

  it("CANDIDATE-U-PLACEGUARD-037: the old design path is no longer protected after the move", async () => {
    const api = await load();
    const paths = api.derivePostMovePaths({
      current: CURRENT,
      moveTable: TABLE,
    }) as ProtectionPaths;
    const { root, base } = repo();
    try {
      const added = change(root, () => {
        w(root, "product/a.ts", "b\n");
        w(root, "docs/design/harness/z.md", "z\n");
      });
      const a = checkDesignProtection({ baseRef: base, headRef: added, git: gitPort(root), paths });
      expect(a.violations).toEqual([]);
      expect(a.ok).toBe(true);
      const onlyOldImpl = change(root, () => w(root, "src/a.ts", "c\n"));
      const b = checkDesignProtection({
        baseRef: added,
        headRef: onlyOldImpl,
        git: gitPort(root),
        paths,
      });
      expect(b.classification).toBe("non-implementation");
      expect(b.ok).toBe(true);
    } finally {
      removeTestTree(root);
    }
  }, 60_000);
});
