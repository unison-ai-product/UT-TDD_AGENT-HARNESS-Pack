import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  evaluateMoveFixture,
  type MoveFixture,
  type PoisonedInput,
} from "./support/design-protection-restructure-fixture.ts";
import { makeMoveFixture } from "./support/design-protection-restructure-move-fixture.ts";
import { gitTextRaw as git } from "./support/git.ts";
import { removeTestTree } from "./support/temp-tree.ts";

function makeMetadataOnlyCommit(fixture: MoveFixture): string {
  const tree = git(fixture.root, "rev-parse", `${fixture.head}^{tree}`).trim();
  return execFileSync(
    "git",
    [
      "-C",
      fixture.root,
      "-c",
      "user.name=Alternate fixture author",
      "-c",
      "user.email=alternate@example.invalid",
      "commit-tree",
      tree,
      "-p",
      fixture.base,
      "-p",
      fixture.pr,
    ],
    {
      encoding: "utf8",
      input: "fixture H with alternate metadata\n",
      env: {
        ...process.env,
        GIT_AUTHOR_DATE: "2001-01-01T00:00:00Z",
        GIT_COMMITTER_DATE: "2001-01-01T00:00:00Z",
      },
    },
  ).trim();
}

describe("issue #2344 restructure move fixture Red candidates", () => {
  it("034/035 fixture has protected move, reference rewrite, hand edit, and B-pinned inputs", () => {
    const fixture = makeMoveFixture({ protectedMove: true });
    try {
      expect(git(fixture.root, "rev-parse", `${fixture.head}^1`).trim()).toBe(fixture.base);
      expect(git(fixture.root, "rev-parse", `${fixture.head}^2`).trim()).toBe(fixture.pr);
      expect(git(fixture.root, "cat-file", "-e", `${fixture.base}:${fixture.moveTablePath}`)).toBe(
        "",
      );
      expect(git(fixture.root, "cat-file", "-e", `${fixture.base}:${fixture.handEditsPath}`)).toBe(
        "",
      );
      expect(git(fixture.root, "show", `${fixture.expectedTree}:design/harness/x.md`)).toBe(
        "original\n",
      );
      expect(git(fixture.root, "show", `${fixture.expectedTree}:src/a.ts`)).toContain(
        "design/harness/x.md",
      );
      expect(git(fixture.root, "show", `${fixture.head}:dev/tests/t.test.ts`)).toContain(
        '"manual"',
      );
      expect(fixture.report.base_commit).toBe(fixture.original);
      expect(fixture.report.codemod_commit).toBe(fixture.base);

      const expectedTree = treeEntries(fixture.root, fixture.expectedTree);
      const baseTree = treeEntries(fixture.root, fixture.base);
      const headTree = treeEntries(fixture.root, fixture.head);
      const pinnedInputs = [fixture.moveTablePath, fixture.handEditsPath];
      const retainedInputs = [fixture.codemodEntryPath, "dev/scripts/fixture-codemod-lib.mjs"];
      for (const path of pinnedInputs) expect(headTree.get(path)).toBe(baseTree.get(path));
      for (const path of retainedInputs) {
        expect(headTree.get(path)).toBe(baseTree.get(path));
        expect(expectedTree.get(path)).toBe(baseTree.get(path));
      }
      const differences = [...new Set([...expectedTree.keys(), ...headTree.keys()])]
        .filter((path) => expectedTree.get(path) !== headTree.get(path))
        .sort();
      expect(differences).toEqual([...pinnedInputs, "dev/tests/t.test.ts"].sort());
      expect(headTree.get("dev/tests/t.test.ts")).not.toBe(expectedTree.get("dev/tests/t.test.ts"));
      expect(expectedTree.get("dev/tests/t.test.ts")).toBeDefined();
    } finally {
      removeTestTree(fixture.root);
    }
  }, 120_000); // Builds O/B/H/expected-tree commits and inspects their Git trees on Windows.

  it("U-DPROT-034: merge tree は metadata と許可環境変数に左右されない", async () => {
    const fixture = makeMoveFixture({ protectedMove: true });
    const previousAllowEdit = process.env.UT_TDD_ALLOW_DESIGN_EDIT;
    try {
      const baseline = await evaluateMoveFixture(fixture);
      const metadataHead = makeMetadataOnlyCommit(fixture);
      const metadataResult = await evaluateMoveFixture(fixture, metadataHead);
      process.env.UT_TDD_ALLOW_DESIGN_EDIT = "1";
      const withLegacyOverride = await evaluateMoveFixture(fixture);
      expect(baseline).toMatchObject({
        ok: true,
        classification: "restructure-move",
        violations: [],
        restructure: {
          evaluated: true,
          moveTableSha256: fixture.moveTableSha256,
          handEditsSha256: fixture.handEditsSha256,
          codemodCommit: fixture.base,
          expectedTree: fixture.expectedTree,
          headTree: git(fixture.root, "rev-parse", `${fixture.head}^{tree}`).trim(),
          reasons: [],
        },
      });
      expect(metadataResult).toEqual(baseline);
      expect(withLegacyOverride).toEqual(baseline);
    } finally {
      if (previousAllowEdit === undefined) delete process.env.UT_TDD_ALLOW_DESIGN_EDIT;
      else process.env.UT_TDD_ALLOW_DESIGN_EDIT = previousAllowEdit;
      removeTestTree(fixture.root);
    }
  });

  it("U-DPROT-035(a): head の codemod entry は gate-modified", {
    fails: true,
  }, async () => {
    await expectPoisonedInput(
      "entry",
      "restructure-gate-modified",
      "dev/scripts/fixture-codemod.mjs",
    );
  });

  it("U-DPROT-035(b): head の move table は outside-mismatch", {
    fails: true,
  }, async () => {
    const fixture = makeMoveFixture({ protectedMove: true, poison: "move-table" });
    await expectPoisonedFixture(fixture, "restructure-outside-mismatch", fixture.moveTablePath);
  });

  it("U-DPROT-035(c): head の resolution table は outside-mismatch", {
    fails: true,
  }, async () => {
    await expectPoisonedInput(
      "resolution-table",
      "restructure-outside-mismatch",
      "docs/governance/candidates/v4-roadmap/migration/issue9999-resolution-table-fixture.json",
    );
  });

  it("U-DPROT-035(d): head の helper は outside-mismatch", {
    fails: true,
  }, async () => {
    await expectPoisonedInput(
      "helper",
      "restructure-outside-mismatch",
      "dev/scripts/fixture-codemod-lib.mjs",
    );
  });

  it("047 fixture has concrete O/B/H/TE Git evidence and no adapter error", async () => {
    const fixture = makeMoveFixture({ ordinaryProtectedEdit: true });
    try {
      expect(git(fixture.root, "rev-parse", `${fixture.head}^1`).trim()).toBe(fixture.base);
      expect(git(fixture.root, "rev-parse", `${fixture.head}^2`).trim()).toBe(fixture.pr);
      const changes = git(
        fixture.root,
        "diff",
        "--find-renames",
        "--name-status",
        fixture.base,
        fixture.head,
      )
        .trim()
        .split(/\r?\n/)
        .filter(Boolean);
      expect(changes).toEqual(["M\tdocs/design/harness/x.md", "M\tsrc/a.ts"]);
      expect(git(fixture.root, "cat-file", "-e", `${fixture.base}:${fixture.moveTablePath}`)).toBe(
        "",
      );
      expect(git(fixture.root, "cat-file", "-e", `${fixture.base}:${fixture.handEditsPath}`)).toBe(
        "",
      );
      expect(
        git(fixture.root, "cat-file", "-e", `${fixture.base}:${fixture.codemodEntryPath}`),
      ).toBe("");
      const tableBlob = git(fixture.root, "show", `${fixture.base}:${fixture.moveTablePath}`);
      expect(createHash("sha256").update(tableBlob, "utf8").digest("hex")).toBe(
        fixture.moveTableSha256,
      );
      const handEditsBlob = git(fixture.root, "show", `${fixture.base}:${fixture.handEditsPath}`);
      expect(createHash("sha256").update(handEditsBlob, "utf8").digest("hex")).toBe(
        fixture.handEditsSha256,
      );
      expect(git(fixture.root, "rev-parse", `${fixture.expectedTree}^{tree}`).trim()).toMatch(
        /^[0-9a-f]{40}$/,
      );
      expect(git(fixture.root, "show", `${fixture.expectedTree}:docs/design/harness/x.md`)).toBe(
        "original\n",
      );
      expect(
        git(
          fixture.root,
          "show",
          `${fixture.expectedTree}:product/parts/templates/prompts/template.txt`,
        ),
      ).toBe("template\n");
      const result = await evaluateMoveFixture(fixture);
      expect(result.error).toBeUndefined();
      expect(result.violations).toContainEqual(
        expect.objectContaining({ code: "protected-modified", path: "docs/design/harness/x.md" }),
      );
    } finally {
      removeTestTree(fixture.root);
    }
  }, 120_000); // Builds and evaluates a real multi-commit Git fixture on Windows.

  it("U-DPROT-047: pin 付き実装 PR でも保護対象の本文変更を保持する", async () => {
    const fixture = makeMoveFixture({ ordinaryProtectedEdit: true });
    try {
      const result = await evaluateMoveFixture(fixture);
      expect(result.error).toBeUndefined();
      expect(result).toMatchObject({
        ok: false,
        classification: "implementation",
        violations: expect.arrayContaining([
          expect.objectContaining({ code: "protected-modified", path: "docs/design/harness/x.md" }),
        ]),
        restructure: {
          evaluated: true,
          reasons: expect.arrayContaining([
            expect.objectContaining({
              code: "restructure-protected-mismatch",
              path: "docs/design/harness/x.md",
            }),
          ]),
        },
      });
    } finally {
      removeTestTree(fixture.root);
    }
  });

  it("U-DPROT-042(a): codemod の明示的失敗は fail-close", async () => {
    const fixture = makeMoveFixture({ ordinaryProtectedEdit: true });
    const requests: unknown[] = [];
    try {
      const result = await evaluateMoveFixture(fixture, fixture.head, requests, {
        codemodResult: { ok: false, exitCode: 3, stopReasons: ["unresolved"] },
      });
      expect(result).toMatchObject({
        ok: false,
        classification: "implementation",
        violations: expect.arrayContaining([
          expect.objectContaining({ code: "protected-modified", path: "docs/design/harness/x.md" }),
        ]),
        restructure: {
          evaluated: true,
          reasons: [expect.objectContaining({ code: "restructure-codemod-failed" })],
        },
      });
      const failure = result.restructure?.reasons.find(
        (reason) => reason.code === "restructure-codemod-failed",
      );
      expect(failure?.detail).toMatch(/3.*unresolved|unresolved.*3/);
      expect(requests).toHaveLength(1);
    } finally {
      removeTestTree(fixture.root);
    }
  });

  it("U-DPROT-042(c): 成功 port に tree oid が無ければ fail-close", async () => {
    const fixture = makeMoveFixture({ ordinaryProtectedEdit: true });
    const requests: unknown[] = [];
    try {
      const result = await evaluateMoveFixture(fixture, fixture.head, requests, {
        codemodResult: { ok: true, report: fixture.report } as never,
      });
      expect(result).toMatchObject({
        ok: false,
        classification: "implementation",
        violations: expect.arrayContaining([
          expect.objectContaining({ code: "protected-modified", path: "docs/design/harness/x.md" }),
        ]),
        restructure: {
          evaluated: true,
          reasons: [expect.objectContaining({ code: "restructure-codemod-failed" })],
        },
      });
      expect(requests).toHaveLength(1);
    } finally {
      removeTestTree(fixture.root);
    }
  });

  const assertMissingPinnedInput = async (candidate: string, missing: string, reason: string) => {
    expect(candidate).toMatch(/^042\([def]\)$/);
    const fixture = makeMoveFixture({
      ordinaryProtectedEdit: true,
      missingMoveTable: missing === "moveTablePath",
      missingHandEdits: missing === "handEditsPath",
      missingBaseCommit: missing === "base_commit",
    });
    const requests: unknown[] = [];
    try {
      if (missing === "moveTablePath")
        expect(() =>
          git(fixture.root, "cat-file", "-e", `${fixture.base}:${fixture.moveTablePath}`),
        ).toThrow();
      if (missing === "handEditsPath")
        expect(() =>
          git(fixture.root, "cat-file", "-e", `${fixture.base}:${fixture.handEditsPath}`),
        ).toThrow();
      if (missing === "base_commit") {
        const table = JSON.parse(
          git(fixture.root, "show", `${fixture.base}:${fixture.moveTablePath}`),
        ) as { base_commit: string };
        expect(() =>
          git(fixture.root, "cat-file", "-e", `${table.base_commit}^{commit}`),
        ).toThrow();
      }
      const result = await evaluateMoveFixture(fixture, fixture.head, requests);
      expect(result).toMatchObject({
        ok: false,
        classification: "implementation",
        violations: expect.arrayContaining([
          expect.objectContaining({ code: "protected-modified", path: "docs/design/harness/x.md" }),
        ]),
        restructure: { evaluated: true, reasons: [expect.objectContaining({ code: reason })] },
      });
      expect(requests).toEqual([]);
    } finally {
      removeTestTree(fixture.root);
    }
  };
  it.each([
    ["042(d)", "moveTablePath", "restructure-table-missing"],
    ["042(e)", "handEditsPath", "restructure-hand-edits-missing"],
  ])("U-DPROT-%s: missing pinned input blocks before codemod", assertMissingPinnedInput);
  it.each([["042(f)", "base_commit", "restructure-input-missing"]])(
    "U-DPROT-%s: missing pinned input blocks before codemod",
    assertMissingPinnedInput,
  );
});

