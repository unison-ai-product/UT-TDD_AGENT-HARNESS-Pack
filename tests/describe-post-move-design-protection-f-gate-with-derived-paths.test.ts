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
  implementation: ["src/", "dev/scripts/"],
  protected: ["docs/design/", "docs/test-design/"],
};
const TABLE = moveTable([
  { from: "docs/design", to: "spec/design", kind: "dir" },
  { from: "docs/test-design", to: "spec/test-design", kind: "dir" },
  { from: "src", to: "product", kind: "dir" },
]);
function structureDoc(paths: ProtectionPaths): string {
  const rows = (values: readonly string[]) =>
    [...values]
      .sort()
      .map((path) => `| \`${path}\` | x |`)
      .join("\n");
  return [
    `| 判定 path (どれか 1 つを変える PR が実装 PR) | 対応する置き場所 |`,
    `|----------|--------|`,
    rows(paths.implementation),
    "",
    `| 保護 path (実装 PR では既存ファイルの変更・削除・rename を拒否) | 対応する置き場 |`,
    `|----------|--------|`,
    rows(paths.protected),
    "",
  ].join("\n");
}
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
        "dev/scripts/b.sh",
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

  it("CANDIDATE-U-PLACEGUARD-046: standard gate continues protecting the new root after cutover", () => {
    const { root } = repo();
    const target = "dev/docs/test-design/harness/L7-unit/a.md";
    try {
      const seeded = change(root, () => w(root, target, "test design\n"));
      const changed = change(root, () => {
        w(root, "src/a.ts", "changed source\n");
        w(root, target, "changed test design\n");
      });
      const result = checkDesignProtection({
        baseRef: seeded,
        headRef: changed,
        git: gitPort(root),
      });
      expect(result.ok).toBe(false);
      expect(result.violations).toContainEqual({ code: "protected-modified", path: target });
    } finally {
      removeTestTree(root);
    }
  }, 60_000);
});
