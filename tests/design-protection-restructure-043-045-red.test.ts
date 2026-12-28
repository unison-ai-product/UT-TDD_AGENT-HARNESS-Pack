import { describe, expect, it } from "vitest";
import { evaluateMoveFixture } from "./support/design-protection-restructure-fixture.ts";
import {
  fixturePinFrom,
  makeMoveFixture,
} from "./support/design-protection-restructure-move-fixture.ts";
import {
  makeAdvancedBaseScenario,
  makePostMoveOrdinaryScenario,
} from "./support/design-protection-restructure-scenarios.ts";
import { gitTextRaw as git } from "./support/git.ts";
import { removeTestTree } from "./support/temp-tree.ts";

describe("issue #2344 U-DPROT-043 U-DPROT-044 U-DPROT-045 main-advance and move-boundary Red oracles", () => {
  it("043 fixtures prove exact O/B/H relationships and main changes", () => {
    for (const kind of ["protected", "codemod", "untouched"] as const) {
      const scenario = makeAdvancedBaseScenario(kind);
      const { fixture, base, head } = scenario;
      try {
        expect(git(fixture.root, "rev-parse", `${head}^1`).trim()).toBe(base);
        expect(git(fixture.root, "rev-parse", `${head}^2`).trim()).toBe(fixture.pr);
        const table = JSON.parse(git(fixture.root, "show", `${base}:${fixture.moveTablePath}`)) as {
          base_commit: string;
        };
        expect(table.base_commit).toBe(fixture.original);
        expect(fixture.report.codemod_commit).toBe(base);
        if (kind === "protected") {
          expect(git(fixture.root, "show", `${base}:docs/design/harness/x.md`)).toBe(
            "advanced-main-protected\n",
          );
          expect(git(fixture.root, "show", `${head}:design/harness/x.md`)).toBe("original\n");
        } else if (kind === "codemod") {
          expect(git(fixture.root, "show", `${base}:src/a.ts`)).toBe("advanced-main-codemod\n");
          expect(git(fixture.root, "show", `${head}:src/a.ts`)).toContain("design/harness/x.md");
        } else {
          expect(git(fixture.root, "show", `${base}:src/c.ts`)).toBe("advanced-main-untouched\n");
          expect(git(fixture.root, "show", `${head}:src/c.ts`)).toBe("advanced-main-untouched\n");
        }
      } finally {
        removeTestTree(fixture.root);
      }
    }
  }, 120_000); // Three advanced-base Git repositories are built and inspected serially on Windows.

  it.each([
    ["043(a)", "protected", "docs/design/harness/x.md"],
    ["043(b)", "codemod", "src/a.ts"],
  ] as const)("U-DPROT-%s: main advanced a frozen path", async (_candidate, kind, path) => {
    const scenario = makeAdvancedBaseScenario(kind);
    const { fixture, base, head } = scenario;
    const requests: unknown[] = [];
    try {
      const original = await evaluateMoveFixture(fixture, head, [], { baseRef: base, pin: null });
      expect(original.violations.length).toBeGreaterThan(0);
      const result = await evaluateMoveFixture(fixture, head, requests, { baseRef: base });
      expect(result.ok).toBe(false);
      expect(result.classification).toBe("implementation");
      expect(result.violations).toEqual(original.violations);
      expect(result.restructure?.reasons).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ code: "restructure-base-advanced", path }),
        ]),
      );
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({ codemodCommit: base });
    } finally {
      removeTestTree(fixture.root);
    }
  });

  it("U-DPROT-043(c): main の codemod 非対象 path 先行は許可", {
    fails: true,
  }, async () => {
    const scenario = makeAdvancedBaseScenario("untouched");
    const { fixture, base, head } = scenario;
    const requests: unknown[] = [];
    try {
      const result = await evaluateMoveFixture(fixture, head, requests, { baseRef: base });
      expect(result).toMatchObject({
        ok: true,
        classification: "restructure-move",
        violations: [],
        restructure: { evaluated: true, reasons: [] },
      });
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({ codemodCommit: base });
    } finally {
      removeTestTree(fixture.root);
    }
  });

  it("044 fixture is a normal implementation PR based on the merged move fixture", () => {
    const scenario = makePostMoveOrdinaryScenario();
    const { fixture, base, head } = scenario;
    try {
      expect(git(fixture.root, "rev-parse", `${head}^1`).trim()).toBe(base);
      expect(git(fixture.root, "rev-parse", `${base}^1`).trim()).toBe(fixture.base);
      expect(git(fixture.root, "rev-parse", `${base}^2`).trim()).toBe(fixture.pr);
      const pullRequestCommit = git(fixture.root, "rev-parse", `${head}^2`).trim();
      expect(git(fixture.root, "rev-parse", `${pullRequestCommit}^`).trim()).toBe(base);
      expect(git(fixture.root, "show", `${base}:design/harness/x.md`)).toBe("original\n");
      expect(git(fixture.root, "show", `${base}:src/a.ts`)).toContain("design/harness/x.md");
      const changed = git(fixture.root, "diff", "--find-renames", "--name-status", base, head)
        .trim()
        .split(/\r?\n/)
        .sort();
      expect(changed).toEqual(["M\tdesign/harness/x.md", "M\tsrc/a.ts"]);
      expect(fixture.report.codemod_commit).toBe(base);
      expect(fixturePinFrom(fixture)).toMatchObject({ moveTablePath: fixture.moveTablePath });
    } finally {
      removeTestTree(fixture.root);
    }
  }, 120_000); // Builds and inspects a real multi-commit Git fixture on Windows.

  it("U-DPROT-044(a): 移動後の protected constant が通常 PR を止める", async () => {
    const scenario = makePostMoveOrdinaryScenario();
    const { fixture, base, head } = scenario;
    try {
      const result = await evaluateMoveFixture(fixture, head, [], {
        baseRef: base,
        pin: null,
        paths: {
          implementation: ["src/", "dev/scripts/"],
          protected: ["docs/design/", "docs/test-design/", "design/"],
        },
      });
      expect(result).toMatchObject({
        ok: false,
        classification: "implementation",
        violations: expect.arrayContaining([
          expect.objectContaining({
            code: "protected-modified",
            path: "design/harness/x.md",
          }),
        ]),
      });
    } finally {
      removeTestTree(fixture.root);
    }
  }, 120_000); // Builds and evaluates a real multi-commit Git fixture on Windows.

  it("U-DPROT-044(b): merge 後に残る pin は二度目を止める", async () => {
    const scenario = makePostMoveOrdinaryScenario();
    const { fixture, base, head } = scenario;
    const requests: unknown[] = [];
    try {
      const result = await evaluateMoveFixture(fixture, head, requests, {
        baseRef: base,
        paths: {
          implementation: ["src/", "dev/scripts/"],
          protected: ["docs/design/", "docs/test-design/", "design/"],
        },
      });
      expect(result).toMatchObject({
        ok: false,
        classification: "implementation",
        violations: expect.arrayContaining([
          expect.objectContaining({ code: "protected-modified", path: "design/harness/x.md" }),
        ]),
        restructure: {
          evaluated: true,
          reasons: expect.arrayContaining([
            expect.objectContaining({ code: "restructure-base-advanced" }),
          ]),
        },
      });
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({ codemodCommit: base });
    } finally {
      removeTestTree(fixture.root);
    }
  });

  it("U-DPROT-044(c): pre-move paths are an explicit reference", async () => {
    const scenario = makePostMoveOrdinaryScenario();
    const { fixture, base, head } = scenario;
    try {
      const result = await evaluateMoveFixture(fixture, head, [], {
        baseRef: base,
        pin: null,
        paths: {
          implementation: ["src/", "dev/scripts/"],
          protected: ["docs/design/", "docs/test-design/"],
        },
      });
      expect(result.ok).toBe(true);
      expect(result.violations).not.toContainEqual(
        expect.objectContaining({ code: "protected-modified", path: "design/harness/x.md" }),
      );
    } finally {
      removeTestTree(fixture.root);
    }
  }, 120_000); // Builds and evaluates a real multi-commit Git fixture on Windows.

  it("045 fixture moves only src/a.ts outside the implementation prefixes", () => {
    const fixture = makeMoveFixture({ implementationMoveOut: true });
    try {
      const table = JSON.parse(
        git(fixture.root, "show", `${fixture.base}:${fixture.moveTablePath}`),
      ) as { moves: { from: string; to: string; kind: string }[] };
      expect(table.moves).toEqual([{ from: "src/a.ts", to: "product/a.ts", kind: "file" }]);
      expect(git(fixture.root, "rev-parse", `${fixture.head}^1`).trim()).toBe(fixture.base);
      expect(git(fixture.root, "show", `${fixture.expectedTree}:product/a.ts`)).toContain(
        "docs/design/harness/x.md",
      );
      expect(() => git(fixture.root, "show", `${fixture.head}:src/a.ts`)).toThrow();
      expect(
        git(fixture.root, "diff", "--find-renames", "--name-status", fixture.base, fixture.head),
      ).toContain("R100\tsrc/a.ts\tproduct/a.ts");
      expect(git(fixture.root, "diff", "--name-only", fixture.base, fixture.head)).not.toContain(
        "docs/",
      );
    } finally {
      removeTestTree(fixture.root);
    }
  });

  it("U-DPROT-045: protected 以外への実装移動も再編移動で説明する", async () => {
    const fixture = makeMoveFixture({ implementationMoveOut: true });
    try {
      const result = await evaluateMoveFixture(fixture);
      expect(result).toMatchObject({
        ok: true,
        classification: "restructure-move",
        violations: [],
        restructure: { evaluated: true, reasons: [] },
      });
    } finally {
      removeTestTree(fixture.root);
    }
  });
});
