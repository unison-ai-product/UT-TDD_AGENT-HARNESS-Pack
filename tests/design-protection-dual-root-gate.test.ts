import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { LEGACY_SCRIPT_ROOT } from "../src/git/logical-root-placement.ts";
import {
  checkDesignProtection,
  classifyPullRequestChanges,
  IMPLEMENTATION_PATH_PREFIXES,
} from "../src/github/design-protection.ts";
import { SystemGitCommandPort } from "../src/github/git-diff.ts";
import { dualRootDirs } from "../src/shared/dual-root-docs.ts";
import { inventory } from "./support/design-protection-inventory.ts";
import { gitTextRaw as git } from "./support/git.ts";
import { removeTestTree } from "./support/temp-tree.ts";

function put(root: string, path: string, content: string): void {
  const target = join(root, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
}

function commit(root: string, message: string): string {
  git(root, "add", "-A");
  git(root, "commit", "--quiet", "-m", message);
  return git(root, "rev-parse", "HEAD").trim();
}

describe("design protection dual-root gate", () => {
  it("keeps the public implementation prefixes at src and the legacy script root only", () => {
    const movedScriptPath = ["dev", LEGACY_SCRIPT_ROOT, "entry.mjs"].join("/");
    expect(IMPLEMENTATION_PATH_PREFIXES).toEqual(["src/", `${LEGACY_SCRIPT_ROOT}/`]);
    expect(
      classifyPullRequestChanges([{ kind: "modified", path: movedScriptPath }], {
        implementation: IMPLEMENTATION_PATH_PREFIXES,
        protected: [],
      }),
    ).toBe("non-implementation");
  });

  it("classifies implementation changes before and after the script-root move", () => {
    const root = mkdtempSync(join(tmpdir(), "ut-tdd-dual-root-implementation-"));
    git(root, "init", "--quiet");
    git(root, "config", "user.email", "test@example.invalid");
    git(root, "config", "user.name", "UT-TDD test");
    put(root, "src/a.ts", "seed\n");
    put(root, "docs/design/harness/frozen.md", "before\n");
    const base = commit(root, "seed");
    const port = new SystemGitCommandPort(root);
    try {
      for (const path of [
        `${LEGACY_SCRIPT_ROOT}/a.ts`,
        ["dev", LEGACY_SCRIPT_ROOT, "a.ts"].join("/"),
      ]) {
        put(root, path, "implementation\n");
        put(root, "docs/design/harness/frozen.md", `changed via ${path}\n`);
        const head = commit(root, `add implementation at ${path}`);
        expect(
          checkDesignProtection({ baseRef: base, headRef: head, git: port }).violations,
        ).toContainEqual({ code: "protected-modified", path: "docs/design/harness/frozen.md" });
        git(root, "reset", "--hard", base);
      }
      put(root, "tools/a.ts", "outside\n");
      put(root, "docs/design/harness/frozen.md", "changed by non-implementation\n");
      const head = commit(root, "add outside path");
      expect(checkDesignProtection({ baseRef: base, headRef: head, git: port }).ok).toBe(true);
    } finally {
      removeTestTree(root);
    }
  });

  it("U-DPROT-030: tracked inventory is the union of old and new roots", () => {
    const [oldRoot, newRoot] = dualRootDirs("docs/design");
    const cases = [
      { files: { [`${oldRoot}/x.md`]: "old\n" }, expected: true },
      { files: { [`${newRoot}/x.md`]: "new\n" }, expected: true },
      { files: { [`${oldRoot}/x.md`]: "same\n", [`${newRoot}/x.md`]: "same\n" }, expected: true },
      { files: {}, expected: false },
    ];
    for (const candidate of cases) {
      const root = mkdtempSync(join(tmpdir(), "ut-tdd-dual-root-inventory-"));
      git(root, "init", "--quiet");
      git(root, "config", "user.email", "test@example.invalid");
      git(root, "config", "user.name", "UT-TDD test");
      put(root, "src/a.ts", "seed\n");
      for (const [path, text] of Object.entries(candidate.files)) put(root, path, text);
      commit(root, "seed inventory");
      try {
        const paths = inventory(root, [`${oldRoot}/`, `${newRoot}/`]);
        const union = [`${oldRoot}/`, `${newRoot}/`].flatMap((prefix) => paths.get(prefix) ?? []);
        expect(union.length > 0).toBe(candidate.expected);
      } finally {
        removeTestTree(root);
      }
    }
  });

  it("U-DPROT-030b: new design creation is allowed; later edit/delete are protected", () => {
    const root = mkdtempSync(join(tmpdir(), "ut-tdd-dual-root-gate-"));
    git(root, "init", "--quiet");
    git(root, "config", "user.email", "test@example.invalid");
    git(root, "config", "user.name", "UT-TDD test");
    put(root, "src/a.ts", "one\n");
    const base = commit(root, "seed");
    const design = "dev/docs/design/harness/new.md";
    const port = new SystemGitCommandPort(root);
    try {
      put(root, "src/a.ts", "two\n");
      put(root, design, "new design\n");
      const addCommit = commit(root, "source and add new-root design");
      expect(checkDesignProtection({ baseRef: base, headRef: addCommit, git: port }).ok).toBe(true);

      put(root, "src/a.ts", "three\n");
      put(root, design, "edited design\n");
      const editCommit = commit(root, "source and edit protected design");
      expect(
        checkDesignProtection({ baseRef: addCommit, headRef: editCommit, git: port }).violations,
      ).toContainEqual({ code: "protected-modified", path: design });

      git(root, "rm", design);
      put(root, "src/a.ts", "four\n");
      const deleteCommit = commit(root, "source and delete protected design");
      expect(
        checkDesignProtection({ baseRef: editCommit, headRef: deleteCommit, git: port }).violations,
      ).toContainEqual({ code: "protected-deleted", path: design });

      expect(
        checkDesignProtection({
          baseRef: addCommit,
          headRef: editCommit,
          git: port,
          paths: { implementation: ["src/"], protected: ["docs/design/", "docs/test-design/"] },
        }).ok,
      ).toBe(true);
    } finally {
      removeTestTree(root);
    }
  });
});