async function expectPoisonedInput(
  poison: PoisonedInput,
  reason: string,
  path: string,
): Promise<void> {
  const fixture = makeMoveFixture({ protectedMove: true, poison });
  await expectPoisonedFixture(fixture, reason, path);
}

async function expectPoisonedFixture(
  fixture: MoveFixture,
  reason: string,
  path: string,
): Promise<void> {
  const requests: unknown[] = [];
  try {
    const result = await evaluateMoveFixture(fixture, fixture.head, requests);
    expect(result.error).toBeUndefined();
    expect(result).toMatchObject({
      ok: false,
      classification: "implementation",
      restructure: {
        evaluated: true,
        reasons: [expect.objectContaining({ code: reason, path })],
      },
    });
    expect(requests).toEqual([
      {
        codemodCommit: fixture.base,
        codemodEntryPath: fixture.codemodEntryPath,
        moveTablePath: fixture.moveTablePath,
        moveTableSha256: fixture.moveTableSha256,
      },
    ]);
  } finally {
    removeTestTree(fixture.root);
  }
}

function treeEntries(root: string, tree: string): Map<string, string> {
  const records = git(root, "ls-tree", "-r", "-z", "--full-tree", tree).split("\0");
  const entries = new Map<string, string>();
  for (const record of records) {
    if (!record) continue;
    const [metadata, path] = record.split("\t");
    const [mode, _type, oid] = metadata.split(" ");
    entries.set(path, `${mode}:${oid}`);
  }
  return entries;
}
